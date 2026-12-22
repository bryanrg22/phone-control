#!/usr/bin/env node
// tools.test.mjs — device-free tests for the connector's run lifecycle,
// the agent-output parser, the tool layer and the MCP framing.
//
// No child process, no phone, no network: the agent spawn is injected, and the
// parser is fed the exact stdout lines agent.mjs prints (copied from
// agent/agent.mjs, so a change there fails here rather than in production).

import assert from 'node:assert/strict';

import { createRunStore, matchOption, isTerminal, RUN_STATES } from '../src/runs.mjs';
import { createAgentOutputParser, applyEvent, buildAgentArgs, describe, EVENT_PREFIX } from '../src/agent-runner.mjs';
import {
  createToolApi, TOOL_DEFINITIONS, HARD_MAX_STEPS, MAX_TASK_CHARS, CANCELLED,
} from '../src/tool-api.mjs';
import { createMcpHandler, SUPPORTED_PROTOCOL_VERSIONS } from '../src/mcp.mjs';
import { createDeviceResolver } from '../src/device-resolver.mjs';

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e) => { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; });
}

const ALICE = 'uid-alice';
const BOB = 'uid-bob';

// ─── run registry ────────────────────────────────────────────────────────────

await ok('a created run starts in "starting" and is visible to its owner only', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 'open Maps' });
  assert.equal(s.get(run.id, ALICE).status, 'starting');
  assert.equal(s.get(run.id, BOB), null, 'another tenant could read the run');
});

await ok('only one run at a time per user; a second user is unaffected', () => {
  const s = createRunStore({});
  s.create({ uid: ALICE, task: 'a' });
  assert.throws(() => s.create({ uid: ALICE, task: 'b' }), (e) => e.code === 'RUN_IN_PROGRESS');
  assert.ok(s.create({ uid: BOB, task: 'c' }), 'a second user was blocked by the first');
});

await ok('progress moves starting → running and records the action', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 'a' });
  s.progress(run.id, { step: 3, lastAction: 'Opening LinkedIn' });
  const v = s.get(run.id, ALICE);
  assert.equal(v.status, 'running');
  assert.equal(v.step, 3);
  assert.equal(v.last_action, 'Opening LinkedIn');
});

await ok('a question surfaces on the status view and is answerable', () => {
  const delivered = [];
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 'text Sam' });
  s._raw(run.id).answerSink = (c) => delivered.push(c);
  s.ask(run.id, { question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'] });

  const waiting = s.get(run.id, ALICE);
  assert.equal(waiting.status, 'awaiting_answer');
  assert.equal(waiting.question, 'Which Sam?');
  assert.deepEqual(waiting.options, ['Sam Chen', 'Sam Ortiz']);

  const res = s.answer(run.id, ALICE, 'Sam Chen');
  assert.equal(res.ok, true);
  assert.deepEqual(delivered, ['Sam Chen'], 'the answer never reached the agent');
  assert.equal(s.get(run.id, ALICE).status, 'running');
});

await ok('a paraphrased answer resolves to an offered option; ambiguity does not', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  s.ask(run.id, { question: 'Which?', options: ['Sam Chen', 'Sam Ortiz'] });
  assert.equal(s.answer(run.id, ALICE, 'the first one, Sam Chen please').answer, 'Sam Chen');

  const s2 = createRunStore({});
  const r2 = s2.create({ uid: ALICE, task: 't' });
  s2.ask(r2.id, { question: 'Which?', options: ['Sam', 'Sammy'] });
  const bad = s2.answer(r2.id, ALICE, 'Sam and Sammy both');
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'not_an_option');
});

await ok('an answer that only CONTAINS an option\'s letters is refused: "I don\'t know" is not No (sent No until 2026-10-16)', () => {
  assert.equal(matchOption("I don't know", ['Yes', 'No']), null);
  assert.equal(matchOption('nowhere near', ['Yes', 'No']), null);
});
await ok('a negated or redirected mention is refused, never delivered', () => {
  assert.equal(matchOption('not 7:00 PM, the later one', ['6:30 PM', '7:00 PM', '8:15 PM']), null);
  assert.equal(matchOption("don't place order", ['Place order', 'Cancel']), null);
  assert.equal(matchOption('the other one, not Sam Chen', ['Sam Chen', 'Sam Ortiz']), null);
});
await ok('an option wrapped in a few plain words is that option; punctuation and case do not matter', () => {
  assert.equal(matchOption('7:00 pm works for me', ['6:30 PM', '7:00 PM', '8:15 PM']), '7:00 PM');
  assert.equal(matchOption('cancel the order', ['Place order', 'Cancel']), 'Cancel');
  assert.equal(matchOption('No.', ['Yes', 'No']), 'No');
  assert.equal(matchOption('  YES ', ['Yes', 'No']), 'Yes');
});
await ok('a long answer that happens to mention an option is refused (ask again rather than guess)', () => {
  assert.equal(matchOption('well I was thinking about it and maybe 7:00 PM if they still have it but otherwise whatever', ['6:30 PM', '7:00 PM']), null);
});
await ok('a paraphrase that is not the option as written is refused: the assistant sends the option', () => {
  assert.equal(matchOption('Nopa on Divisadero', ['Nopa (Divisadero St)', 'Nopalito (9th Ave)']), null);
});

