// run-record.mjs — everything the server did and saw for one task, kept on disk.
//
//   <root>/<run id>/
//     run.json        the task: what was asked, by whom, with which model, the
//                     code that ran it, how it stands now, and how it ended.
//                     Rewritten whole (temporary file, then rename) on every change.
//     server.jsonl    one line per record, in the order they happened:
//                       span_start   something began   (written BEFORE the work)
//                       span         …and ended, with its status and result
//                       event        something happened at one moment
//     agent.log       every line the agent wrote for people, with a timestamp, in full
//     bringup.log     the supervisor's own account of starting automation for this task
//     agent/          the agent's record of the run (agent/record.mjs): every model
//                     request and response, every tool call, every screen
//
// Why a start line as well as an end line: OpenTelemetry exports a span when it
// ENDS, so work that hangs or dies leaves nothing. A task that stops half-way
// is the case this record exists for, so a start is written first and the
// reader (run-trace.mjs) reports any start that never got its end.
//
// The names follow OpenTelemetry where a convention exists (status: development):
// one trace per task (trace_id), spans with span_id / parent_span_id / kind /
// start_time / end_time / status; a chat's tool call is the MCP server span
// "tools/call <tool>" (mcp.method.name, gen_ai.tool.name, gen_ai.operation.name);
// the agent gets the trace through the TRACEPARENT environment variable (the
// env-carrier form of W3C Trace Context), so its spans join the same trace.
//
// Recording never breaks a task: every write is guarded, and a record that
// cannot be written is given up on for that run, once, with a line in the log.
//
// The record holds what was on the person's screen. It stays on the server,
// is pruned by age and by total size (prune()), and PHONE_CONTROL_RUN_RECORDS=0
// turns it off (the caller then passes root: null and every method does nothing).

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, appendFileSync, renameSync, readdirSync, readFileSync, statSync, lstatSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { scrub } from '../../agent/record.mjs';

export const SCHEMA_VERSION = 1;
/** A run id is a folder name here, so only these characters. */
export const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TERMINAL = new Set(['completed', 'failed', 'stopped']);
const MAX_VALUE_CHARS = 8000;       // one attribute's JSON; longer values are cut and say so
const REMEMBER = 200;               // runs kept in memory for late calls (a status check after the end)
const DAY_MS = 24 * 60 * 60 * 1000;

/** A value as it goes into a record: itself when small, else its first part and its size. */
export function clip(value, max = MAX_VALUE_CHARS) {
  if (value === undefined) return null;
  let text;
  try { text = JSON.stringify(value); } catch { return { unserializable: true }; }
  if (text === undefined) return null;
  return text.length <= max ? value : { truncated: true, chars: text.length, head: text.slice(0, max) };
}

/** Attributes with each value clipped on its own, so one large value cannot cost the others. */
const clipEach = (attributes) => Object.fromEntries(Object.entries(attributes || {}).map(([k, v]) => [k, clip(v)]));

/** W3C Trace Context: version 00, 32 hex trace id, 16 hex parent span id, sampled. */
export const traceparentOf = (traceId, spanId) => `00-${traceId}-${spanId}-01`;

const NOOP_SPAN = Object.freeze({ id: null, end() {} });
/** What a run with no record is given: every method does nothing, and span() just runs the work. */
export const NO_RECORD = Object.freeze({
  on: false, dir: null, traceId: null, rootSpanId: null,
  file: () => null, event() {}, start: () => NOOP_SPAN, span: (_name, _attrs, fn) => fn(), traced: (_prefix, obj) => obj,
  appendLog() {}, traceparent: () => null, close() {},
});

/**
 * @param {object} o
 * @param {string|null} o.root           where run folders go; null records nothing
 * @param {() => number} [o.now]
 * @param {(line: string) => void} [o.log]
 * @param {() => object} [o.versionInfo]  which code is running (version.mjs), stamped into run.json
 * @param {number} [o.keepDays]          a finished run older than this is removed by prune()
 * @param {number} [o.maxBytes]          oldest finished runs are removed until the folder is under this
 * @param {number} [o.pruneEveryMs]      making room when a task ends happens at most this often (it walks every record)
 * @param {(n: number) => Buffer} [o.random]
 */
const REFUSED_MAX_BYTES = 2 * 1024 * 1024;

