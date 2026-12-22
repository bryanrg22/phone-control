#!/usr/bin/env node
// run-record.test.mjs — what a task leaves on the server, and whether the
// reader can be trusted to say when that record is not whole.
//
// Three parts:
//   1. the recorder on its own (run-record.mjs), with a scripted clock;
//   2. whole tasks through the REAL server pieces and the REAL agent process
//      (rig/whole-task.mjs), read back with the reader (run-trace.mjs);
//   3. a good record damaged on purpose, one way at a time: each fault must
//      be named by the reader. A reader that says "complete" to all of them
//      would be worth nothing.

import assert from 'node:assert/strict';
import { cpSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunRecords, clip, traceparentOf, NO_RECORD } from '../src/run-record.mjs';
import { readRun, renderRun, renderList, listRuns, exitCodeOf } from '../src/run-trace.mjs';
import { createRunStore } from '../src/runs.mjs';
import { run as phonectl, parseArgs } from '../bin/phonectl.mjs';
import { parseTraceparent } from '../../agent/record.mjs';
import { toolUse } from '../../agent/test/rig/fake-model.mjs';
import { tree, el } from '../../agent/test/rig/fake-runner.mjs';
import { wholeTask, CALLER } from './rig/whole-task.mjs';

let passed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}

const temp = () => mkdtempSync(join(tmpdir(), 'run-record-test-'));
const linesOf = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const DAY = 24 * 60 * 60 * 1000;
// Shaped like a key; not one.
const KEY = `sk-ant-api03-${'A1b2'.repeat(20)}`;

/** A recorder over a scripted clock, with a run already in it. */
function recorder({ task = 'Open Clock', id = 'run_a1', ...opts } = {}) {
  const root = join(temp(), 'runs');
  const clock = { t: Date.parse('2026-12-01T10:00:00.000Z') };
  const logs = [];
  const records = createRunRecords({ root, now: () => clock.t, log: (m) => logs.push(m), versionInfo: () => ({ release: '9.9.9', commit: 'abc' }), ...opts });
  let n = 0;
  const store = createRunStore({ now: () => clock.t, newId: () => (n++ ? `${id}_${n}` : id), onChange: records.sync });
  const run = store.create({ uid: 'u1', task, maxSteps: 7, deviceAddress: '100.64.0.20', meta: { email: 'owner@example.com', model: 'hybrid-decisions', whenDone: 'return' } });
  return { root, dir: join(root, run.id), clock, logs, records, store, run, rec: records.of(run.id) };
}

// ─── 1. the recorder ─────────────────────────────────────────────────────────
console.log('the recorder:');

await ok('a new task is on disk at once: all of what was asked, by whom, with which code', () => {
  const long = `Book the 1:20 pm slot ${'and check every detail '.repeat(60)}`.trim();
  const { dir, run } = recorder({ task: long });
  const head = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.equal(head.task, long, 'the task was cut');
  assert.ok(long.length > 1000);
  assert.equal(head.run_id, run.id);
  assert.equal(head.user, 'owner@example.com');
  assert.equal(head.model, 'hybrid-decisions');
  assert.equal(head.max_steps, 7);
  assert.equal(head.status, 'starting');
  assert.deepEqual(head.server, { release: '9.9.9', commit: 'abc' });
  assert.match(head.trace_id, /^[0-9a-f]{32}$/);
  assert.equal(head.closed_at, null);
  const [first] = linesOf(join(dir, 'server.jsonl'));
  assert.equal(first.record, 'span_start');
  assert.equal(first.name, 'phone_task');
  assert.equal(first.trace_id, head.trace_id);
});

await ok('a step is written when it STARTS, before its work, and again when it ends, with how long it took', async () => {
  const { dir, clock, rec } = recorder();
  let duringWork = null;
  const value = await rec.span('bring_up', { why: 'test' }, async () => {
    duringWork = linesOf(join(dir, 'server.jsonl')).map((l) => `${l.record}:${l.name}`);
    clock.t += 4200;
    return { address: '1.2.3.4' };
  });
  assert.deepEqual(value, { address: '1.2.3.4' }, 'the step\'s own result was changed');
  assert.deepEqual(duringWork, ['span_start:phone_task', 'span_start:bring_up'], 'the start line was not on disk while the work ran');
  const all = linesOf(join(dir, 'server.jsonl'));
  const end = all.at(-1);
  assert.equal(end.record, 'span');
  assert.equal(end.duration_ms, 4200);
  assert.equal(end.status, 'OK');
  assert.equal(end.span_id, all.at(-2).span_id, 'start and end are not the same span');
  assert.deepEqual(end.attributes.result, { address: '1.2.3.4' });
});

await ok('a step whose work throws ends as an error, and the caller still gets the error', async () => {
  const { dir, rec } = recorder();
  await assert.rejects(rec.span('suspend', {}, async () => { throw new Error('tunnel is gone'); }), /tunnel is gone/);
  const end = linesOf(join(dir, 'server.jsonl')).at(-1);
  assert.equal(end.status, 'ERROR');
  assert.match(end.error, /tunnel is gone/);
});

await ok('a step that never ends leaves its start line and nothing else', () => {
  const { dir, rec } = recorder();
  rec.start('agent', { model: 'm' });
  const all = linesOf(join(dir, 'server.jsonl'));
  assert.equal(all.at(-1).record, 'span_start');
  assert.equal(all.filter((l) => l.name === 'agent' && l.record === 'span').length, 0);
});

await ok('a task the server refused is kept beside the runs: what was asked, in full, and why', () => {
  const { root, records, clock } = recorder();
  const task = `Move my appointment. ${'detail '.repeat(500)}`;
  records.refused({ name: 'run_phone_task', args: { task, max_steps: 40 }, caller: { uid: 'u1', platform: 'claude', email: 'owner@example.com' }, start: clock.t, end: clock.t + 4, result: { ok: false, error: 'task_too_long', message: 'That task is 3521 characters; the limit is 500.' } });
  const kept = linesOf(join(root, 'refused.jsonl'));
  assert.deepEqual([kept.length, kept[0].tool, kept[0].error, kept[0].arguments.task, kept[0].arguments.max_steps, kept[0].caller, kept[0].duration_ms], [1, 'run_phone_task', 'task_too_long', task, 40, { uid: 'u1', platform: 'claude' }, 4]);
  assert.match(kept[0].message, /3521 characters/);
  assert.equal(statSync(join(root, 'refused.jsonl')).mode & 0o777, 0o600);
  // It cannot grow without end: past 2 MB the older half goes.
  for (let i = 0; i < 700; i++) records.refused({ name: 'run_phone_task', args: { task: `${i} ${'x'.repeat(3900)}` }, caller: { uid: 'u1' }, start: clock.t + i, end: clock.t + i, result: { ok: false, error: 'task_too_long', message: 'm' } });
  const after = linesOf(join(root, 'refused.jsonl'));
  assert.ok(statSync(join(root, 'refused.jsonl')).size < 2.2 * 1024 * 1024, `refused.jsonl is ${statSync(join(root, 'refused.jsonl')).size} bytes`);
  assert.ok(after.length < 701 && after.at(-1).arguments.task.startsWith('699 '), 'the newest refusal was not kept');
  const off = createRunRecords({ root: null });
  assert.doesNotThrow(() => off.refused({ name: 'run_phone_task', args: {}, start: 0, end: 0, result: { ok: false, error: 'x' } }));
});