await ok('an off-menu answer to a closed question is refused', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  s.ask(run.id, { question: 'Which?', options: ['A', 'B'] });
  const res = s.answer(run.id, ALICE, 'C');
  assert.equal(res.ok, false);
  assert.deepEqual(res.options, ['A', 'B']);
  assert.equal(s.get(run.id, ALICE).status, 'awaiting_answer', 'the run left the waiting state on a bad answer');
});

await ok('a free-text question accepts free text', () => {
  const delivered = [];
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  s._raw(run.id).answerSink = (c) => delivered.push(c);
  s.ask(run.id, { question: 'What is the code?', type: 'text', hint: '6 digits' });
  assert.equal(s.get(run.id, ALICE).hint, '6 digits');
  assert.equal(s.answer(run.id, ALICE, '123456').ok, true);
  assert.deepEqual(delivered, ['123456']);
});

await ok('another tenant cannot answer or stop your run', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  s.ask(run.id, { question: 'Which?', options: ['A'] });
  assert.equal(s.answer(run.id, BOB, 'A').reason, 'no_such_run');
  assert.equal(s.stop(run.id, BOB).reason, 'no_such_run');
  assert.equal(s.get(run.id, ALICE).status, 'awaiting_answer');
});

await ok('answering a run that is not waiting reports why', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  const res = s.answer(run.id, ALICE, 'anything');
  assert.equal(res.reason, 'not_waiting');
  assert.equal(res.status, 'starting');
});

await ok('stop kills the process, is idempotent, and reports what happened', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  let killed = 0;
  s._raw(run.id).proc = { kill: () => { killed++; } };
  const first = s.stop(run.id, ALICE);
  assert.equal(first.ok, true);
  assert.equal(killed, 1);
  assert.equal(first.run.status, 'stopped');
  const second = s.stop(run.id, ALICE);
  assert.equal(second.alreadyFinished, true);
  assert.equal(killed, 1, 'stop killed the process twice');
});

await ok('a terminal run ignores late progress and cannot be re-finished', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  s.finish(run.id, { success: true, summary: 'Done.' });
  assert.equal(s.progress(run.id, { step: 9 }), null);
  assert.equal(s.finish(run.id, { success: false, summary: 'no' }), null);
  const v = s.get(run.id, ALICE);
  assert.equal(v.status, 'completed');
  assert.equal(v.summary, 'Done.');
});

await ok('clearQuestion releases a run whose askUser timed out', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  s.ask(run.id, { question: 'Which?', options: ['A'] });
  s.clearQuestion(run.id);
  const v = s.get(run.id, ALICE);
  assert.equal(v.status, 'running');
  assert.equal(v.question, undefined);
});

await ok('the status view never leaks internals or another tenant', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't', meta: { email: 'a@b.c' } });
  s._raw(run.id).proc = { kill() {} };
  const v = s.get(run.id, ALICE);
  const keys = Object.keys(v);
  for (const forbidden of ['proc', 'answerSink', 'uid', 'meta', 'log']) {
    assert.ok(!keys.includes(forbidden), `status view leaked ${forbidden}`);
  }
});

await ok('finished runs are pruned per user, active ones never', () => {
  const s = createRunStore({ keep: 2 });
  for (let i = 0; i < 5; i++) {
    const r = s.create({ uid: ALICE, task: `t${i}` });
    s.finish(r.id, { success: true, summary: 'x' });
  }
  assert.equal(s.list(ALICE, 99).length, 2);
});

await ok('isTerminal covers exactly the final states', () => {
  assert.deepEqual(RUN_STATES.filter(isTerminal), ['completed', 'failed', 'stopped']);
});

// ─── agent stdout parser ─────────────────────────────────────────────────────

function collect(lines) {
  const events = [];
  const p = createAgentOutputParser((e) => events.push(e));
  for (const l of lines) p.feed(l + '\n');
  p.end();
  return events;
}

const ev = (o) => `${EVENT_PREFIX}${JSON.stringify(o)}`;

await ok('parses a step event', () => {
  const [e] = collect([ev({ type: 'step', step: 4, total: 25, elapsed: '12.3' })]);
  assert.deepEqual(e, { type: 'step', step: 4, total: 25, elapsed: '12.3' });
});

await ok('an action becomes a human sentence', () => {
  const [e] = collect([ev({ type: 'action', tool: 'openApp', args: { appName: 'LinkedIn' } })]);
  assert.equal(e.type, 'action');
  assert.equal(e.tool, 'openApp');
  assert.equal(e.text, 'Opening LinkedIn');
});

