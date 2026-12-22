// run-trace.mjs — read a task's record back: one timeline, and a verdict on the record itself.
//
// run-record.mjs and agent/record.mjs write; this reads, and only reads. It
// answers two different questions and keeps them apart:
//
//   problems   what went WRONG in the task, as the record shows it: a failed
//              request to the phone, a tool error, a chat that stopped following.
//   gaps       what is MISSING or damaged in the record: a step that started
//              and never ended, a file that is gone or altered, a line that
//              cannot be read, a count that does not add up.
//
// The verdict is about the record, not the task:
//   complete     nothing is missing and every stored file matches its hash
//   unverified   nothing is missing, but the stored files' hashes were not checked
//   incomplete   something is missing (the gaps say what)
//   damaged      something is unreadable or altered
//   running      the task is still going
// A failed task with a complete record is the normal, useful case.
//
// Pure with respect to the world: give it a folder, it returns data; rendering
// returns lines. Used by `phonectl runs` and `phonectl trace`.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_ID } from './run-record.mjs';

const TERMINAL = new Set(['completed', 'failed', 'stopped']);
const BLOB = /^blobs\/sha256\/([0-9a-f]{64})\.[a-z0-9]+$/;
/** No record for this long, in a task that never closed: the server is not coming back to it. */
const STALE_MS = 2 * 60 * 1000;

/** What this reader does not and cannot check. Printed with every trace, so a clean verdict is not read as more than it is. */
export const NOT_CHECKED = [
  'Whether the model chose well. The record shows every choice; judging it is for a person.',
  'Whether a stored screen is what the phone showed at that instant. It is what the runner returned when asked.',
  'What happened on the phone between two requests. Only requests and their answers are recorded.',
  'The chat\'s side. Its tool calls are here; what the assistant said to the person is not.',
  'Clocks. Every time is this server\'s own clock; the agent and the server share one machine.',
];