await ok('the trace says how many Home presses it took to leave the chat app, when it took more than one', () => {
    const line = (leave) => {
      const { dir, rec } = recorder();
      rec.start('prepare_screen', { leave_app: leave.app }).end(leave.left === false ? 'ERROR' : 'OK', { result: { runnerHealthy: true, bannerFound: false, leave } });
      return renderRun(readRun(dir)).find((l) => /prepare_screen/.test(l));
    };
    const app = 'com.anthropic.claude';
    assert.match(line({ app, inFront: true, left: true, presses: 2 }), /left it for the Home screen \(it took 2 Home presses\)/);
    assert.match(line({ app, inFront: true, left: false, presses: 3 }), /could NOT be left \(3 Home presses\)/);
    const once = line({ app, inFront: true, left: true, presses: 1 });
    assert.match(once, /left it for the Home screen$/, 'one press is the ordinary case and needs no remark');
    assert.match(line({ app, inFront: true, left: true }), /left it for the Home screen$/, 'a record from before presses were counted must still read');
    assert.match(line({ app, inFront: false, left: null, presses: 0 }), /was not in front: the screen was left as it was$/);
  });

await ok('a call from the chat is filed with its real duration, and a refusal is marked as one', () => {
  const { dir, records, run, clock } = recorder();
  records.toolCall({ runId: run.id, name: 'get_run_status', args: { run_id: run.id }, caller: { platform: 'claude', linkId: 'l1', rpcId: 41, userAgent: 'Claude-User', progressToken: true }, start: clock.t, end: clock.t + 10000, result: { ok: true, run_id: run.id, status: 'running', step: 3, last_action: 'Tapping "Save"' } });
  records.toolCall({ runId: run.id, name: 'answer_question', args: { run_id: run.id, answer: 'x' }, caller: {}, start: clock.t, end: clock.t + 5, result: { ok: false, error: 'no_question', message: 'Nothing was asked.' } });
  const [okCall, refused] = linesOf(join(dir, 'server.jsonl')).slice(-2);
  assert.equal(okCall.name, 'tools/call get_run_status');
  assert.equal(okCall.kind, 'SERVER');
  assert.equal(okCall.duration_ms, 10000);
  assert.equal(okCall.attributes['mcp.method.name'], 'tools/call');
  assert.equal(okCall.attributes['gen_ai.tool.name'], 'get_run_status');
  assert.equal(okCall.attributes.result.last_action, 'Tapping "Save"');
  assert.equal(okCall.attributes.caller.platform, 'claude');
  // Which request it was (a later notifications/cancelled names it) and which program asked.
  assert.equal(okCall.attributes['jsonrpc.request.id'], 41);
  assert.equal(okCall.attributes.caller.user_agent, 'Claude-User');
  assert.equal(okCall.attributes.caller.asked_for_progress, true);
  assert.equal(refused.attributes['jsonrpc.request.id'], null);
  assert.equal(refused.attributes.caller.asked_for_progress, null, 'a caller that said nothing about progress must not be recorded as having declined it');
  assert.equal(refused.status, 'ERROR');
  assert.equal(refused.attributes['error.type'], 'no_question');
});

await ok('the head follows the run: each change of status is a line, and the outcome is kept', () => {
  const { dir, store, run, clock } = recorder();
  clock.t += 1000; store.progress(run.id, { step: 1 });
  clock.t += 1000; store.finish(run.id, { success: false, summary: 'It did not work.', error: 'why' });
  const head = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  assert.equal(head.status, 'failed');
  assert.deepEqual(head.outcome, { success: false, summary: 'It did not work.', error: 'why' });
  assert.equal(head.ended_at, '2026-12-01T10:00:02.000Z');
  const changes = linesOf(join(dir, 'server.jsonl')).filter((l) => l.name === 'run.status').map((l) => `${l.attributes.from}>${l.attributes.to}`);
  assert.deepEqual(changes, ['starting>running', 'running>failed']);
});

await ok('closing ends the task\'s own span, once, and stamps the head', () => {
  const { dir, store, run, rec, clock } = recorder();
  store.finish(run.id, { success: true, summary: 'Done.' });
  clock.t += 3000;
  rec.close(); rec.close();
  const roots = linesOf(join(dir, 'server.jsonl')).filter((l) => l.name === 'phone_task' && l.record === 'span');
  assert.equal(roots.length, 1);
  assert.equal(roots[0].status, 'OK');
  assert.equal(roots[0].duration_ms, 3000);
  assert.equal(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).closed_at, '2026-12-01T10:00:03.000Z');
});

await ok('nothing key-shaped reaches the disk: not in the task, a step, or a log line', () => {
  const { dir, rec } = recorder({ task: `Paste ${KEY} into Notes` });
  rec.event('note', { header: `Bearer ${KEY}` });
  rec.appendLog('agent.log', `[model] the key is ${KEY}`);
  const everything = ['run.json', 'server.jsonl', 'agent.log'].map((f) => readFileSync(join(dir, f), 'utf8')).join('');
  assert.equal(everything.includes('sk-ant-api03'), false);
  assert.ok(everything.includes('[redacted]'));
  assert.doesNotThrow(() => linesOf(join(dir, 'server.jsonl')), 'scrubbing broke a line\'s JSON');
});

await ok('a log line is kept whole however long, with the time it was written', () => {
  const { dir, rec } = recorder();
  const long = `[model] ${'x'.repeat(5000)}`;
  rec.appendLog('agent.log', long);
  assert.equal(readFileSync(join(dir, 'agent.log'), 'utf8'), `2026-12-01T10:00:00.000Z ${long}\n`);
});

await ok('a very large value is cut, and says how large it was', () => {
  const big = { text: 'y'.repeat(20000) };
  const cut = clip(big);
  assert.equal(cut.truncated, true);
  assert.equal(cut.chars, JSON.stringify(big).length);
  assert.equal(cut.head.length, 8000);
  assert.deepEqual(clip({ small: 1 }), { small: 1 });
  assert.equal(clip(undefined), null);
});

await ok('one very large value is cut on its own: the rest of the step stays readable', () => {
  const { dir, rec } = recorder();
  rec.event('agent.action', { tool: 'inputText', args: { text: 'z'.repeat(20000) } });
  const e = linesOf(join(dir, 'server.jsonl')).at(-1);
  assert.equal(e.attributes.tool, 'inputText');
  assert.equal(e.attributes.args.truncated, true);
});

await ok('a folder that cannot be made costs the record, never the task', () => {
  const base = temp();
  writeFileSync(join(base, 'runs'), 'a file where the folder should be');
  const logs = [];
  const records = createRunRecords({ root: join(base, 'runs'), log: (m) => logs.push(m) });
  const store = createRunStore({ onChange: records.sync });
  let run;
  assert.doesNotThrow(() => { run = store.create({ uid: 'u', task: 't' }); });
  assert.equal(records.of(run.id), NO_RECORD);
  assert.ok(logs.some((l) => /NO RECORD/.test(l)), logs.join('|'));
});

await ok('a disk that fails mid-task stops that record once, loudly, and the task goes on', async () => {
  const { dir, rec, logs, store, run } = recorder();
  rmSync(dir, { recursive: true });
  writeFileSync(dir, 'not a folder any more');
  assert.doesNotThrow(() => rec.event('one'));
  assert.equal(await rec.span('still_runs', {}, async () => 42), 42, 'the work did not run');
  assert.doesNotThrow(() => store.progress(run.id, { step: 2 }));
  assert.equal(logs.filter((l) => /RECORD STOPPED/.test(l)).length, 1, logs.join('|'));
});

await ok('a run id is a folder name: one that is not safe gets no record and writes nothing', () => {
  const root = join(temp(), 'runs');
  const records = createRunRecords({ root });
  const store = createRunStore({ newId: () => '../escape', onChange: records.sync });
  store.create({ uid: 'u', task: 't' });
  assert.equal(existsSync(join(root, '..', 'escape')), false);
  assert.equal(records.of('../escape'), NO_RECORD);
});