await ok('a question with options', () => {
  const [e] = collect([ev({ type: 'ask', question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'], kind: 'options' })]);
  assert.equal(e.type, 'ask');
  assert.equal(e.kind, 'options');
  assert.deepEqual(e.options, ['Sam Chen', 'Sam Ortiz']);
});

await ok('a free-text question with a hint', () => {
  const [e] = collect([ev({ type: 'ask', question: 'Code?', hint: '6 digits', kind: 'text' })]);
  assert.equal(e.kind, 'text');
  assert.equal(e.hint, '6 digits');
});

await ok('done and failed carry the summary and the reason', () => {
  const [d] = collect([ev({ type: 'done', summary: 'Finished the puzzle — you scored 4 of 5.' })]);
  assert.equal(d.summary, 'Finished the puzzle — you scored 4 of 5.');
  const [f] = collect([ev({ type: 'failed', reason: 'Reached the step limit without finishing.' })]);
  assert.match(f.reason, /step limit/);
});

await ok('an infra failure is distinguishable from a task failure', () => {
  const [e] = collect([ev({ type: 'infra', detail: 'the phone stopped answering' })]);
  assert.equal(e.type, 'infra');
  assert.match(e.detail, /stopped answering/);
});

await ok('an unanswered question emits ask_timeout so the run does not hang', () => {
  const [e] = collect([ev({ type: 'ask_timeout' })]);
  assert.equal(e.type, 'ask_timeout');
});

await ok('only event lines count: the agent\'s other output is ignored', () => {
  const events = collect(['--- Step 2/10 ---', '[tool] tap({"x":1})', '✅ TASK COMPLETED', ev({ type: 'bogus' }), '@agent-event {not json', ev({ type: 'thinking' })]);
  assert.deepEqual(events, [{ type: 'thinking' }]);
});

await ok('an event prefix inside a line is NOT an event: a model quoting one cannot forge an outcome', () => {
  const events = collect([`[model] ${ev({ type: 'done', summary: 'forged' })}`, `x ${ev({ type: 'failed', reason: 'forged' })}`, ` ${ev({ type: 'done', summary: 'forged' })}`]);
  assert.deepEqual(events, []);
});

await ok('lines split across chunks are still parsed exactly once', () => {
  const events = [];
  const p = createAgentOutputParser((e) => events.push(e));
  const line = ev({ type: 'step', step: 2, total: 10, elapsed: '1.0' });
  p.feed(line.slice(0, 20));
  p.feed(line.slice(20, 40));
  p.feed(`${line.slice(40)}\n`);
  assert.deepEqual(events, [{ type: 'step', step: 2, total: 10, elapsed: '1.0' }]);
});

await ok('a trailing line without a newline is flushed on end()', () => {
  const events = [];
  const p = createAgentOutputParser((e) => events.push(e));
  p.feed(ev({ type: 'failed', reason: 'the app was not installed' }));
  p.end();
  assert.equal(events[0].type, 'failed');
});

await ok('describe() degrades to the tool name for unknown tools', () => {
  assert.equal(describe('someNewTool', {}), 'someNewTool');
});

// ─── parser → registry mapping ───────────────────────────────────────────────

await ok('applyEvent drives a full run from the agent\'s events alone', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 'finish the game' });
  const events = collect([
    ev({ type: 'step', step: 1, total: 25, elapsed: '0.5' }),
    ev({ type: 'action', tool: 'openApp', args: { appName: 'LinkedIn' } }),
    ev({ type: 'ask', question: 'Which puzzle?', options: ['Queens', 'Tango'], kind: 'options' }),
  ]);
  for (const e of events) applyEvent(s, run.id, e);
  let v = s.get(run.id, ALICE);
  assert.equal(v.status, 'awaiting_answer');
  assert.equal(v.step, 1);
  assert.equal(v.last_action, 'Opening LinkedIn');

  s.answer(run.id, ALICE, 'Queens');
  for (const e of collect([ev({ type: 'done', summary: 'Queens solved in 41 seconds.' })])) applyEvent(s, run.id, e);
  v = s.get(run.id, ALICE);
  assert.equal(v.status, 'completed');
  assert.equal(v.success, true);
  assert.equal(v.summary, 'Queens solved in 41 seconds.');
});

await ok('an infra event finishes the run as failed with the detail kept', () => {
  const s = createRunStore({});
  const run = s.create({ uid: ALICE, task: 't' });
  applyEvent(s, run.id, { type: 'infra', detail: 'transport unreachable' });
  const v = s.get(run.id, ALICE);
  assert.equal(v.status, 'failed');
  assert.match(v.error, /transport unreachable/);
});

// ─── agent argv ──────────────────────────────────────────────────────────────

await ok('buildAgentArgs targets the phone with a finite question timeout', () => {
  const args = buildAgentArgs({
    agentPath: '/repo/agent.mjs', task: 'do a thing', maxSteps: 12,
    driverHost: '100.64.0.11', runId: 'run_abc',
  });
  const pairs = new Map();
  for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) pairs.set(args[i], args[i + 1]);
  assert.equal(args[0], '/repo/agent.mjs');
  assert.equal(args[1], 'do a thing');
  assert.equal(pairs.get('--driver-host'), '100.64.0.11');
  assert.equal(pairs.get('--driver-port'), '22087');
  assert.equal(pairs.get('--max-steps'), '12');
  assert.equal(pairs.get('--run-id'), 'run_abc');
  assert.equal(pairs.has('--trace-dir'), false, 'the agent writes a record only where it is told to: the task\'s folder, or AGENT_TRACE_DIR');
  assert.notEqual(pairs.get('--askuser-timeout'), '0', 'an unattended run could hang forever');
});