export function createRunRecords({ root, now = Date.now, log = () => {}, versionInfo = null, keepDays = 14, maxBytes = 2 * 1024 ** 3, pruneEveryMs = 10 * 60 * 1000, random = randomBytes } = {}) {
  // Absolute, always: the agent is started in another folder and is told where
  // to write, so a relative path would put its half of the record somewhere else.
  root = root ? resolve(root) : null;
  const runs = new Map();           // run id → { dir, traceId, rootSpanId, head, status, broken, closed }
  const iso = (t = now()) => new Date(t).toISOString();
  const hex = (n) => random(n).toString('hex');
  let prunedAt = null;

  /** Run a write; a failure stops this run's record and is logged once. */
  function guard(ctx, fn) {
    if (!ctx || ctx.broken) return null;
    try { return fn(); } catch (e) {
      ctx.broken = true;
      log(`run ${ctx.id}: RECORD STOPPED — ${String(e?.message || e).slice(0, 200)}`);
      return null;
    }
  }
  const line = (ctx, rec) => guard(ctx, () => appendFileSync(join(ctx.dir, 'server.jsonl'), `${scrub(JSON.stringify({ ...rec, trace_id: ctx.traceId }))}\n`));
  function writeHead(ctx) {
    guard(ctx, () => {
      const tmp = join(ctx.dir, `run.json.${process.pid}.tmp`);
      writeFileSync(tmp, `${scrub(JSON.stringify(ctx.head, null, 2))}\n`);
      renameSync(tmp, join(ctx.dir, 'run.json'));
    });
  }

  function begin(run) {
    if (!root || !RUN_ID.test(String(run.id))) return null;
    const ctx = { id: run.id, dir: join(root, run.id), traceId: hex(16), rootSpanId: hex(8), head: null, status: null, broken: false, closed: false };
    try { mkdirSync(ctx.dir, { recursive: true, mode: 0o700 }); } catch (e) {
      log(`run ${run.id}: NO RECORD — ${String(e?.message || e).slice(0, 200)}`);
      return null;
    }
    ctx.head = {
      schema_version: SCHEMA_VERSION,
      run_id: run.id,
      trace_id: ctx.traceId,
      root_span_id: ctx.rootSpanId,
      task: run.task,
      user: run.meta?.email || run.uid,
      model: run.meta?.model ?? null,
      max_steps: run.maxSteps,
      when_done: run.meta?.whenDone ?? null,
      phone: { address: run.deviceAddress ?? null },
      server: versionInfo ? safe(versionInfo) : null,
      created_at: run.createdAt,
      status: run.status,
      step: run.step,
      last_action: run.lastAction,
      updated_at: run.updatedAt,
      ended_at: null,
      outcome: null,
      answers: [],
      closed_at: null,
    };
    runs.set(run.id, ctx);
    if (runs.size > REMEMBER) runs.delete(runs.keys().next().value);
    writeHead(ctx);
    line(ctx, { record: 'span_start', span_id: ctx.rootSpanId, parent_span_id: null, name: 'phone_task', kind: 'SERVER', start_time: iso(), attributes: { 'run.id': run.id } });
    return ctx;
  }

  /** The run store's change hook: keeps run.json true to the run, and notes each change of status. */
  function sync(run) {
    if (!root || !run) return;
    let ctx = runs.get(run.id);
    if (!ctx) {
      // Not known here but already on disk: a record this process no longer holds
      // (or another process wrote). Starting it again would overwrite its head.
      if (RUN_ID.test(String(run.id)) && existsSync(join(root, run.id, 'run.json'))) return;
      ctx = begin(run);
    }
    if (!ctx) return;
    const h = ctx.head;
    if (ctx.status !== null && ctx.status !== run.status) {
      line(ctx, { record: 'event', parent_span_id: ctx.rootSpanId, name: 'run.status', time: iso(), attributes: { from: ctx.status, to: run.status, ...(run.status === 'awaiting_answer' ? { question: run.question, options: run.options } : {}), ...(TERMINAL.has(run.status) ? { success: run.success, summary: run.summary, error: run.error } : {}) } });
    }
    ctx.status = run.status;
    Object.assign(h, { status: run.status, step: run.step, last_action: run.lastAction, updated_at: run.updatedAt, answers: run.answers || [] });
    if (TERMINAL.has(run.status) && !h.ended_at) {
      h.ended_at = run.updatedAt;
      h.outcome = { success: run.success, summary: run.summary, error: run.error };
    }
    writeHead(ctx);
  }

  /** What a part of the server records with, for one run. Does nothing when the run has no record. */
  function of(runId) {
    const ctx = runs.get(runId);
    if (!ctx) return NO_RECORD;

    function start(name, attributes = {}, { kind = 'INTERNAL', parent = ctx.rootSpanId } = {}) {
      const id = hex(8);
      const t0 = now();
      line(ctx, { record: 'span_start', span_id: id, parent_span_id: parent, name, kind, start_time: iso(t0), attributes: clipEach(attributes) });
      let ended = false;
      return {
        id,
        /** @param {'OK'|'ERROR'} status */
        end(status = 'OK', more = {}, error = null) {
          if (ended) return;
          ended = true;
          const t1 = now();
          line(ctx, { record: 'span', span_id: id, parent_span_id: parent, name, kind, start_time: iso(t0), end_time: iso(t1), duration_ms: t1 - t0, status, attributes: clipEach({ ...attributes, ...more }), ...(error ? { error: String(error).slice(0, 2000) } : {}) });
        },
      };
    }

    const api = {
      on: true, dir: ctx.dir, traceId: ctx.traceId, rootSpanId: ctx.rootSpanId,
      /** The path of a file in this run's folder. */
      file: (name) => join(ctx.dir, name),
      event(name, attributes = {}, { parent = ctx.rootSpanId } = {}) {
        line(ctx, { record: 'event', parent_span_id: parent, name, time: iso(), attributes: clipEach(attributes) });
      },
      start,
      /**
       * Time `fn` as a span. What it returned goes into the span (`result`,
       * or what `opts.result(value)` makes of it); if it throws, the span ends
       * in ERROR and the error goes on to the caller unchanged.
       */
      async span(name, attributes, fn, opts = {}) {
        const s = start(name, attributes, opts);
        let value;
        try { value = await fn(s); } catch (e) {
          s.end('ERROR', {}, e?.stack || e?.message || e);
          throw e;
        }
        const judged = opts.result ? opts.result(value) : { result: value };
        s.end(judged?.status || 'OK', judged ? Object.fromEntries(Object.entries(judged).filter(([k]) => k !== 'status' && k !== 'error')) : {}, judged?.error || null);
        return value;
      },
      /** `obj` with the named methods recorded as spans "<prefix>.<method>". Other properties pass through. */
      traced(prefix, obj, methods) {
        if (!obj) return obj;
        const wrapped = Object.create(obj);
        for (const m of methods) {
          if (typeof obj[m] !== 'function') continue;
          wrapped[m] = (...args) => api.span(`${prefix}.${m}`, { args }, () => obj[m](...args));
        }
        return wrapped;
      },
      /** One line of a log file in the run's folder, with the time it was written. */
      appendLog(name, text) {
        guard(ctx, () => appendFileSync(join(ctx.dir, name), `${iso()} ${scrub(String(text))}\n`));
      },
      traceparent: (spanId) => traceparentOf(ctx.traceId, spanId),
      /** The task is over, clean-up included: end its span, stamp run.json, make room. */
      close() {
        if (ctx.closed) return;
        ctx.closed = true;
        const t1 = now();
        const h = ctx.head;
        line(ctx, { record: 'span', span_id: ctx.rootSpanId, parent_span_id: null, name: 'phone_task', kind: 'SERVER', start_time: h.created_at, end_time: iso(t1), duration_ms: t1 - Date.parse(h.created_at), status: h.status === 'completed' ? 'OK' : 'ERROR', attributes: { 'run.id': ctx.id, 'run.status': h.status } });
        h.closed_at = iso(t1);
        writeHead(ctx);
        if (prunedAt === null || t1 - prunedAt >= pruneEveryMs) {
          prunedAt = t1;
          try { prune(); } catch (e) { log(`run records: prune failed — ${String(e?.message || e).slice(0, 200)}`); }
        }
      },
    };
    return api;
  }

  /**
   * One tool call the chat made about a run: the MCP server span. Written when
   * the call returns, with when it began, so a status check that waited ten
   * seconds shows as ten seconds.
   */
  function toolCall({ runId, name, args = {}, caller = {}, start, end, result = null, error = null }) {
    const ctx = runs.get(runId);
    if (!ctx) return;
    const failed = !!error || result?.ok === false;
    line(ctx, {
      record: 'span', span_id: hex(8), parent_span_id: ctx.rootSpanId, name: `tools/call ${name}`, kind: 'SERVER',
      start_time: iso(start), end_time: iso(end), duration_ms: end - start, status: failed ? 'ERROR' : 'OK',
      attributes: clipEach({
        'mcp.method.name': 'tools/call', 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name,
        'jsonrpc.request.id': caller.rpcId ?? null,
        'error.type': failed ? String(error ? 'tool_failed' : (result?.error || '_OTHER')) : null,
        arguments: args,
        result: result ? { ok: result.ok, status: result.status, step: result.step, last_action: result.last_action, error: result.error, message: typeof result.message === 'string' ? result.message.slice(0, 600) : undefined, answer: result.answer } : null,
        caller: { platform: caller.platform || null, link_id: caller.linkId || null, traceparent: caller.traceparent || null, user_agent: caller.userAgent || null, asked_for_progress: caller.progressToken === undefined ? null : !!caller.progressToken },
      }),
      ...(error ? { error: String(error).slice(0, 2000) } : {}),
    });
  }

  /**
   * A task the server refused to start (too long, unknown model, phone not
   * ready, one already running): there is no run to file it under, so it goes
   * in refused.jsonl beside the runs, with what was asked in full and why it
   * was refused. Kept to about 2 MB: the older half is dropped when it passes that.
   */
  function refused({ name, args = {}, caller = {}, start, end, result = null, error = null }) {
    if (!root) return;
    const file = join(root, 'refused.jsonl');
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if (existsSync(file) && statSync(file).size > REFUSED_MAX_BYTES) {
        const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
        writeFileSync(file, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`, { mode: 0o600 });
      }
      appendFileSync(file, `${scrub(JSON.stringify({
        time: iso(start), duration_ms: Math.max(0, (end ?? start) - start), tool: name,
        caller: { uid: caller.uid ?? null, platform: caller.platform ?? null },
        error: error ? 'error' : (result?.error ?? null), message: error ? String(error).slice(0, 2000) : (result?.message ?? null),
        arguments: clipEach(args),
      }))}\n`, { mode: 0o600 });
    } catch (e) { log(`run records: could not note a refused ${name}: ${e.message}`); }
  }

  /**
   * Remove finished runs older than keepDays, then the oldest finished runs
   * until the folder is under maxBytes. Only folders this module made are
   * touched: a run-id name holding a run.json. A run still in progress is kept.
   * @returns {{ removed: string[], kept: number, bytes: number }}
   */
  function prune() {
    if (!root) return { removed: [], kept: 0, bytes: 0 };
    let names;
    try { names = readdirSync(root); } catch { return { removed: [], kept: 0, bytes: 0 }; }
    const found = [];
    for (const name of names) {
      if (!RUN_ID.test(name)) continue;
      const dir = join(root, name);
      let head;
      // lstat: a link is never followed, so nothing outside the folder can be removed through one.
      try { if (!lstatSync(dir).isDirectory()) continue; head = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')); } catch { continue; }
      if (head?.run_id !== name) continue;
      const live = runs.get(name);
      // In progress: this process still owns it, or it is not finished and is younger than a day.
      const at = Date.parse(head.closed_at || head.ended_at || head.updated_at || head.created_at) || 0;
      const inProgress = (live && !live.closed) || (!TERMINAL.has(head.status) && now() - at < DAY_MS);
      found.push({ name, dir, at, inProgress, bytes: sizeOf(dir) });
    }
    found.sort((a, b) => a.at - b.at);
    const removed = [];
    let total = found.reduce((s, f) => s + f.bytes, 0);
    const drop = (f) => { rmSync(f.dir, { recursive: true, force: true }); runs.delete(f.name); removed.push(f.name); total -= f.bytes; f.gone = true; };
    for (const f of found) if (!f.inProgress && now() - f.at > keepDays * DAY_MS) drop(f);
    for (const f of found) { if (total <= maxBytes) break; if (!f.gone && !f.inProgress) drop(f); }
    if (removed.length) log(`run records: removed ${removed.length} old run(s); ${found.length - removed.length} kept, ${(total / 1024 / 1024).toFixed(1)} MB`);
    return { removed, kept: found.length - removed.length, bytes: total };
  }

  return { on: !!root, root: root || null, sync, of, toolCall, refused, prune };
}

function safe(fn) { try { return fn(); } catch { return null; } }

function sizeOf(dir) {
  let total = 0;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += sizeOf(p);
    else { try { total += statSync(p).size; } catch { /* gone meanwhile */ } }
  }
  return total;
}