await ok('switched off, it does nothing and the work still runs', async () => {
  const records = createRunRecords({ root: null });
  assert.equal(records.on, false);
  const store = createRunStore({ onChange: records.sync });
  const run = store.create({ uid: 'u', task: 't' });
  const rec = records.of(run.id);
  assert.equal(rec.on, false);
  assert.equal(await rec.span('x', {}, async () => 7), 7);
  assert.doesNotThrow(() => { rec.event('e'); rec.start('s').end(); rec.appendLog('a', 'b'); rec.close(); records.toolCall({ runId: run.id, name: 'n', start: 0, end: 1 }); });
  assert.deepEqual(records.prune(), { removed: [], kept: 0, bytes: 0 });
});

await ok('the trace is handed on in the standard form, and only a valid one is accepted back', () => {
  const tp = traceparentOf('4bf92f3577b34da6a3ce929d0e0e4736', '00f067aa0ba902b7');
  assert.equal(tp, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  assert.deepEqual(parseTraceparent(tp), { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' });
  for (const bad of [undefined, '', 'garbage', tp.toUpperCase(), tp.replace(/^00/, '01'), tp.slice(0, -4), `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, `00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`]) {
    assert.equal(parseTraceparent(bad), null, `accepted ${bad}`);
  }
});

// ─── keeping the disk from filling ───────────────────────────────────────────
console.log('making room:');

/** A finished run's folder, written directly: `ageDays` old, `kb` of files. */
function oldRun(root, id, { ageDays, kb = 1, status = 'completed', now }) {
  const dir = join(root, id);
  mkdirSync(join(dir, 'agent', 'blobs'), { recursive: true });
  const at = new Date(now - ageDays * DAY).toISOString();
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ run_id: id, status, created_at: at, updated_at: at, ended_at: status === 'running' ? null : at, closed_at: status === 'running' ? null : at }));
  writeFileSync(join(dir, 'agent', 'blobs', 'screen.jpg'), Buffer.alloc(kb * 1024));
}

await ok('a finished task older than the limit is removed; newer ones, and anything that is not a task record, stay', () => {
  const root = join(temp(), 'runs'); mkdirSync(root, { recursive: true });
  const now = Date.parse('2026-12-20T00:00:00Z');
  oldRun(root, 'run_old', { ageDays: 15, now });
  oldRun(root, 'run_new', { ageDays: 13, now });
  mkdirSync(join(root, 'notes')); writeFileSync(join(root, 'notes', 'keep.txt'), 'mine');        // no run.json
  mkdirSync(join(root, 'run_other')); writeFileSync(join(root, 'run_other', 'run.json'), JSON.stringify({ run_id: 'someone_else', status: 'completed', created_at: '2020-01-01T00:00:00Z' }));
  const outside = temp(); writeFileSync(join(outside, 'run.json'), JSON.stringify({ run_id: 'run_link', status: 'completed', created_at: '2020-01-01T00:00:00Z' }));
  symlinkSync(outside, join(root, 'run_link'));
  const logs = [];
  const out = createRunRecords({ root, now: () => now, keepDays: 14, log: (m) => logs.push(m) }).prune();
  assert.deepEqual(out.removed, ['run_old']);
  assert.equal(existsSync(join(root, 'run_old')), false);
  assert.equal(existsSync(join(root, 'run_new', 'run.json')), true);
  assert.equal(existsSync(join(root, 'notes', 'keep.txt')), true);
  assert.equal(existsSync(join(root, 'run_other', 'run.json')), true, 'a folder whose run.json names another run was removed');
  assert.equal(existsSync(join(outside, 'run.json')), true, 'a link was followed out of the folder');
  assert.ok(logs.some((l) => /removed 1 old run/.test(l)));
});

await ok('over the size limit, the oldest finished tasks go first, only as many as needed', () => {
  const root = join(temp(), 'runs'); mkdirSync(root, { recursive: true });
  const now = Date.parse('2026-12-20T00:00:00Z');
  oldRun(root, 'run_1', { ageDays: 5, kb: 400, now });
  oldRun(root, 'run_2', { ageDays: 4, kb: 400, now });
  oldRun(root, 'run_3', { ageDays: 3, kb: 400, now });
  const out = createRunRecords({ root, now: () => now, keepDays: 14, maxBytes: 900 * 1024 }).prune();
  assert.deepEqual(out.removed, ['run_1']);
  assert.ok(out.bytes <= 900 * 1024);
  assert.equal(out.kept, 2);
});

await ok('room is made when a task ends, but not on every task: at most once per interval', () => {
  const { root, records, store, run, clock } = recorder({ keepDays: 14, pruneEveryMs: 60000 });
  const stale = () => oldRun(root, `run_old${clock.t}`, { ageDays: 30, now: clock.t });
  const left = () => readdirSync(root).filter((n) => n.startsWith('run_old')).length;
  stale();
  store.finish(run.id, { success: true, summary: 'ok' }); records.of(run.id).close();
  assert.equal(left(), 0, 'the first task to end did not make room');
  stale();
  const second = store.create({ uid: 'u1', task: 't2' }); store.finish(second.id, { success: true, summary: 'ok' }); records.of(second.id).close();
  assert.equal(left(), 1, 'room was made again within the interval');
  clock.t += 60000;
  const third = store.create({ uid: 'u1', task: 't3' }); store.finish(third.id, { success: true, summary: 'ok' }); records.of(third.id).close();
  assert.equal(left(), 0, 'room was not made after the interval');
});

await ok('a record already on disk is never started over by a recorder that does not know it', () => {
  const { root, dir, run, clock } = recorder();
  const before = readFileSync(join(dir, 'run.json'), 'utf8');
  const later = createRunRecords({ root, now: () => clock.t + 5000 });      // a new process, same folder
  later.sync({ ...run, status: 'running', step: 3 });
  assert.equal(readFileSync(join(dir, 'run.json'), 'utf8'), before, 'the head was overwritten');
  assert.equal(linesOf(join(dir, 'server.jsonl')).length, 1, 'a second start line was written');
  assert.equal(later.of(run.id), NO_RECORD);
});

await ok('a task still in progress is never removed for size, and one abandoned by a crash is, in time', () => {
  const root = join(temp(), 'runs'); mkdirSync(root, { recursive: true });
  const now = Date.parse('2026-12-20T00:00:00Z');
  oldRun(root, 'run_live', { ageDays: 0.01, kb: 800, status: 'running', now });
  oldRun(root, 'run_done', { ageDays: 0.5, kb: 800, now });
  oldRun(root, 'run_crashed', { ageDays: 20, kb: 1, status: 'running', now });     // never finished, three weeks ago
  const out = createRunRecords({ root, now: () => now, keepDays: 14, maxBytes: 100 * 1024 }).prune();
  assert.deepEqual(out.removed.sort(), ['run_crashed', 'run_done']);
  assert.equal(existsSync(join(root, 'run_live', 'run.json')), true);
});

// ─── 2. whole tasks ──────────────────────────────────────────────────────────
console.log('a whole task, real server pieces and the real agent:');

const CLOCK = { screen: () => tree(el('Clock')), script: [toolUse([['openApp', { appName: 'Clock' }], ['tap', { x: 50, y: 50 }]]), toolUse('taskComplete', { summary: 'Alarm set.' })] };
const good = await wholeTask(CLOCK);

await ok('it leaves a complete record: nothing missing, every stored file matching its hash', () => {
  assert.equal(good.view.status, 'completed');
  const report = readRun(good.dir);
  assert.deepEqual(report.gaps, []);
  assert.deepEqual(report.damage, []);
  assert.deepEqual(report.problems, []);
  assert.equal(report.verdict, 'complete');
  assert.equal(exitCodeOf(report), 0);
  assert.ok(report.totals.stored_files > 0);
  assert.equal(report.totals.stored_files_verified, report.totals.stored_files);
});

await ok('everything is one trace: the agent\'s records carry the task\'s trace id and hang under the server\'s step', () => {
  const head = JSON.parse(readFileSync(join(good.dir, 'run.json'), 'utf8'));
  const server = linesOf(join(good.dir, 'server.jsonl'));
  const agent = linesOf(join(good.dir, 'agent', 'trace.jsonl'));
  assert.ok(agent.length > 10);
  for (const r of [...server, ...agent]) assert.equal(r.trace_id, head.trace_id);
  const agentStep = server.find((r) => r.record === 'span' && r.name === 'agent');
  const agentRoot = agent.find((r) => r.name === 'invoke_agent phone-agent');
  assert.equal(agentRoot.parent_span_id, agentStep.span_id);
  assert.equal(agentStep.attributes.exit_code, 0);
  const manifest = JSON.parse(readFileSync(join(good.dir, 'agent', 'manifest.json'), 'utf8'));
  assert.equal(manifest.state, 'ended');
  assert.equal(manifest.trace_id, head.trace_id);
});

await ok('every server step is there, in order, each started before it ended', () => {
  const server = linesOf(join(good.dir, 'server.jsonl'));
  const ended = server.filter((r) => r.record === 'span' && !r.name.startsWith('tools/call')).map((r) => r.name);
  assert.deepEqual(ended, ['bring_up', 'screen_state', 'prepare_screen', 'agent', 'return_to_app', 'cancel_bring_up', 'suspend', 'phone_task']);
  for (const end of server.filter((r) => r.record === 'span' && !r.name.startsWith('tools/call'))) {
    const startAt = server.findIndex((r) => r.record === 'span_start' && r.span_id === end.span_id);
    assert.ok(startAt >= 0 && startAt < server.indexOf(end), `${end.name} has no start line before its end`);
  }
  assert.equal(server.filter((r) => r.name === 'tools/call run_phone_task').length, 1);
  assert.ok(server.filter((r) => r.name === 'tools/call get_run_status').length >= 1);
  assert.ok(server.some((r) => r.name === 'agent.done'));
});

await ok('every request the agent made to the phone is on record: as many as the phone received', () => {
  const agent = linesOf(join(good.dir, 'agent', 'trace.jsonl'));
  const calls = agent.filter((r) => r.attributes?.['http.request.method']);
  assert.equal(calls.length, good.runner.calls.length, 'the record and the phone disagree on how many requests were made');
  assert.deepEqual(calls.map((r) => r.name).sort(), good.runner.calls.map((c) => `${c.method} ${c.path}`).sort());
  for (const c of calls) { assert.equal(c.kind, 'CLIENT'); assert.equal(c.attributes['http.response.status_code'], 200); assert.equal(c.attributes['server.port'], good.runner.port); }
});

await ok('each model request and tool call has a start line with the same id as its end; each screen names its app', () => {
  const agent = linesOf(join(good.dir, 'agent', 'trace.jsonl'));
  const work = agent.filter((r) => r.record === 'span' && ['chat', 'execute_tool'].includes(r.attributes?.['gen_ai.operation.name']));
  assert.equal(work.length, 5);                                  // 2 model requests, 3 tool calls
  for (const end of work) {
    const startAt = agent.findIndex((r) => r.record === 'span_start' && r.span_id === end.span_id);
    assert.ok(startAt >= 0 && startAt < agent.indexOf(end), `${end.name} has no start line before its end`);
  }
  const screens = agent.filter((r) => r.name === 'observation');
  assert.equal(screens.length, 2);
  assert.ok('app' in screens[0].eval);
});

await ok('the agent\'s whole log is kept, and the key is nowhere in the folder', () => {
  const log = readFileSync(join(good.dir, 'agent.log'), 'utf8');
  assert.match(log, /\[setup\] runner 127\.0\.0\.1/);
  assert.match(log, /\[outcome\] completed: Alarm set\./);
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  const everything = walk(good.dir).map((f) => readFileSync(f, 'latin1')).join('');
  assert.equal(everything.includes('TESTKEY0'), false);
  assert.equal(everything.includes('sk-ant-api03'), false);
});

await ok('the trace reads as one timeline, and the list shows the task', () => {
  const text = renderRun(readRun(good.dir)).join('\n');
  for (const want of ['Set an alarm for 6:45', 'server  bring_up', 'model   step 1', 'openApp({"appName":"Clock"})', 'Opened Clock', 'chat    run_phone_task', 'chat    get_run_status', 'status  running → completed', 'server  suspend', 'RECORD: COMPLETE', 'NOT CHECKED', 'PROBLEMS in the task (0)']) {
    assert.ok(text.includes(want), `the trace does not show: ${want}`);
  }
  const order = ['server  bring_up', 'model   step 1', 'tool    step 1  openApp', 'model   step 2', 'server  suspend'].map((s) => text.indexOf(s));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the timeline is out of order');
  assert.ok(!text.includes('phone   GET /deviceInfo'), 'routine requests were not folded away');
  assert.ok(renderRun(readRun(good.dir), { all: true }).join('\n').includes('phone   GET /deviceInfo'));
  const rows = listRuns(good.root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].run_id, good.runId);
  assert.equal(rows[0].success, true);
  assert.equal(rows[0].closed, true);
});

await ok('phonectl runs and phonectl trace print it; an unknown or unsafe id is refused', () => {
  const list = phonectl(['runs'], { runsDir: good.root });
  assert.ok(list.some((l) => l.includes(good.runId)));
  assert.equal(JSON.parse(phonectl(['runs', '--json'], { runsDir: good.root }).join('\n'))[0].run_id, good.runId);
  const trace = phonectl(['trace', '--all', good.runId], { runsDir: good.root });      // a switch before the id
  assert.equal(trace.exitCode, 0);
  assert.ok(trace.join('\n').includes('RECORD: COMPLETE'));
  assert.equal(JSON.parse(phonectl(['trace', good.runId, '--json'], { runsDir: good.root }).join('\n')).verdict, 'complete');
  const missing = phonectl(['trace', 'run_nope'], { runsDir: good.root });
  assert.equal(missing.exitCode, 2);
  assert.throws(() => phonectl(['trace', '../../etc'], { runsDir: good.root }), /not a run id/);
  assert.throws(() => phonectl(['trace'], { runsDir: good.root }), /usage/);
  assert.throws(() => phonectl(['runs', '--limit', 'x'], { runsDir: good.root }), /--limit/);
  assert.deepEqual(parseArgs(['trace', '--all', 'run_x']).positional, ['trace', 'run_x']);
  assert.deepEqual(phonectl(['runs'], { runsDir: join(good.root, 'nowhere') }).slice(0, 1), ['No task records yet.']);
  // --dir: a copy of the records taken off the server.
  assert.ok(phonectl(['runs', '--dir', good.root], { runsDir: '/nowhere' }).some((l) => l.includes(good.runId)));
  assert.equal(phonectl(['trace', good.runId, '--dir', good.root], { runsDir: '/nowhere' }).exitCode, 0);
  assert.throws(() => phonectl(['trace', good.runId, '--dir'], { runsDir: good.root }), /--dir needs a folder/);
});

await ok('a records folder given as a relative path still gets the whole record: the agent starts in another folder', async () => {
  const base = temp();
  const before = process.cwd();
  process.chdir(base);
  let t;
  try { t = await wholeTask({ ...CLOCK, root: 'runs' }); } finally { process.chdir(before); }
  assert.equal(t.records.root, join(realpathSync(base), 'runs'));
  const dir = join(base, 'runs', t.runId);
  assert.ok(existsSync(join(dir, 'agent', 'manifest.json')), 'the agent wrote its record somewhere else');
  assert.equal(readRun(dir).verdict, 'complete');
  rmSync(base, { recursive: true, force: true });
});

await ok('a call that names someone else\'s task is not written into that task\'s record', async () => {
  const before = readFileSync(join(good.dir, 'server.jsonl'), 'utf8');
  const stranger = { uid: 'u2', email: 'someone-else@example.com', platform: 'claude' };
  const answer = await good.api.call('get_run_status', { run_id: good.runId }, stranger);
  assert.equal(answer.ok, false, 'the stranger was shown the task');
  await good.api.call('stop_run', { run_id: good.runId }, stranger);
  assert.equal(readFileSync(join(good.dir, 'server.jsonl'), 'utf8'), before, 'another person\'s call was filed in this task\'s record');
  // The owner's own late check still is: a status check after the end belongs to the task.
  await good.api.call('get_run_status', { run_id: good.runId }, { uid: 'u1', email: 'owner@example.com' });
  assert.equal(linesOf(join(good.dir, 'server.jsonl')).length, before.trim().split('\n').length + 1);
  assert.equal(readRun(good.dir).verdict, 'complete', 'a status check after the end made the record incomplete');
});

await ok('recording changes nothing the model is sent, and nothing about how the phone is started', async () => {
  const off = await wholeTask({ ...CLOCK, root: null });
  assert.equal(off.view.status, 'completed');
  assert.equal(off.dir, null);
  const strip = (reqs) => JSON.stringify(reqs.map((r) => r.body)).replace(/toolu_\d+/g, 'toolu_N');
  assert.equal(strip(off.model.requests), strip(good.model.requests), 'the model was sent something different when the task was recorded');
  assert.deepEqual(off.runner.calls.map((c) => `${c.method} ${c.path}`), good.runner.calls.map((c) => `${c.method} ${c.path}`), 'the phone was asked different things');
  assert.deepEqual(off.statusOpts.filter((o) => o?.start), [{ start: true }], 'with records off, bring-up must be asked for exactly as before');
  assert.deepEqual(good.statusOpts.filter((o) => o?.start), [{ start: true, logFile: join(good.dir, 'bringup.log') }]);
  off.cleanup();
});

console.log('tasks that go wrong still leave a complete record that says why:');

await ok('the phone answers with an error mid-task: the failed request is named, with its status', async () => {
  const t = await wholeTask({ ...CLOCK, script: ({ runner }) => [toolUse('openApp', { appName: 'Clock' }), () => { runner.kill(); return toolUse('tap', { x: 50, y: 50 }); }, toolUse('taskFailed', { reason: 'The phone stopped answering.' })] });
  const report = readRun(t.dir);
  assert.notEqual(t.view.status, 'completed');
  assert.ok(report.problems.some((p) => /Request to the phone failed: POST \/touch .* 503/.test(p)), report.problems.join('\n'));
  assert.ok(report.totals.phone_failed >= 1);
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('the phone drops off the network mid-task: "fetch failed" comes with its cause', async () => {
  const t = await wholeTask({ ...CLOCK, script: ({ runner }) => [toolUse('openApp', { appName: 'Clock' }), () => { runner.drop(); return toolUse('tap', { x: 50, y: 50 }); }, toolUse('taskFailed', { reason: 'The phone stopped answering.' })] });
  const report = readRun(t.dir);
  const failed = linesOf(join(t.dir, 'agent', 'trace.jsonl')).filter((r) => r.attributes?.['http.request.method'] && r.status === 'ERROR');
  assert.ok(failed.length >= 1, 'no failed request was recorded');
  assert.equal(failed[0].attributes['http.response.status_code'], null);
  assert.match(failed[0].attributes['error.type'], /^(ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET)$/);
  assert.match(failed[0].eval.error, /fetch failed \(.+\)/, 'the cause under "fetch failed" was not kept');
  assert.ok(report.problems.some((p) => /Request to the phone failed/.test(p)));
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('the chat stops following: the record says so, with how long it had been quiet', async () => {
  const t = await wholeTask({ ...CLOCK, script: [toolUse('tap', { x: 50, y: 50 })], poll: false, limits: { abandonMs: 400, clientCheckMs: 50 } });
  const report = readRun(t.dir);
  assert.equal(t.view.status, 'stopped');
  const gone = linesOf(join(t.dir, 'server.jsonl')).find((r) => r.name === 'abandoned');
  assert.ok(gone, 'no abandoned record');
  assert.equal(gone.attributes.agent_running, true);
  assert.ok(gone.attributes.ms_since_last_status_check >= 400);
  assert.ok(report.problems.some((p) => /chat stopped following/.test(p)), report.problems.join('\n'));
  assert.equal(report.totals.status_checks, 0);
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('an app the built-in names do not have is opened by name once the phone\'s own list is handed over (Best Buy, run_mxxxdk5w02)', async () => {
  const BESTBUY = {
    task: 'Go to Best Buy and check on my order.',
    screen: (s) => tree(el(s.app === 'com.bestbuy.buyphone' ? 'Orders' : 'Home')),
    script: [toolUse('openApp', { appName: 'Best Buy' }), toolUse('taskComplete', { summary: 'Order found.' })],
  };
  // Before: the agent has 58 built-in names, Best Buy is not one, and openApp can only refuse.
  const before = await wholeTask(BESTBUY);
  assert.equal(before.runner.callsTo('/launchApp').length, 0);
  assert.match(JSON.stringify(before.model.requests[1].body), /App \\"Best Buy\\" not found/);
  assert.doesNotMatch(JSON.stringify(before.model.requests[0].body.system), /Best Buy/);
  before.cleanup();

  const t = await wholeTask({ ...BESTBUY, phoneApps: { 'Best Buy': 'com.bestbuy.buyphone', Spotify: 'com.spotify.client' } });
  assert.equal(t.view.status, 'completed');
  assert.deepEqual(t.runner.callsTo('/launchApp').map((c) => c.body.bundleId), ['com.bestbuy.buyphone']);
  const system = JSON.stringify(t.model.requests[0].body.system);
  assert.match(system, /<AVAILABLE_APPS>[^<]*Best Buy[^<]*<\/AVAILABLE_APPS>/);
  assert.match(system, /<AVAILABLE_APPS>[^<]*Settings[^<]*<\/AVAILABLE_APPS>/, 'Apple\'s own apps were lost');
  assert.doesNotMatch(system, /Instagram|Robinhood/, 'apps this phone does not have are still offered');
  assert.match(JSON.stringify(t.model.requests[1].body), /Opened Best Buy/);
  const server = linesOf(join(t.dir, 'server.jsonl'));
  const listed = server.find((r) => r.record === 'span' && r.name === 'list_apps');
  assert.deepEqual([listed.status, listed.attributes.result.from, listed.attributes.result.count], ['OK', 'phone', 2]);
  const steps = server.filter((r) => r.record === 'span' && !r.name.startsWith('tools/call')).map((r) => r.name);
  assert.deepEqual(steps.slice(0, 5), ['bring_up', 'screen_state', 'prepare_screen', 'list_apps', 'agent']);
  assert.equal(server.find((r) => r.record === 'span' && r.name === 'prepare_screen').attributes.leave_app, 'com.anthropic.claude');
  const manifest = JSON.parse(readFileSync(join(t.dir, 'agent', 'manifest.json'), 'utf8'));
  assert.match(manifest.device.apps_source, /the phone's own list: 2 installed/);
  const report = readRun(t.dir);
  assert.match(renderRun(report).join('\n'), /list_apps\s+2 installed apps, read from the phone/);
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('the phone\'s app list cannot be read: the task still runs on the built-in names, and the trace says so', async () => {
  const t = await wholeTask({ ...CLOCK, phoneApps: null });
  assert.equal(t.view.status, 'completed');
  const report = readRun(t.dir);
  assert.ok(report.problems.some((p) => /apps could not be read \(no live tunnel to the phone\): the agent has only its built-in names/.test(p)), report.problems.join('\n'));
  assert.match(JSON.parse(readFileSync(join(t.dir, 'agent', 'manifest.json'), 'utf8')).device.apps_source, /built-in list/);
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('Stop is pressed in the chat mid-task: the agent is ended within the grace, and the record shows the notice and what it did', async () => {
  let cancelledAt = 0; let agentGoneAt = 0; let phoneCallsAtStop = 0;
  const taps = Array.from({ length: 30 }, () => toolUse('tap', { x: 50, y: 50 }));
  const t = await wholeTask({
    ...CLOCK, script: taps, maxSteps: 30, limits: { cancelGraceMs: 300, clientCheckMs: 50, abandonMs: 600000, dropGraceMs: 600000 },
    chat: async ({ mcp, runId, runner, agent, sleep, store }) => {
      const status = (id) => mcp.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_run_status', arguments: { run_id: runId } } }, CALLER);
      for (let i = 1; i <= 400 && !(store._raw(runId)?.step >= 2); i++) await status(i);   // followed, until the agent is at work
      agent().once('close', () => { agentGoneAt = Date.now(); phoneCallsAtStop = runner.calls.length; });
      await status(900);                                              // answered…
      cancelledAt = Date.now();
      await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 900, reason: 'User requested cancellation' } }, CALLER);   // …then Stop: nothing is waiting
      for (let i = 0; i < 200 && !agentGoneAt; i++) await sleep(20); // the chat is stopped: it asks nothing more
      await sleep(300);
      assert.equal(runner.calls.length, phoneCallsAtStop, 'the phone was still being driven after the agent was ended');
    },
  });
  assert.ok(agentGoneAt, 'the agent went on after Stop');
  assert.ok(agentGoneAt - cancelledAt < 2000, `the agent ran for ${agentGoneAt - cancelledAt} ms after Stop (grace 300 ms)`);
  assert.equal(t.view.status, 'stopped');
  assert.match(t.view.summary, /Stop was pressed in the chat/);
  const server = linesOf(join(t.dir, 'server.jsonl'));
  const notice = server.find((r) => r.name === 'chat.cancelled');
  assert.deepEqual([notice?.attributes.request_id, notice?.attributes.reason, notice?.attributes.call_in_flight, notice?.attributes.run_status], [900, 'User requested cancellation', null, 'running']);
  const stop = server.find((r) => r.name === 'abandoned');
  assert.equal(stop?.attributes.chat_cancelled, true);
  assert.ok(stop.attributes.ms_since_chat_cancelled >= 300 && stop.attributes.ms_since_chat_cancelled < 1500, String(stop.attributes.ms_since_chat_cancelled));
  assert.deepEqual(server.filter((r) => r.record === 'span' && ['return_to_app', 'suspend'].includes(r.name)).map((r) => r.name), ['return_to_app', 'suspend'], 'the phone was not left clean');
  const report = readRun(t.dir);
  const shown = renderRun(report).join('\n');
  assert.match(shown, /STOP: the chat cancelled a call\s+request 900 "User requested cancellation"; no call was waiting; task running at step \d+/);
  assert.match(shown, /STOPPED from the chat/);
  assert.ok(report.problems.some((p) => /Stop was pressed in the chat/.test(p)), report.problems.join('\n'));
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('the chat goes quiet mid-task: the phone is kept still, nothing is lost, and the task finishes when the chat comes back', async () => {
  let tapsAtHold = -1; let tapsAfterQuiet = -1; let heldFor = 0; let asksAtHold = -1; let asksAfterQuiet = -1; let phoneAtHold = -1; let phoneAfterQuiet = -1;
  const taps = [...Array.from({ length: 12 }, () => toolUse('tap', { x: 50, y: 50 })), toolUse('taskComplete', { summary: 'Twelve taps.' })];
  let look = 0;   // a screen that changes at every look, so the agent is not ended for making no progress
  const t = await wholeTask({
    ...CLOCK, screen: () => tree(el(`Clock ${look++}`)), script: taps, maxSteps: 30, limits: { holdAfterMs: 300, clientCheckMs: 50, abandonMs: 600000, dropGraceMs: 600000, cancelGraceMs: 600000 },
    chat: async ({ mcp, runId, runner, model, sleep, store }) => {
      const status = (id) => mcp.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_run_status', arguments: { run_id: runId } } }, CALLER);
      for (let i = 1; i <= 400 && !(store._raw(runId)?.step >= 2); i++) await status(i);   // followed, until the agent is at work
      // The chat does something else. Nothing tells the server so; it only stops hearing from it.
      for (let i = 0; i < 200 && !store._raw(runId)?.held; i++) await sleep(20);
      assert.equal(store._raw(runId)?.held, true, 'the agent was never asked to hold');
      await sleep(400);                                     // the step under way may finish looking, and a request already on its way may land
      tapsAtHold = runner.callsTo('/touch').length; asksAtHold = model.requests.length; phoneAtHold = runner.calls.length;
      const heldAt = Date.now();
      await sleep(900);
      tapsAfterQuiet = runner.callsTo('/touch').length; asksAfterQuiet = model.requests.length; phoneAfterQuiet = runner.calls.length;
      assert.equal(store._raw(runId)?.status, 'running', 'a quiet chat ended the task');
      heldFor = Date.now() - heldAt;
      for (let i = 500; i < 2500; i++) {                    // the chat comes back and follows the task to its end
        const res = await status(i);
        if (/"status":"(completed|failed|stopped)"/.test(JSON.stringify(res))) break;
      }
    },
  });
  assert.ok(tapsAtHold >= 1, 'the agent had not acted before the hold');
  assert.equal(tapsAfterQuiet, tapsAtHold, `the phone was tapped ${tapsAfterQuiet - tapsAtHold} time(s) while nobody was listening (${heldFor} ms)`);
  // Held at the top of a step, the agent waits there: it neither asks the model nor looks at the phone, so what it does next is chosen on the screen as it is when the chat is back.
  assert.equal(asksAfterQuiet, asksAtHold, `the model was asked ${asksAfterQuiet - asksAtHold} time(s) while nobody was listening`);
  assert.equal(phoneAfterQuiet, phoneAtHold, `the phone was asked ${phoneAfterQuiet - phoneAtHold} time(s) while nobody was listening`);
  assert.equal(t.view.status, 'completed', t.view.summary);
  assert.match(t.view.summary, /Twelve taps/);
  assert.ok(t.runner.callsTo('/touch').length > tapsAtHold, 'the agent did not carry on after the hold');
  const server = linesOf(join(t.dir, 'server.jsonl'));
  const held = server.find((r) => r.name === 'held'); const released = server.find((r) => r.name === 'released');
  assert.match(held?.attributes.why || '', /has not checked on the task/);
  assert.equal(held.attributes.agent_running, true);
  assert.ok(released?.attributes.held_ms >= 900, String(released?.attributes.held_ms));
  assert.equal(server.some((r) => r.name === 'abandoned'), false);
  const agentLog = readFileSync(join(t.dir, 'agent.log'), 'utf8');
  assert.match(agentLog, /\[hold\] nobody is following the task in the chat: keeping the phone still/);
  assert.match(agentLog, /\[hold\] released after \d+\.\d s/);
  const report = readRun(t.dir);
  const shown = renderRun(report).join('\n');
  assert.match(shown, /HELD\s+the phone is kept still\s+the chat has not checked on the task/);
  assert.match(shown, /RELEASED the agent carries on\s+a status check arrived after/);
  assert.match(shown, /status checks from the chat \(longest quiet [\d.]+ (ms|s)\) · phone kept still once, [\d.]+ (ms|s) in all/);
  assert.ok(report.totals.holds === 1 && report.totals.held_ms >= 900 && report.totals.held_ms < 5000, JSON.stringify([report.totals.holds, report.totals.held_ms]));
  assert.equal(readRun(good.dir).totals.holds, 0);
  assert.doesNotMatch(renderRun(readRun(good.dir)).join('\n'), /kept still/);
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('automation ends before the agent\'s first request (both volume buttons, at once): the agent still leaves a record and a log', async () => {
  // run_mxy8dstg07 (2026-12-22): the agent's first request was refused, it ended, and it left nothing of its own.
  const t = await wholeTask({ ...CLOCK, onAgent: ({ runner }) => { runner.drop(); } });
  assert.notEqual(t.view.status, 'completed');
  const manifest = JSON.parse(readFileSync(join(t.dir, 'agent', 'manifest.json'), 'utf8'));
  assert.equal(manifest.outcome.status, 'device_lost');
  assert.match(manifest.outcome.reason, /the runner on the phone is not answering at 127\.0\.0\.1:\d+/);
  const agentLog = readFileSync(join(t.dir, 'agent.log'), 'utf8');
  assert.match(agentLog, /\[setup\] the runner on the phone is not answering/);
  assert.match(agentLog, /\[outcome\] device_lost/);
  const trace = linesOf(join(t.dir, 'agent', 'trace.jsonl'));
  assert.ok(trace.some((r) => /deviceInfo/.test(JSON.stringify(r)) && /ECONNREFUSED|ECONNRESET|UND_ERR/.test(JSON.stringify(r))), 'the refused request is not in the agent\'s record');
  const report = readRun(t.dir);
  assert.deepEqual(report.gaps, [], report.gaps.join(' | '));
  assert.equal(report.verdict, 'complete');
  const shown = renderRun(report).join('\n');
  assert.match(shown, /RECORD: COMPLETE/);
  t.cleanup();
});

await ok('held, and the server never lets it go (it was restarted): the agent ends by itself, with the phone as it is', async () => {
  let look = 0; let code = null; let phoneAtHold = -1; let phoneAtEnd = -1;
  const taps = Array.from({ length: 30 }, () => toolUse('tap', { x: 50, y: 50 }));
  let t;
  {
    t = await wholeTask({
      agentEnv: { AGENT_HOLD_MAX_MS: '500' },
      ...CLOCK, screen: () => tree(el(`Clock ${look++}`)), script: taps, maxSteps: 30, limits: { holdAfterMs: 300, clientCheckMs: 50, abandonMs: 600000, dropGraceMs: 600000, cancelGraceMs: 600000 },
      chat: async ({ mcp, runId, runner, agent, sleep, store }) => {
        const status = (id) => mcp.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_run_status', arguments: { run_id: runId } } }, CALLER);
        for (let i = 1; i <= 400 && !(store._raw(runId)?.step >= 2); i++) await status(i);
        agent().once('close', (c) => { code = c; phoneAtEnd = runner.calls.length; });
        for (let i = 0; i < 200 && !store._raw(runId)?.held; i++) await sleep(20);
        await sleep(400);
        phoneAtHold = runner.calls.length;
        for (let i = 0; i < 300 && code === null; i++) await sleep(20);   // the chat never comes back
      },
    });
  }
  assert.equal(code, 1, 'the agent did not end as "stopped"');
  assert.equal(phoneAtEnd, phoneAtHold, 'the agent touched the phone on its way out');
  assert.match(readFileSync(join(t.dir, 'agent.log'), 'utf8'), /\[hold\] nobody came back in \d+ min: ending/);
  assert.notEqual(t.view.status, 'completed');
  t.cleanup();
});

await ok('automation is ended on the phone mid-task: the agent asks the model nothing more, and the task ends "stopped on the phone"', async () => {
  let ctx = null;
  const GONE = { runnerHealthy: false, phoneNet: 'wifi', lastSession: { endedOnDevice: true } };
  const launched = [];
  const t = await wholeTask({
    ...CLOCK,
    script: ({ runner }) => [toolUse('openApp', { appName: 'Clock' }), () => { runner.drop(); return toolUse('tap', { x: 50, y: 50 }); }, toolUse('taskFailed', { reason: 'I could not leave the app and a retry failed with a fetch error.' })],
    onAgent: (c) => { ctx = c; },
    // The watchdog reads "healthy" throughout: what is tested is the agent's own report.
    supervisor: { inspect: async () => (ctx?.store._raw(ctx.run.id)?.deviceLost ? GONE : { runnerHealthy: true, phoneNet: 'wifi' }), launchApp: async (w, id) => { launched.push(id); return { launched: true, via: 'tunnel', foreground: null }; } },
  });
  assert.equal(t.model.requests.length, 2, `the model was asked ${t.model.requests.length} times: after the phone was gone it was asked again and could make up an account of it (run_mxxxdk5w02)`);
  assert.equal(t.view.status, 'stopped');
  assert.equal(t.view.success, false);
  assert.match(t.view.summary, /stopped on the phone itself \(both volume buttons were held\), so the task ended at step 2/);
  assert.deepEqual(launched, ['com.anthropic.claude'], 'the person was not put back in the chat');
  const server = linesOf(join(t.dir, 'server.jsonl'));
  const agent = server.find((r) => r.record === 'span' && r.name === 'agent');
  assert.equal(agent.attributes.exit_code, 43);
  assert.ok(server.some((r) => r.record === 'span' && r.name === 'why_lost'), 'the server did not ask why the phone went quiet');
  const manifest = JSON.parse(readFileSync(join(t.dir, 'agent', 'manifest.json'), 'utf8'));
  assert.equal(manifest.outcome.status, 'device_lost');
  assert.match(manifest.outcome.reason, /stopped answering \((ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET)\)/);
  const report = readRun(t.dir);
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  t.cleanup();
});

await ok('automation never comes up and the chat leaves: recorded as stopped before the agent started', async () => {
  const t = await wholeTask({ ...CLOCK, poll: false, limits: { abandonMs: 300, clientCheckMs: 50, startPollMs: 60 }, phone: () => ({ ready: false, state: 'waiting_on_phone', message: 'Enter your passcode on the phone.' }) });
  const report = readRun(t.dir);
  const server = linesOf(join(t.dir, 'server.jsonl'));
  assert.equal(t.view.status, 'stopped');
  assert.ok(server.filter((r) => r.name === 'bring_up.reading' && r.attributes.state === 'waiting_on_phone').length >= 2);
  assert.equal(server.find((r) => r.name === 'abandoned').attributes.agent_running, false);
  assert.equal(server.find((r) => r.record === 'span' && r.name === 'bring_up').status, 'ERROR');
  assert.equal(server.some((r) => r.name === 'agent'), false);
  assert.ok(server.some((r) => r.record === 'span' && r.name === 'suspend'), 'the clean-up is not on record');
  assert.equal(report.verdict, 'complete', `gaps: ${report.gaps.join(' | ')}`);
  const shown = renderRun(report).join('\n');
  const readings = server.filter((r) => r.name === 'bring_up.reading').length;
  assert.equal(shown.split('phone is "waiting_on_phone"').length - 1, 1, 'the same state was printed again and again');
  assert.ok(shown.includes(`${readings - 1} readings of the phone that repeated the state above them`), shown);
  assert.equal(renderRun(report, { all: true }).join('\n').split('phone is "waiting_on_phone"').length - 1, readings, '--all must show every reading');
  assert.ok(shown.includes('RECORD: COMPLETE — nothing missing; no files were stored (the agent did not run)'));
  assert.ok(renderList([{ run_id: 'run_x', created_at: '2026-12-22T02:07:30.619Z', status: 'failed', success: false, step: 0, max_steps: 12, duration_ms: 98000, model: 'hybrid-decisions', task: 't' }])[1].includes('1 min 38 s   hybrid-decisions'), 'a long duration ran into the next column');
  t.cleanup();
});

await ok('the agent is killed outright: the record shows the step it died in and that it never finished', async () => {
  const t = await wholeTask({ ...CLOCK, script: ({ agent }) => [toolUse('openApp', { appName: 'Clock' }), () => { agent().kill('SIGKILL'); return toolUse('tap', { x: 50, y: 50 }); }] });
  const report = readRun(t.dir, { now: Date.now() + 10 * 60 * 1000 });
  assert.notEqual(t.view.status, 'completed');
  assert.equal(report.verdict, 'incomplete');
  assert.equal(exitCodeOf(report), 1);
  assert.ok(report.gaps.some((g) => /Agent step "chat claude-test-model" started .* never ended \(step 2\)/.test(g)), report.gaps.join('\n'));
  assert.ok(report.gaps.some((g) => /never finished its record/.test(g)));
  assert.ok(report.problems.some((p) => /agent process ended badly: killed by SIGKILL/.test(p)), report.problems.join('\n'));
  assert.ok(renderRun(report).join('\n').includes('NEVER ENDED'));
  t.cleanup();
});

// ─── 3. faults planted on purpose ────────────────────────────────────────────
console.log('a good record, damaged on purpose — the reader must name each fault:');

const LATER = Date.now() + 10 * 60 * 1000;
/** A copy of the good record with one thing done to it. */
function damaged(change) {
  const dir = join(temp(), good.runId);
  cpSync(good.dir, dir, { recursive: true });
  change(dir);
  return dir;
}
const rewrite = (file, fn) => writeFileSync(file, fn(readFileSync(file, 'utf8')));
const dropLines = (file, test) => rewrite(file, (text) => text.split('\n').filter((l) => !l || !test(JSON.parse(l))).join('\n'));
const blobsOf = (dir) => readdirSync(join(dir, 'agent', 'blobs', 'sha256')).map((f) => join(dir, 'agent', 'blobs', 'sha256', f));

async function planted(name, change, expect, opts = {}) {
  await ok(name, () => {
    const dir = damaged(change);
    const report = readRun(dir, { now: LATER, ...opts });
    assert.equal(report.verdict, expect.verdict, `verdict ${report.verdict}; gaps: ${[...report.damage, ...report.gaps].join(' | ') || 'none'}`);
    assert.equal(exitCodeOf(report), expect.exit);
    const said = [...report.damage, ...report.gaps].join('\n');
    assert.match(said, expect.says, `not named. The reader said:\n${said}`);
    assert.ok(renderRun(report).join('\n').includes(`RECORD: ${expect.verdict.toUpperCase()}`));
  });
}

await planted('a tool call that started and never ended',
  (dir) => dropLines(join(dir, 'agent', 'trace.jsonl'), (r) => r.record === 'span' && r.name === 'execute_tool tap'),
  { verdict: 'incomplete', exit: 1, says: /Agent step "execute_tool tap" started at .* never ended \(step 1\)/ });

await planted('a server step that started and never ended',
  (dir) => dropLines(join(dir, 'server.jsonl'), (r) => r.record === 'span' && r.name === 'suspend'),
  { verdict: 'incomplete', exit: 1, says: /Server step "suspend" started at .* never ended/ });

await planted('a model request removed from the trace, start and end',
  (dir) => dropLines(join(dir, 'agent', 'trace.jsonl'), (r) => r.name === 'chat claude-test-model' && r.eval?.step === 2),
  { verdict: 'incomplete', exit: 1, says: /The agent counted 2 model request\(s\); its trace holds 1/ });

await planted('a request to the phone removed from the trace',
  (dir) => { let done = false; dropLines(join(dir, 'agent', 'trace.jsonl'), (r) => !done && r.name === 'POST /touch' && (done = true)); },
  { verdict: 'incomplete', exit: 1, says: /The agent counted \d+ request\(s\) to the phone; its trace holds \d+/ });

await planted('a stored screen deleted',
  (dir) => rmSync(blobsOf(dir).find((f) => f.endsWith('.jpg') || f.endsWith('.png'))),
  { verdict: 'incomplete', exit: 1, says: /A stored file is missing: agent\/blobs\/sha256\// });

await planted('a stored file altered by one byte',
  (dir) => { const f = blobsOf(dir)[0]; const b = readFileSync(f); b[b.length - 1] ^= 1; writeFileSync(f, b); },
  { verdict: 'damaged', exit: 3, says: /A stored file was altered/ });

await ok('…and with hash checking off, the altered file is not caught, so the verdict is not "complete"', () => {
  const dir = damaged((d) => { const f = blobsOf(d)[0]; const b = readFileSync(f); b[b.length - 1] ^= 1; writeFileSync(f, b); });
  const report = readRun(dir, { now: LATER, verify: false });
  assert.equal(report.verdict, 'unverified');
  assert.equal(exitCodeOf(report), 1);
  assert.ok(report.notChecked.some((n) => /hashes/.test(n)));
  assert.equal(phonectl(['trace', good.runId, '--no-verify'], { runsDir: join(dir, '..'), now: () => LATER }).exitCode, 1);
});

await planted('the server\'s last line cut off half-way (a crash mid-write)',
  (dir) => rewrite(join(dir, 'server.jsonl'), (text) => text.slice(0, text.trimEnd().lastIndexOf('\n') + 40)),
  { verdict: 'damaged', exit: 3, says: /server\.jsonl line \d+ cannot be read/ });

await planted('the server stopped before the clean-up (never closed)',
  (dir) => {
    rewrite(join(dir, 'run.json'), (text) => JSON.stringify({ ...JSON.parse(text), closed_at: null }));
    dropLines(join(dir, 'server.jsonl'), (r) => r.record === 'span' && ['phone_task', 'suspend', 'cancel_bring_up', 'return_to_app'].includes(r.name));
  },
  { verdict: 'incomplete', exit: 1, says: /The server never closed this task/ });

await ok('…but the same record read while the task is still going is "running", not a fault', () => {
  const dir = damaged((d) => {
    rewrite(join(d, 'run.json'), (text) => JSON.stringify({ ...JSON.parse(text), closed_at: null, status: 'running', ended_at: null, outcome: null }));
    dropLines(join(d, 'server.jsonl'), (r) => r.record === 'span' && r.name === 'phone_task');
  });
  const last = Math.max(...linesOf(join(dir, 'server.jsonl')).map((r) => Date.parse(r.end_time || r.time || r.start_time)));
  const report = readRun(dir, { now: last + 5000 });
  assert.equal(report.verdict, 'running');
  assert.deepEqual(report.gaps, []);
  assert.equal(exitCodeOf(report), 1);
});

await planted('the agent\'s whole record gone',
  (dir) => rmSync(join(dir, 'agent'), { recursive: true }),
  { verdict: 'incomplete', exit: 1, says: /The agent was started but left no record of its own/ });

await planted('the agent\'s record never finished (its manifest still says running)',
  (dir) => rewrite(join(dir, 'agent', 'manifest.json'), (text) => JSON.stringify({ ...JSON.parse(text), state: 'running', ended: null, outcome: null })),
  { verdict: 'incomplete', exit: 1, says: /The agent never finished its record/ });

await planted('the agent\'s records belong to another trace',
  (dir) => rewrite(join(dir, 'agent', 'trace.jsonl'), (text) => text.replaceAll(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).trace_id, 'f'.repeat(32))),
  { verdict: 'incomplete', exit: 1, says: /carry a different trace id/ });

await planted('the agent\'s log gone',
  (dir) => rmSync(join(dir, 'agent.log')),
  { verdict: 'incomplete', exit: 1, says: /agent\.log is missing/ });

await planted('the head gone',
  (dir) => rmSync(join(dir, 'run.json')),
  { verdict: 'incomplete', exit: 1, says: /run\.json is missing/ });

await planted('the head unreadable',
  (dir) => writeFileSync(join(dir, 'run.json'), '{"run_id": "run_'),
  { verdict: 'damaged', exit: 3, says: /run\.json is unreadable/ });

await planted('the server\'s steps gone',
  (dir) => rmSync(join(dir, 'server.jsonl')),
  { verdict: 'incomplete', exit: 1, says: /server\.jsonl is missing/ });

good.cleanup();
console.log(`\n${process.exitCode ? '❌ FAILED' : '✅ ALL PASS'}: ${passed} passed`);