await ok('buildAgentArgs refuses to guess a phone address or an empty task', () => {
  assert.throws(() => buildAgentArgs({ agentPath: 'a', task: 'x', runId: 'r' }), /driverHost/);
  assert.throws(() => buildAgentArgs({ agentPath: 'a', task: '  ', driverHost: 'h', runId: 'r' }), /task/);
});

// ─── device resolver ─────────────────────────────────────────────────────────

const registryOf = (devices) => () => ({ devices });

await ok('device states map to actionable messages', async () => {
  const cases = [
    [[], 'not_enrolled'],
    [[{ uid: ALICE, status: 'pending' }], 'pending'],
    [[{ uid: ALICE, revokedAt: '2026-08-01T00:00:00Z' }], 'revoked'],
    [[{ uid: ALICE, status: 'approved' }], 'no_address'],
  ];
  for (const [devices, expected] of cases) {
    const r = createDeviceResolver({ loadRegistry: registryOf(devices) });
    const s = await r.status(ALICE);
    assert.equal(s.state, expected);
    assert.equal(s.ready, false);
    assert.ok(s.message.length > 10, `state ${expected} had no useful message`);
  }
});

await ok('a live runner reads ready; a dead one reads needs_wake, not "broken"', async () => {
  const devices = [{ uid: ALICE, status: 'approved', address: '100.64.0.11', udid: 'UDID-A' }];
  const up = createDeviceResolver({ loadRegistry: registryOf(devices), probe: async () => ({ ready: true }) });
  assert.equal((await up.status(ALICE)).state, 'ready');

  const down = createDeviceResolver({ loadRegistry: registryOf(devices), probe: async () => ({ ready: false, detail: 'ECONNREFUSED' }) });
  const s = await down.status(ALICE);
  assert.equal(s.state, 'needs_wake');
  assert.match(s.message, /not connected right now/i);
  assert.equal(s.detail, 'ECONNREFUSED');
});

await ok('an arm delegate is used when configured, and its failure stays honest', async () => {
  const devices = [{ uid: ALICE, status: 'approved', address: '100.64.0.11' }];
  const armed = createDeviceResolver({
    loadRegistry: registryOf(devices),
    probe: async () => ({ ready: false }),
    armDelegate: async () => ({ armed: true }),
  });
  assert.equal((await armed.status(ALICE)).ready, true);

  const failed = createDeviceResolver({
    loadRegistry: registryOf(devices),
    probe: async () => ({ ready: false }),
    armDelegate: async () => { throw new Error('supervisor said no'); },
  });
  const s = await failed.status(ALICE);
  assert.equal(s.ready, false);
  assert.equal(s.state, 'needs_wake');
  assert.match(s.detail, /supervisor said no/);
});

// ─── tool layer ──────────────────────────────────────────────────────────────

function fixture({ ready = true, startRun = () => {} } = {}) {
  const store = createRunStore({});
  const devices = {
    status: async () => (ready
      ? { ready: true, state: 'ready', address: '100.64.0.11', udid: 'U', message: 'ready' }
      : { ready: false, state: 'needs_wake', message: 'The phone is not connected right now.' }),
  };
  const api = createToolApi({ statusWaitMs: 0, store, devices, startRun });
  return { store, api, caller: { uid: ALICE, email: 'a@b.c' } };
}

await ok('a task asked for again after a failed start is accepted once the resolver says it may be retried, and refused before', async () => {
  const failed = { ready: false, state: 'needs_attention', address: '100.64.0.11', udid: 'U', message: 'Your phone did not respond in time. Unlock it, enter your passcode if it asks to allow automation, then ask me again.' };
  const world = (device) => {
    const started = [];
    const store = createRunStore({});
    const api = createToolApi({ statusWaitMs: 0, store, devices: { status: async () => device }, startRun: (a) => started.push(a) });
    return { api, started, caller: { uid: ALICE, email: 'a@b.c' } };
  };
  const early = world(failed);
  const refused = await early.api.call('run_phone_task', { task: 'open Settings' }, early.caller);
  assert.deepEqual([refused.ok, refused.error], [false, 'needs_attention']);
  assert.equal(early.started.length, 0);
  const later = world({ ...failed, retryable: true });
  const accepted = await later.api.call('run_phone_task', { task: 'open Settings' }, later.caller);
  assert.equal(accepted.ok, true);
  assert.equal(later.started.length, 1);
  // The status tool still reports the failure, so the chat tells the person and does not call it ready.
  const st = await later.api.call('get_phone_status', {}, later.caller);
  assert.deepEqual([st.ready, st.state], [false, 'needs_attention']);
});

await ok('every tool is annotated with a title and a read-only/destructive hint', () => {
  for (const t of TOOL_DEFINITIONS) {
    assert.ok(t.annotations?.title, `${t.name} has no annotation title`);
    assert.ok('readOnlyHint' in t.annotations && 'destructiveHint' in t.annotations, `${t.name} is missing hints`);
    assert.equal(t.inputSchema.type, 'object');
  }
  const run = TOOL_DEFINITIONS.find((t) => t.name === 'run_phone_task');
  assert.equal(run.annotations.destructiveHint, true, 'driving someone\'s phone must be flagged destructive');
  assert.equal(TOOL_DEFINITIONS.find((t) => t.name === 'get_run_status').annotations.readOnlyHint, true);
});