function readJSON(file) {
  try { return { value: JSON.parse(readFileSync(file, 'utf8')), error: null }; } catch (e) {
    return { value: null, error: e.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

/** A .jsonl file → its records, and the numbers of the lines that are not JSON. */
function readLines(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { return { records: [], bad: [], error: e.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  const records = []; const bad = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try { records.push(JSON.parse(line)); } catch { bad.push(i + 1); }
  });
  return { records, bad, error: null };
}

/** Every stored-file reference inside a value. */
function blobRefs(value, out = new Set()) {
  if (typeof value === 'string') { if (BLOB.test(value)) out.add(value); return out; }
  if (Array.isArray(value)) { for (const v of value) blobRefs(v, out); return out; }
  if (value && typeof value === 'object') for (const v of Object.values(value)) blobRefs(v, out);
  return out;
}

const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const short = (v, n = 110) => {
  if (v === null || v === undefined) return '';
  const s = (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** The runs under `root`, newest first: one row each, from run.json alone. */
export function listRuns(root) {
  let names;
  try { names = readdirSync(root); } catch { return []; }
  const rows = [];
  for (const name of names) {
    if (!RUN_ID.test(name)) continue;
    const { value: h } = readJSON(join(root, name, 'run.json'));
    if (!h || h.run_id !== name) continue;
    const end = ms(h.closed_at) ?? ms(h.ended_at);
    rows.push({
      run_id: name, created_at: h.created_at, status: h.status, success: h.outcome?.success ?? null,
      model: h.model, step: h.step ?? 0, max_steps: h.max_steps ?? null, user: h.user ?? null,
      duration_ms: end !== null && ms(h.created_at) !== null ? end - ms(h.created_at) : null,
      closed: !!h.closed_at, task: h.task ?? '', summary: h.outcome?.summary ?? null,
    });
  }
  return rows.sort((a, b) => (ms(b.created_at) ?? 0) - (ms(a.created_at) ?? 0));
}

/**
 * Read one run's folder.
 * @param {string} dir
 * @param {object} [o]
 * @param {boolean} [o.verify]   check every stored file against its hash (default true)
 * @param {number} [o.now]
 * @returns the report: { found, head, manifest, entries, totals, problems, gaps, damage, verdict, notChecked, files }
 */
export function readRun(dir, { verify = true, now = Date.now() } = {}) {
  const gaps = [];      // missing
  const damage = [];    // unreadable or altered
  const problems = [];  // went wrong in the task
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { found: false, dir };

  const headFile = readJSON(join(dir, 'run.json'));
  const head = headFile.value;
  if (!head) (headFile.error === 'missing' ? gaps : damage).push(`run.json is ${headFile.error}: what was asked, and how it ended, cannot be shown.`);

  const server = readLines(join(dir, 'server.jsonl'));
  if (server.error) (server.error === 'missing' ? gaps : damage).push(`server.jsonl is ${server.error}: the server's own steps are not on record.`);
  for (const n of server.bad) damage.push(`server.jsonl line ${n} cannot be read.`);

  const agentDir = join(dir, 'agent');
  const hasAgentDir = existsSync(agentDir);
  const manifestFile = hasAgentDir ? readJSON(join(agentDir, 'manifest.json')) : { value: null, error: 'missing' };
  const manifest = manifestFile.value;
  const agent = hasAgentDir ? readLines(join(agentDir, 'trace.jsonl')) : { records: [], bad: [], error: 'missing' };
  for (const n of agent.bad) damage.push(`agent/trace.jsonl line ${n} cannot be read.`);

  // ── Spans: pair every start with its end ─────────────────────────────
  const entries = [];
  let seq = 0;
  const add = (e) => { entries.push({ ...e, seq: seq++ }); };
  function take(records, source) {
    const ends = new Map(records.filter((r) => r.record === 'span').map((r) => [r.span_id, r]));
    const placed = new Set();
    const span = (r) => {
      const dur = r.duration_ms ?? r.eval?.latency_ms ?? (ms(r.end_time) !== null && ms(r.start_time) !== null ? ms(r.end_time) - ms(r.start_time) : null);
      add({ source, type: 'span', t: ms(r.start_time), end: ms(r.end_time), duration_ms: dur, name: r.name, status: r.status, r });
    };
    for (const r of records) {
      if (r.record === 'span_start') {
        // A step takes its place in the order where it STARTED, so what happened inside it follows it.
        const end = ends.get(r.span_id);
        if (end) { placed.add(r.span_id); span(end); } else add({ source, type: 'open', t: ms(r.start_time), duration_ms: null, name: r.name, status: 'NEVER ENDED', r });
      } else if (r.record === 'span') {
        if (!placed.has(r.span_id)) span(r);
      } else if (r.record === 'event') {
        add({ source, type: 'event', t: ms(r.time), duration_ms: null, name: r.name, status: null, r });
      }
    }
  }
  take(server.records, 'server');
  take(agent.records, 'agent');
  // Records without a time keep their place after the last timed one before them.
  let last = 0;
  for (const e of entries) { if (e.t === null) e.t = last; else last = e.t; }
  entries.sort((a, b) => a.t - b.t || a.seq - b.seq);

  const spans = (source, test) => entries.filter((e) => e.source === source && e.type === 'span' && test(e));
  const opOf = (e) => e.r.attributes?.['gen_ai.operation.name'];
  const chats = spans('agent', (e) => opOf(e) === 'chat');
  const tools = spans('agent', (e) => opOf(e) === 'execute_tool');
  const phone = spans('agent', (e) => e.r.attributes?.['http.request.method']);
  const agentRoot = spans('agent', (e) => opOf(e) === 'invoke_agent')[0] || null;
  const agentSpan = entries.find((e) => e.source === 'server' && e.name === 'agent' && e.type !== 'event') || null;
  const statusChecks = spans('server', (e) => e.name === 'tools/call get_run_status');
  const closed = !!head?.closed_at;
  const lastAt = entries.reduce((m, e) => Math.max(m, e.end ?? e.t ?? 0), ms(head?.updated_at) ?? 0);
  const running = !!head && !closed && now - lastAt < STALE_MS;

  // ── Gaps: what the record should hold and does not ───────────────────
  if (!running) {
    for (const e of entries.filter((x) => x.type === 'open')) {
      gaps.push(`${e.source === 'agent' ? 'Agent' : 'Server'} step "${e.name}" started at ${iso(e.t)} and never ended${e.r.eval?.step != null ? ` (step ${e.r.eval.step})` : ''}.`);
    }
    if (head && !closed) gaps.push('The server never closed this task: it stopped or restarted while the task was running, so the clean-up is not on record.');
    if (head && closed && !TERMINAL.has(head.status)) gaps.push(`The task was closed while its status was still "${head.status}".`);
  }
  if (agentSpan) {
    if (!hasAgentDir) gaps.push('The agent was started but left no record of its own (no agent/ folder): no model requests, tool calls or screens.');
    else {
      if (!manifest) (manifestFile.error === 'missing' ? gaps : damage).push(`agent/manifest.json is ${manifestFile.error}.`);
      if (agent.error) gaps.push('agent/trace.jsonl is missing: no model requests, tool calls or screens.');
      if (manifest && manifest.state !== 'ended' && !running) gaps.push('The agent never finished its record (its manifest still says "running"): it was killed outright or crashed.');
      if (!agentRoot && manifest?.state === 'ended') gaps.push('The agent\'s closing line (invoke_agent) is missing from its trace.');
    }
    if (!existsSync(join(dir, 'agent.log'))) gaps.push('agent.log is missing: the agent wrote no log line, or the log was not kept.');
  }
  if (head) {
    const foreign = [...server.records, ...agent.records].filter((r) => r.trace_id && r.trace_id !== head.trace_id).length;
    if (foreign) gaps.push(`${foreign} record(s) carry a different trace id from the task's (${head.trace_id}): the agent did not join the task's trace.`);
    if (manifest?.trace_id && manifest.trace_id !== head.trace_id && !foreign) gaps.push('The agent\'s manifest names a different trace from the task\'s.');
    if (agentSpan && manifest && manifest.parent_span_id !== agentSpan.r.span_id) gaps.push('The agent\'s record does not hang under the server\'s step that started it (parent span differs).');
  }
  // The agent counts as it writes; a line removed afterwards shows as a count that does not add up.
  if (manifest?.totals) {
    const want = [['model_calls', chats.length, 'model request(s)'], ['tool_calls', tools.length, 'tool call(s)'], ['device_calls', phone.length, 'request(s) to the phone']];
    for (const [key, have, what] of want) {
      if (typeof manifest.totals[key] === 'number' && manifest.totals[key] !== have) gaps.push(`The agent counted ${manifest.totals[key]} ${what}; its trace holds ${have}.`);
    }
  }

  // ── Stored files: present, and still what was written ────────────────
  const refs = [...blobRefs(agent.records)];
  let verified = 0;
  for (const ref of refs) {
    const file = join(agentDir, ref);
    let bytes;
    try { bytes = readFileSync(file); } catch { gaps.push(`A stored file is missing: agent/${ref}`); continue; }
    if (!verify) continue;
    if (createHash('sha256').update(bytes).digest('hex') !== BLOB.exec(ref)[1]) damage.push(`A stored file was altered (its contents no longer match its name): agent/${ref}`);
    else verified += 1;
  }

  // ── Problems: what went wrong in the task ────────────────────────────
  if (head?.outcome && head.outcome.success !== true) problems.push(`The task ${head.status === 'stopped' ? 'was stopped' : 'did not succeed'}: ${head.outcome.summary || '(no summary)'}${head.outcome.error ? ` [${head.outcome.error}]` : ''}`);
  for (const e of entries) {
    if (e.type === 'event' && e.name === 'abandoned') problems.push(`${e.r.attributes?.why} (${Math.round((e.r.attributes?.ms_since_last_status_check ?? 0) / 1000)} s since the chat last checked; agent ${e.r.attributes?.agent_running ? 'was running' : 'had not started'})`);
    if (e.type === 'event' && e.name === 'task_runner.error') problems.push(`The server's task runner threw: ${e.r.attributes?.message}`);
    if (e.type !== 'span' || e.status !== 'ERROR') continue;
    if (e.name === 'phone_task') continue;                                    // the outcome line above says it
    const a = e.r.attributes || {};
    const why = e.r.error || e.r.eval?.error || a['error.type'] || '';
    if (a['http.request.method']) problems.push(`Request to the phone failed: ${e.name} at ${iso(e.t)} after ${fmtMs(e.duration_ms)} — ${a['error.type']}${e.r.eval?.error ? `: ${e.r.eval.error}` : ''}`);
    else if (opOf(e) === 'chat') problems.push(`Model request failed: ${e.name} (step ${e.r.eval?.step}) — ${short(why, 200)}`);
    else if (opOf(e) === 'execute_tool' && e.source === 'agent') problems.push(`Tool call failed: ${a['gen_ai.tool.name']}(${short(a['gen_ai.tool.call.arguments'], 80)}) (step ${e.r.eval?.step}) — ${short(why, 200)}`);
    else if (e.name === 'agent') {
      // Exit 1 is the agent saying "not done", which the outcome above already says (agent/cli-args.mjs lists the codes).
      const meaning = { 2: 'it rejected its arguments', 42: 'the model API failed for good', 43: 'the phone stopped answering' }[a.exit_code];
      if (a.exit_code !== 1 || a.signal || e.r.error) problems.push(`The agent process ended badly: ${a.signal ? `killed by ${a.signal}` : `exit code ${a.exit_code ?? '?'}`}${meaning ? ` (${meaning})` : ''}${e.r.error ? ` — ${e.r.error}` : ''}`);
    }
    else if (!e.name.startsWith('tools/call')) problems.push(`Server step "${e.name}" failed at ${iso(e.t)}: ${short(why, 200)}`);
  }

  // ── Totals ───────────────────────────────────────────────────────────
  const sum = (list) => list.reduce((s, e) => s + (e.duration_ms || 0), 0);
  const bringUp = entries.find((e) => e.source === 'server' && e.name === 'bring_up' && e.type === 'span') || null;
  const checkTimes = statusChecks.map((e) => e.end ?? e.t).sort((a, b) => a - b);
  let longestQuiet = null;
  for (let i = 1; i < checkTimes.length; i++) longestQuiet = Math.max(longestQuiet ?? 0, statusChecks[i].t - checkTimes[i - 1]);
  // Time the agent was asked to keep the phone still (nobody was following the task). A hold the task ended in has no release: it lasted to the end.
  const holdEvents = entries.filter((e) => e.type === 'event' && (e.name === 'held' || e.name === 'released')).sort((a, b) => a.t - b.t);
  let holds = 0; let heldMs = 0; let heldSince = null;
  for (const e of holdEvents) {
    if (e.name === 'held') { holds += 1; heldSince = e.t; } else if (heldSince !== null) { heldMs += e.r.attributes?.held_ms ?? (e.t - heldSince); heldSince = null; }
  }
  if (heldSince !== null) heldMs += Math.max(0, (ms(head?.closed_at) ?? lastAt) - heldSince);
  const tok = (k) => chats.reduce((s, e) => s + (e.r.attributes?.[k] || 0), 0);
  const cost = chats.reduce((s, e) => s + (e.r.eval?.cost_usd || 0), 0);
  const totals = {
    wall_ms: head && ms(head.created_at) !== null ? (ms(head.closed_at) ?? lastAt) - ms(head.created_at) : null,
    bring_up_ms: bringUp?.duration_ms ?? null,
    agent_ms: agentSpan?.duration_ms ?? null,
    model_calls: chats.length, model_ms: sum(chats), model_failed: chats.filter((e) => e.status === 'ERROR').length,
    tool_calls: tools.length, tool_ms: sum(tools), tool_failed: tools.filter((e) => e.status === 'ERROR').length,
    phone_requests: phone.length, phone_ms: sum(phone), phone_failed: phone.filter((e) => e.status === 'ERROR').length,
    screens: entries.filter((e) => e.source === 'agent' && e.name === 'observation').length,
    input_tokens: tok('gen_ai.usage.input_tokens'), output_tokens: tok('gen_ai.usage.output_tokens'), cost_usd: cost || null,
    status_checks: statusChecks.length, longest_quiet_ms: longestQuiet,
    holds, held_ms: holds ? heldMs : null,
    stored_files: refs.length, stored_files_verified: verify ? verified : null,
  };

  const verdict = damage.length ? 'damaged' : running ? 'running' : gaps.length ? 'incomplete' : verify ? 'complete' : 'unverified';
  return {
    found: true, dir, head, manifest, entries, totals, problems, gaps, damage, verdict,
    notChecked: verify ? NOT_CHECKED : [...NOT_CHECKED, 'Stored files\' hashes: checking was turned off for this reading (--no-verify).'],
    files: { agent_log: existsSync(join(dir, 'agent.log')), bringup_log: existsSync(join(dir, 'bringup.log')), transcript: existsSync(join(agentDir, 'transcript.md')) },
  };
}

/** 0 the record is complete · 1 incomplete, unverified or still running · 2 no such run · 3 damaged */
export function exitCodeOf(report) {
  if (!report.found) return 2;
  return { complete: 0, unverified: 1, incomplete: 1, running: 1, damaged: 3 }[report.verdict];
}

const iso = (t) => (t ? new Date(t).toISOString().slice(11, 23) : '??:??:??.???');
export function fmtMs(n) {
  if (n === null || n === undefined) return '';
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)} s`;
  return `${Math.floor(n / 60000)} min ${Math.round((n % 60000) / 1000)} s`;
}

/** Seconds since the task was asked for; a call that began just before the task existed is negative. */
const offset = (d) => `${d < 0 ? '-' : '+'}${(Math.abs(d) / 1000).toFixed(1)}`;

/** One timeline line's words: what it was, and what came of it. */
function describe(e, payloads) {
  const a = e.r.attributes || {};
  const ev = e.r.eval || {};
  const n = payloads ? 2000 : 110;
  if (e.source === 'agent') {
    if (a['gen_ai.operation.name'] === 'chat') {
      const out = a['gen_ai.output.messages']?.[0]?.parts || [];
      const calls = out.filter((p) => p.type === 'tool_call').map((p) => `${p.name}(${short(p.arguments, payloads ? 400 : 50)})`);
      const said = out.filter((p) => p.type === 'text').map((p) => p.content).join(' ');
      const d = ev.decision ? ` chose ${short(ev.decision.choice ?? ev.decision.chosen ?? '', 40)}${typeof ev.decision.probability === 'number' ? ` p=${ev.decision.probability.toFixed(2)}` : ''}` : '';
      const tries = (ev.raw?.attempts || []).length;
      return [`model   step ${ev.step}  ${a['gen_ai.request.model']}`,
        `${a['gen_ai.usage.input_tokens'] ?? '?'} in / ${a['gen_ai.usage.output_tokens'] ?? '?'} out${tries > 1 ? `, ${tries} tries` : ''}${d}${ev.escalation ? ` [handed over: ${short(ev.escalation.reason ?? ev.escalation, 60)}]` : ''}${calls.length ? ` → ${calls.join(', ')}` : ''}${said ? ` “${short(said, n)}”` : ''}${ev.error ? ` ✗ ${short(ev.error, n)}` : ''}`];
    }
    if (a['gen_ai.operation.name'] === 'execute_tool') {
      return [`tool    step ${ev.step}  ${a['gen_ai.tool.name']}(${short(a['gen_ai.tool.call.arguments'], payloads ? 600 : 60)})`,
        `${ev.skipped ? '(not run) ' : ''}${short(a['gen_ai.tool.call.result'] ?? ev.error, n)}`];
    }
    if (a['gen_ai.operation.name'] === 'invoke_agent') return ['agent   the run, by its own account', short(ev.outcome ?? '', n)];
    if (a['http.request.method']) return [`phone   ${e.name}`, `${a['http.response.status_code'] ?? ''}${a['error.type'] ? ` ✗ ${a['error.type']}${ev.error ? `: ${short(ev.error, n)}` : ''}` : ''}`.trim()];
    if (e.name === 'observation') return [`screen  after step ${ev.step}${ev.app ? `  ${ev.app}` : ''}`, `${(ev.elements || []).length} elements  ${ev.image || ''}`];
    if (e.type === 'open') return [`${e.name}  step ${ev.step ?? '?'}`, ''];
    return [`agent   ${e.name}`, short(ev, n)];
  }
  if (e.name.startsWith('tools/call ')) {
    const res = a.result || {};
    return [`chat    ${a['gen_ai.tool.name']}(${short(payloads ? a.arguments : omit(a.arguments, 'task'), payloads ? 600 : 60)})`,
      `${res.status ?? (res.ok === false ? `✗ ${res.error}` : '')}${res.step ? ` step ${res.step}` : ''}${res.last_action ? ` “${short(res.last_action, 60)}”` : ''}${res.ok === false && res.message ? ` ${short(res.message, n)}` : ''}`.trim()];
  }
  if (e.name === 'run.status') return [`status  ${a.from} → ${a.to}`, short(a.summary ?? a.question ?? '', n)];
  if (e.name === 'bring_up.reading') return [`server  phone is "${a.state}"`, short(a.message, n)];
  if (e.name === 'abandoned') return [a.chat_cancelled ? 'STOPPED from the chat' : 'STOPPED nobody listening', `${a.why} (${a.chat_cancelled ? `${fmtMs(a.ms_since_chat_cancelled ?? 0)} after the chat's notice; ` : ''}${Math.round((a.ms_since_last_status_check ?? 0) / 1000)} s since the last status check)`];
  if (e.name === 'held') return ['HELD    the phone is kept still', `${a.why}${a.agent_running ? '' : ' (the agent had not started yet)'}`];
  if (e.name === 'released') return ['RELEASED the agent carries on', `a status check arrived after ${fmtMs(a.held_ms ?? 0)}`];
  if (e.name === 'chat.cancelled') return ['chat    STOP: the chat cancelled a call', `request ${a.request_id ?? '?'}${a.reason ? ` "${short(a.reason, 60)}"` : ''}; ${a.call_in_flight ? `${a.call_in_flight} was waiting` : 'no call was waiting'}; task ${a.run_status} at step ${a.step ?? 0}`];
  if (e.name === 'prepare_screen' && e.type === 'span') {
    const p = a.result || {};
    const did = [];
    if (p.bannerFound) did.push(`banner "${short(p.text ?? '', 40)}" ${p.cleared ? 'swiped away' : 'could NOT be cleared'}`);
    if (p.leave) did.push(p.leave.inFront ? (p.leave.left ? `${p.leave.app} was in front: left it for the Home screen${p.leave.presses > 1 ? ` (it took ${p.leave.presses} Home presses)` : ''}` : `${p.leave.app} was in front and could NOT be left${p.leave.presses ? ` (${p.leave.presses} Home presses)` : ''}`) : `${p.leave.app} was not in front: the screen was left as it was`);
    return ['server  prepare_screen', did.join('; ') || short(e.r.error ?? '', n) || 'nothing to clear'];
  }
  if (e.name === 'list_apps' && e.type === 'span') {
    const r = a.result || {};
    const how = r.from === 'phone' ? 'read from the phone' : r.from === 'cache' ? `the list in hand, read ${fmtMs(r.age_ms ?? 0)} ago` : r.from === 'old cache' ? `the phone could not be read (${short(r.error ?? '', 60)}): an old list, read ${fmtMs(r.age_ms ?? 0)} ago` : null;
    return ['server  list_apps', how ? `${r.count} installed apps, ${how}` : short(e.r.error ?? 'no list', n)];
  }
  if (e.name === 'agent') return [`server  agent ${a.provider ?? ''} ${short(a.model ?? '', 60)}`, e.type === 'span' ? `exit ${a.exit_code}${a.signal ? ` (${a.signal})` : ''}` : ''];
  if (e.name.startsWith('agent.')) return [`server  agent reported ${e.name.slice(6)}`, short(omit(a, 'type'), n)];
  if (e.type === 'event') return [`server  ${e.name}`, short(a, n)];
  return [`server  ${e.name}`, short(e.r.error ?? a.result ?? '', n)];
}
const omit = (o, k) => { if (!o || typeof o !== 'object') return o; const { [k]: _gone, ...rest } = o; return rest; };

/** Shown only with `all`: routine readings that say "still fine", and the agent's events the agent's own record already holds. */
function routine(e) {
  if (e.source === 'agent') return e.type === 'span' && !!e.r.attributes?.['http.request.method'] && e.status === 'OK';
  if (e.name === 'watch.runner') return e.r.attributes?.runner_healthy !== false;
  if (e.name === 'watch.screen') return e.r.attributes?.locked !== true;
  return ['agent.step', 'agent.thinking', 'agent.action', 'agent.spawned'].includes(e.name);
}

/**
 * The report as lines for a terminal.
 * @param {object} report                 from readRun
 * @param {object} [o]
 * @param {boolean} [o.all]               every record, routine readings included
 * @param {boolean} [o.payloads]          show arguments and answers at length
 */
export function renderRun(report, { all = false, payloads = false } = {}) {
  if (!report.found) return [`No record at ${report.dir}`];
  const { head: h, totals: t, entries } = report;
  const L = [];
  const t0 = ms(h?.created_at) ?? entries[0]?.t ?? 0;
  L.push(`RUN ${h?.run_id ?? '(unknown)'}  ${h?.status ?? '?'}${h?.outcome ? (h.outcome.success ? '  ✓' : '  ✗') : ''}   trace ${h?.trace_id ?? '?'}`);
  if (h) {
    L.push(`  task     ${h.task}`);
    L.push(`  asked    ${h.created_at} by ${h.user}   model ${h.model ?? '(default)'}   up to ${h.max_steps} steps`);
    if (h.server) L.push(`  code     release ${h.server.release} · commit ${h.server.commit} · server ${h.server.server} · agent ${h.server.agent} · device ${h.server.device}${h.server.stale ? ' · STALE (deployed without a restart)' : ''}`);
    if (report.manifest?.device) L.push(`  phone    ${h.phone?.address ?? '?'} · ${report.manifest.device.apps ?? '?'} apps known to the agent (${report.manifest.device.apps_source ?? '?'})`);
    if (h.outcome) L.push(`  outcome  ${h.outcome.success ? 'succeeded' : h.status}: ${h.outcome.summary ?? ''}${h.outcome.error ? ` [${h.outcome.error}]` : ''}`);
  }
  L.push('');
  L.push(`  took ${fmtMs(t.wall_ms)}: ${fmtMs(t.bring_up_ms) || '—'} starting automation, ${fmtMs(t.agent_ms) || '—'} agent`);
  L.push(`  ${t.model_calls} model requests (${fmtMs(t.model_ms)}, ${t.model_failed} failed) · ${t.tool_calls} tool calls (${fmtMs(t.tool_ms)}, ${t.tool_failed} failed) · ${t.phone_requests} requests to the phone (${fmtMs(t.phone_ms)}, ${t.phone_failed} failed) · ${t.screens} screens`);
  L.push(`  ${t.input_tokens} tokens in / ${t.output_tokens} out${t.cost_usd ? ` · $${t.cost_usd.toFixed(4)}` : ''} · ${t.status_checks} status checks from the chat${t.longest_quiet_ms !== null ? ` (longest quiet ${fmtMs(t.longest_quiet_ms)})` : ''}${t.holds ? ` · phone kept still ${t.holds === 1 ? 'once' : `${t.holds} times`}, ${fmtMs(t.held_ms)} in all` : ''}`);
  L.push('');
  L.push('TIMELINE   (time UTC · seconds since asked · how long)');
  let hidden = 0;
  let repeats = 0;
  let lastState = null;
  for (const e of entries) {
    if (!all && routine(e)) { hidden += 1; continue; }
    // While automation starts the phone is read every few seconds: show each CHANGE of state, with its time.
    if (e.name === 'bring_up.reading') {
      const state = e.r.attributes?.state;
      if (!all && state === lastState) { repeats += 1; continue; }
      lastState = state;
    }
    const [what, detail] = describe(e, payloads);
    const flag = e.status === 'ERROR' ? '✗' : e.type === 'open' ? '…' : ' ';
    L.push(`  ${iso(e.t)}  ${offset(e.t - t0).padStart(7)}  ${fmtMs(e.duration_ms).padStart(8)} ${flag} ${e.type === 'open' ? `NEVER ENDED  ${what}` : what}${detail ? `  ${detail}` : ''}`);
  }
  if (hidden || repeats) L.push(`  (${[hidden ? `${hidden} routine records (healthy watch readings, successful requests to the phone)` : '', repeats ? `${repeats} readings of the phone that repeated the state above them` : ''].filter(Boolean).join(' and ')} not shown. --all shows them.)`);
  L.push('');
  L.push(`PROBLEMS in the task (${report.problems.length})`);
  for (const p of report.problems) L.push(`  ✗ ${p}`);
  if (!report.problems.length) L.push('  none recorded');
  L.push('');
  L.push(`GAPS in the record (${report.gaps.length + report.damage.length})`);
  for (const g of report.damage) L.push(`  ! DAMAGED  ${g}`);
  for (const g of report.gaps) L.push(`  ! ${g}`);
  if (!report.gaps.length && !report.damage.length) L.push('  none');
  L.push('');
  L.push(`RECORD: ${report.verdict.toUpperCase()}${report.verdict === 'complete' ? (t.stored_files ? ` — nothing missing; ${t.stored_files_verified} of ${t.stored_files} stored files match their hashes` : ' — nothing missing; no files were stored (the agent did not run)') : report.verdict === 'unverified' ? ` — nothing missing; ${t.stored_files} stored files present, hashes not checked` : report.verdict === 'running' ? ' — the task is still going' : ''}`);
  L.push('');
  L.push('NOT CHECKED');
  for (const n of report.notChecked) L.push(`  - ${n}`);
  L.push('');
  L.push(`FILES  ${report.dir}`);
  L.push(`  run.json · server.jsonl${report.files.agent_log ? ' · agent.log' : ''}${report.files.bringup_log ? ' · bringup.log' : ''}${report.manifest ? ' · agent/manifest.json · agent/trace.jsonl · agent/blobs/' : ''}${report.files.transcript ? ' · agent/transcript.md (with screens)' : ''}`);
  return L;
}

/** The list of runs as lines. */
export function renderList(rows, { limit = 20 } = {}) {
  if (!rows.length) return ['No task records yet.'];
  const L = ['run id              asked (UTC)           status     steps   took         model                task'];
  for (const r of rows.slice(0, limit)) {
    L.push(`${r.run_id.padEnd(18)}  ${String(r.created_at).slice(0, 19).replace('T', ' ')}   ${`${r.status}${r.success === true ? ' ✓' : r.success === false ? ' ✗' : ''}`.padEnd(11)}${`${r.step}/${r.max_steps ?? '?'}`.padEnd(8)}${fmtMs(r.duration_ms).padEnd(13)}${short(r.model ?? '', 20).padEnd(21)}${short(r.task, 60)}`);
  }
  if (rows.length > limit) L.push(`(${rows.length - limit} older not shown; --limit N shows more)`);
  return L;
}