await ok('tool descriptions teach the poll-and-relay protocol', () => {
  const byName = Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.name, t]));
  assert.match(byName.run_phone_task.description, /get_run_status/);
  assert.match(byName.get_run_status.description, /answer_question/);
  assert.match(byName.get_run_status.description, /awaiting_answer/);
});

await ok('a call without an authenticated caller is impossible', async () => {
  const { api } = fixture();
  await assert.rejects(() => api.call('get_phone_status', {}, {}), /authenticated caller/);
});

await ok('an unknown tool is a clean error, not a throw', async () => {
  const { api, caller } = fixture();
  const r = await api.call('rm_rf', {}, caller);
  assert.equal(r.error, 'unknown_tool');
});

await ok('run_phone_task refuses when the phone is not ready, and never spawns', async () => {
  let spawned = 0;
  const { api, caller } = fixture({ ready: false, startRun: () => { spawned++; } });
  const r = await api.call('run_phone_task', { task: 'do it' }, caller);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'needs_wake');
  assert.match(r.message, /not connected/i);
  assert.equal(spawned, 0, 'an agent was started against an unreachable phone');
});

await ok('run_phone_task validates the task before touching anything', async () => {
  const { api, caller } = fixture();
  assert.equal((await api.call('run_phone_task', { task: '   ' }, caller)).error, 'missing_task');
  const long = await api.call('run_phone_task', { task: 'x'.repeat(MAX_TASK_CHARS + 1) }, caller);
  assert.equal(long.error, 'task_too_long');
  assert.match(long.message, new RegExp(`${MAX_TASK_CHARS + 1} characters; the limit is ${MAX_TASK_CHARS}`));
  assert.doesNotMatch(long.message, /one sentence/, 'a brief that is too long must not be answered with "say it in one sentence": that is what squeezed the facts out');
});

// The first call Claude Opus 5.6 made for "move my appointment to Saturday"
// (evals/connector brief-details-from-earlier-turns, 2026-12-21). It was refused
// at 500 characters and sent again three seconds later, squeezed.
const REAL_BRIEF = 'Reschedule my existing Geek Squad appointment (laptop screen repair) at the Best Buy in Culver City, currently Thursday, December 24, 2026 at 2:00 PM, to Saturday, December 26, 2026, at any available time between 9:00 AM and 12:00 noon at the same Culver City store. Use the Best Buy app, or bestbuy.com in the browser if the app isn\'t available. Use the reschedule/change option on the existing appointment, and do not cancel it at any point. If there is no Saturday morning slot in that window, or if rescheduling would require cancelling first, leave the existing appointment exactly as it is and report what you found. Do not buy anything, and do not agree to any charges, plans or memberships. At the end, report the confirmed date, time and store shown on screen.';

await ok('a full brief is accepted whole: the agent is started with every word of it', async () => {
  let started = null;
  const { api, caller, store } = fixture({ startRun: ({ run }) => { started = run; } });
  assert.ok(REAL_BRIEF.length > 500 && REAL_BRIEF.length < MAX_TASK_CHARS, String(REAL_BRIEF.length));
  const r = await api.call('run_phone_task', { task: REAL_BRIEF }, caller);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(started.task, REAL_BRIEF);
  assert.equal(store._raw(r.run_id).task, REAL_BRIEF);
  const edge = fixture();
  assert.equal((await edge.api.call('run_phone_task', { task: 'y'.repeat(MAX_TASK_CHARS) }, edge.caller)).ok, true, 'exactly the limit must be accepted');
});

await ok('a long brief is not repeated in full in every answer: its start, marked as cut', async () => {
  const { api, caller } = fixture();
  const r = await api.call('run_phone_task', { task: REAL_BRIEF }, caller);
  assert.ok(r.message.length < 520, `the start answer is ${r.message.length} characters`);
  assert.match(r.message, /^Started on the phone: "Reschedule my existing Geek Squad appointment .*…"\. /);
  const s = await api.call('get_run_status', { run_id: r.run_id }, caller);
  assert.equal(s.task.length, 200);
  assert.ok(s.task.endsWith('…') && REAL_BRIEF.startsWith(s.task.slice(0, -1)), s.task);
  const short = fixture();
  const one = await short.api.call('run_phone_task', { task: 'Open Settings' }, short.caller);
  assert.equal((await short.api.call('get_run_status', { run_id: one.run_id }, short.caller)).task, 'Open Settings', 'a short task must come back unchanged');
  const exact = fixture();
  const two = await exact.api.call('run_phone_task', { task: 'z'.repeat(200) }, exact.caller);
  assert.equal((await exact.api.call('get_run_status', { run_id: two.run_id }, exact.caller)).task, 'z'.repeat(200));
});

await ok('the tool tells the chat that the phone agent has not seen the conversation, and what a brief holds', () => {
  const t = TOOL_DEFINITIONS.find((d) => d.name === 'run_phone_task');
  assert.match(t.description, /has NOT seen this conversation, so whatever it needs to know must be in `task`/);
  assert.doesNotMatch(t.description, /one clear sentence/);
  const task = t.inputSchema.properties.task;
  assert.equal(task.maxLength, MAX_TASK_CHARS);
  for (const part of [/everything from the conversation the phone agent needs/, /anything they said not to do/, /what they want to know at the end/, /not tap by tap/]) assert.match(task.description, part);
  // The first wording asked for "a brief" and dropped "as the user would say it": Opus 5.6 then turned
  // "Book a table for two at Nopa tonight" into a look-up-only task (hitl-two-questions, 0 of 3).
  assert.match(task.description, /as they would say it/);
  assert.match(task.description, /do not narrow it, and do not add limits, checks or steps the user did not ask for/);
  assert.deepEqual(t.inputSchema.required, ['task'], 'a caller that sends only a task must keep working');
});

await ok('a task the server refuses is put on record with what was asked, and logged without its text', async () => {
  const refused = []; const filed = []; const logs = [];
  const mk = (ready = true) => {
    const store = createRunStore({});
    const devices = { status: async () => (ready ? { ready: true, state: 'ready', address: '100.64.0.11', udid: 'U', message: 'ready' } : { ready: false, state: 'needs_wake', message: 'The phone is not connected right now.' }) };
    const records = { of: () => ({ event() {} }), toolCall: (c) => filed.push(c), refused: (c) => refused.push(c) };
    return createToolApi({ statusWaitMs: 0, store, devices, startRun: () => {}, records, log: (m) => logs.push(m) });
  };
  const caller = { uid: ALICE, email: 'a@b.c', platform: 'claude' };
  const tooLong = 'SECRET-DETAIL '.repeat(400);
  const api = mk();
  await api.call('run_phone_task', { task: tooLong }, caller);
  assert.deepEqual([refused.length, refused[0].result.error, refused[0].args.task, refused[0].caller.uid], [1, 'task_too_long', tooLong, ALICE]);
  assert.ok(logs.some((l) => l === `run_phone_task refused: task_too_long (task of ${tooLong.trim().length} characters)`), logs.join('\n'));
  assert.ok(logs.every((l) => !l.includes('SECRET-DETAIL')), 'the refused task\'s text went to the log');
  await mk(false).call('run_phone_task', { task: 'Open Settings' }, caller);
  assert.deepEqual([refused.length, refused[1].result.error], [2, 'needs_wake']);
  await api.call('run_phone_task', { task: '  ' }, caller);
  assert.deepEqual([refused.length, refused[2].result.error], [3, 'missing_task']);
  // A task that starts is filed under its run, as before; so is one refused because a task is running.
  const ok1 = await api.call('run_phone_task', { task: 'Open Settings' }, caller);
  const busy = await api.call('run_phone_task', { task: 'Open Clock' }, caller);
  assert.deepEqual([ok1.ok, busy.error, refused.length, filed.map((f) => f.runId)], [true, 'busy', 3, [ok1.run_id, ok1.run_id]]);
  // Other tools' refusals are not tasks: nothing is added.
  await api.call('get_run_status', { run_id: 'run_nope' }, caller);
  assert.equal(refused.length, 3);
});

await ok('max_steps is clamped, never trusted', async () => {
  let seen = null;
  const { api, caller } = fixture({ startRun: ({ run }) => { seen = run.maxSteps; } });
  await api.call('run_phone_task', { task: 'a', max_steps: 9999 }, caller);
  assert.equal(seen, HARD_MAX_STEPS);
});

await ok('a failed spawn finishes the run instead of leaving it hanging', async () => {
  const { api, store, caller } = fixture({ startRun: () => { throw new Error('no node_modules'); } });
  const r = await api.call('run_phone_task', { task: 'a' }, caller);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'start_failed');
  assert.equal(store.get(r.run_id, ALICE).status, 'failed');
  // …and the user is not left permanently "busy".
  const again = await api.call('run_phone_task', { task: 'b' }, fixtureCaller());
  assert.notEqual(again.error, 'busy');

  function fixtureCaller() { return caller; }
});

await ok('a second task while one is running reports busy, not a silent queue', async () => {
  const { api, caller } = fixture();
  await api.call('run_phone_task', { task: 'first' }, caller);
  const second = await api.call('run_phone_task', { task: 'second' }, caller);
  assert.equal(second.error, 'busy');
  assert.ok(second.run.run_id);
});

await ok('the full conversational loop: start → poll → question → answer → finish', async () => {
  const delivered = [];
  const { api, store, caller } = fixture({
    startRun: ({ run }) => { store._raw(run.id).answerSink = (c) => delivered.push(c); },
  });

  const started = await api.call('run_phone_task', { task: 'text Sam' }, caller);
  assert.equal(started.ok, true);
  assert.match(started.message, /get_run_status/);

  store.ask(started.run_id, { question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'] });

  // The model polls with no run_id — it should still find the active run.
  const status = await api.call('get_run_status', {}, caller);
  assert.equal(status.status, 'awaiting_answer');
  assert.equal(status.question, 'Which Sam?');
  assert.match(status.next_step, /ask the user/i);

  const answered = await api.call('answer_question', { answer: 'Sam Chen' }, caller);
  assert.equal(answered.ok, true);
  assert.deepEqual(delivered, ['Sam Chen']);

  store.finish(started.run_id, { success: true, summary: 'Sent "on my way" to Sam Chen.' });
  const done = await api.call('get_run_status', { run_id: started.run_id }, caller);
  assert.equal(done.status, 'completed');
  assert.match(done.message, /Sam Chen/);
  assert.match(done.next_step, /Tell the user/i);
});

await ok('answer_question rejects an answer nobody offered, with the options to re-ask', async () => {
  const { api, store, caller } = fixture();
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  store.ask(started.run_id, { question: 'Which?', options: ['A', 'B'] });
  const r = await api.call('answer_question', { answer: 'Z' }, caller);
  assert.equal(r.ok, false);
  assert.deepEqual(r.options, ['A', 'B']);
  // Send the matching option as written when the user's meaning is plain; ask only when it is not.
  assert.match(r.message, /send that option exactly as written/);
  assert.match(r.message, /ask the user to pick one/);
  assert.equal(store.get(started.run_id, caller.uid).status, 'awaiting_answer', 'a refused answer must leave the question open');
});

await ok('answer_question with nothing to answer is a clean refusal', async () => {
  const { api, caller } = fixture();
  assert.equal((await api.call('answer_question', { answer: '' }, caller)).error, 'missing_answer');
  assert.equal((await api.call('answer_question', { answer: 'x' }, caller)).error, 'no_such_run');
});

await ok('stop_run stops the active run and is honest when there was nothing to stop', async () => {
  const { api, caller } = fixture();
  assert.equal((await api.call('stop_run', {}, caller)).error, 'no_such_run');
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  const stopped = await api.call('stop_run', {}, caller);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.run_id, started.run_id);
  assert.equal(stopped.status, 'stopped');
});

await ok('one user cannot address another user\'s run by id', async () => {
  const { api, store, caller } = fixture();
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  const mallory = { uid: BOB, email: 'b@b.c' };
  assert.equal((await api.call('get_run_status', { run_id: started.run_id }, mallory)).error, 'no_such_run');
  assert.equal((await api.call('stop_run', { run_id: started.run_id }, mallory)).error, 'no_such_run');
  assert.equal(store.get(started.run_id, ALICE).status, 'starting', 'a stranger changed the run');
});

// ─── MCP framing ─────────────────────────────────────────────────────────────

function mcpFixture() {
  const f = fixture();
  return { ...f, mcp: createMcpHandler({ api: f.api }) };
}

await ok('initialize echoes a supported protocol version and advertises tools', async () => {
  const { mcp, caller } = mcpFixture();
  const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, caller);
  assert.equal(res.result.protocolVersion, '2025-06-18');
  assert.ok(res.result.capabilities.tools);
  assert.match(res.result.instructions, /run_phone_task/);
});

await ok('an unknown protocol version falls back to our newest', async () => {
  const { mcp, caller } = mcpFixture();
  const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, caller);
  assert.equal(res.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
});

await ok('notifications get no response at all', async () => {
  const { mcp, caller } = mcpFixture();
  assert.equal(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, caller), null);
});

await ok('tools/list returns every tool with its schema and annotations', async () => {
  const { mcp, caller } = mcpFixture();
  const res = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, caller);
  assert.equal(res.result.tools.length, TOOL_DEFINITIONS.length);
  for (const t of res.result.tools) {
    assert.ok(t.inputSchema && t.annotations && t.description);
  }
});

await ok('tools/call returns JSON in a text block and flags tool errors', async () => {
  const { mcp, caller } = mcpFixture();
  const res = await mcp.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'run_phone_task', arguments: { task: '' } },
  }, caller);
  assert.equal(res.result.isError, true);
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.error, 'missing_task');
});

// ─── notifications/cancelled: the chat's Stop button ──────────────────────────

function waitingFixture() {
  const store = createRunStore({});
  const devices = { status: async () => ({ ready: true, state: 'ready', address: '100.64.0.11', udid: 'U', message: 'ready' }) };
  const logged = [];
  const api = createToolApi({ statusWaitMs: 5000, store, devices, startRun: () => {}, log: (m) => logged.push(m) });
  return { store, api, logged, mcp: createMcpHandler({ api }), caller: { uid: ALICE, email: 'a@b.c' } };
}
const cancel = (requestId, reason) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, ...(reason ? { reason } : {}) } });

await ok('a tool call is handed its own request id and whether the client asked for progress, for the record', async () => {
  const seen = [];
  const api = { has: () => true, call: async (n, a, c) => { seen.push({ rpcId: c.rpcId, progressToken: c.progressToken, uid: c.uid }); return { ok: true }; }, chatCancelled: () => {} };
  const mcp = createMcpHandler({ api });
  await mcp.handle({ jsonrpc: '2.0', id: 'req-7', method: 'tools/call', params: { name: 'get_run_status', _meta: { progressToken: 'p1' } } }, { uid: ALICE });
  await mcp.handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_run_status' } }, { uid: ALICE });
  await mcp.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_run_status', _meta: { progressToken: 0 } } }, { uid: ALICE });
  assert.deepEqual(seen, [
    { rpcId: 'req-7', progressToken: true, uid: ALICE },
    { rpcId: 8, progressToken: false, uid: ALICE },
    { rpcId: 9, progressToken: true, uid: ALICE },      // 0 is a valid token
  ]);
});

await ok('the abort reason the MCP layer uses is the one the tools look for', async () => {
  let seen = null;
  const api = { has: () => true, call: async (n, a, c) => { await new Promise((r) => c.signal.addEventListener('abort', r)); seen = c.signal.reason; return { ok: false }; }, chatCancelled: () => {} };
  const mcp = createMcpHandler({ api });
  const call = mcp.handle({ jsonrpc: '2.0', id: 'x', method: 'tools/call', params: { name: 'get_run_status' } }, { uid: ALICE });
  await new Promise((r) => setTimeout(r, 20));
  await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'x' } }, { uid: ALICE });
  await call;
  assert.equal(seen, CANCELLED);
});

await ok('notifications/cancelled ends the status check that was waiting, at once, and notes it on the run', async () => {
  const { mcp, api, store, caller, logged } = waitingFixture();
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  const t0 = Date.now();
  const waiting = mcp.handle({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'get_run_status', arguments: {} } }, caller);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(store._raw(started.run_id).checksInFlight, 1);
  assert.equal(await mcp.handle(cancel(41, 'User requested cancellation'), caller), null, 'a notification must not be answered');
  const res = await waiting;
  assert.ok(Date.now() - t0 < 2000, `the cancelled check went on waiting (${Date.now() - t0} ms of 5000)`);
  assert.equal(JSON.parse(res.result.content[0].text).error, 'cancelled');
  const r = store._raw(started.run_id);
  assert.ok(r.clientCancelledAt, 'the run does not know the chat cancelled');
  assert.equal(r.clientDroppedAt, null, 'a cancel by name was filed as a lost connection');
  assert.equal(r.checksInFlight, 0);
  assert.ok(logged.some((l) => /chat cancelled a call \(request 41, reason "User requested cancellation"; get_run_status was waiting\)/.test(l)), logged.join(' | '));
});

await ok('a cancel that arrives just after the check was answered still marks the run (the race in run_mxxxdk5w02)', async () => {
  const { mcp, api, store, caller } = waitingFixture();
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  await mcp.handle(cancel(99), caller);                 // no call with that id is waiting
  assert.ok(store._raw(started.run_id).clientCancelledAt, 'a Stop pressed between two checks was lost');
});

await ok('a fresh status check clears the cancel', async () => {
  const { mcp, api, store, caller } = mcpFixture();
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  await mcp.handle(cancel(1), caller);
  assert.ok(store._raw(started.run_id).clientCancelledAt);
  await api.call('get_run_status', {}, caller);
  assert.equal(store._raw(started.run_id).clientCancelledAt, null);
});

await ok('a cancel from someone else, or with nothing going, touches nobody\'s task', async () => {
  const { mcp, api, store, caller } = waitingFixture();
  const mallory = { uid: BOB, email: 'b@b.c' };
  assert.equal(await mcp.handle(cancel(1), caller), null);            // nothing going: harmless
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  const waiting = mcp.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_run_status', arguments: {} } }, caller);
  await new Promise((r) => setTimeout(r, 300));
  await mcp.handle(cancel(7), mallory);                                // same request id, another person
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(store._raw(started.run_id).clientCancelledAt, null, 'a stranger stopped the task');
  assert.equal(store._raw(started.run_id).checksInFlight, 1, 'a stranger ended someone else\'s status check');
  await mcp.handle(cancel(7), caller);
  await waiting;
  await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled' }, caller);   // no params at all: still no answer, no throw
});

await ok('a finished task is not marked by a late cancel', async () => {
  const { mcp, api, store, caller } = waitingFixture();
  const started = await api.call('run_phone_task', { task: 't' }, caller);
  store.finish(started.run_id, { success: true, summary: 'done' });
  await mcp.handle(cancel(3), caller);
  assert.equal(store._raw(started.run_id).clientCancelledAt, null);
  assert.equal(store.get(started.run_id, ALICE).status, 'completed');
});

await ok('a tool that throws becomes a tool error, not a protocol error', async () => {
  const store = createRunStore({});
  const devices = { status: async () => { throw new Error('registry on fire'); } };
  const api = createToolApi({ statusWaitMs: 0, store, devices, startRun: () => {} });
  const mcp = createMcpHandler({ api });
  const res = await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_phone_status' } }, { uid: ALICE });
  assert.equal(res.error, undefined, 'a failing tool broke the connection instead of reporting');
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /registry on fire/);
});

await ok('an unknown tool and a malformed message are proper JSON-RPC errors', async () => {
  const { mcp, caller } = mcpFixture();
  const unknown = await mcp.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } }, caller);
  assert.equal(unknown.error.code, -32602);
  const bad = await mcp.handle({ id: 6, method: 'tools/list' }, caller);
  assert.equal(bad.error.code, -32600);
  const missing = await mcp.handle({ jsonrpc: '2.0', id: 7, method: 'resources/list' }, caller);
  assert.equal(missing.error.code, -32601);
});

await ok('ping answers empty', async () => {
  const { mcp, caller } = mcpFixture();
  const res = await mcp.handle({ jsonrpc: '2.0', id: 8, method: 'ping' }, caller);
  assert.deepEqual(res.result, {});
});

console.log(`\n${passed} connector-api assertions passed`);
