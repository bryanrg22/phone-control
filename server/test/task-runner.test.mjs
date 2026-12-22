#!/usr/bin/env node
// test-task-runner.mjs — one phone task from start to a clean phone, with every
// way it can end. Device-free: the phone, the supervisor and the agent process
// are scripted, so each scenario states exactly what the host observed and
// asserts what the user is told and — always — that automation was put down.
//
// The failure cases are the ones produced on the real phone on 2026-10-11/12:
// unreachable, waiting on the passcode, locked, stopped with the volume
// buttons, and the connection dropping.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunStore } from '../src/runs.mjs';
import { createTaskRunner, TASK_LIMITS } from '../src/task-runner.mjs';
import { NO_RECORD } from '../src/run-record.mjs';
import { createToolApi, STATUS_WAIT_MS, TOOL_DEFINITIONS } from '../src/tool-api.mjs';
import { createPrefs } from '../src/prefs.mjs';
import { resolveModel, modelChoices, retiredNote, MODELS, SUPERSEDED, FALLBACK_DEFAULT_MODEL, providerKeyPresent, missingProviderKey, webSearchArgs } from '../src/models.mjs';
import { buildAgentArgs, startAgentProcess, createLineSplitter, agentLogLine } from '../src/agent-runner.mjs';
import { parseAgentArgs } from '../../agent/cli-args.mjs';

let passed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}

const UID = 'u1';
const WHERE = { address: '100.64.0.20', udid: 'UDID-1' };
const LUNA = resolveModel('gpt-6-luna');
const tick = () => new Promise((r) => setImmediate(r));
/** Let a task run for a bounded number of turns. A task that should have ended
 *  by itself and did not must FAIL its test, not hang the suite. */
async function settled(promise, turns = 2000) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < turns && !done; i++) await tick();
  return done;
}

/**
 * A scripted world. `statuses` answers devices.status in order (the last one
 * repeats); `inspects` and `screens` answer the watchdog the same way.
 */
function world({ statuses, inspects = [{ runnerHealthy: true }], screens = [{ locked: false }], suspendThrows = false, limits = {}, returnApp = null, meta = {}, banner = null, phoneApps = undefined } = {}) {
  let si = 0; let ii = 0; let ci = 0; let t = 0;
  // One clock for the run store and the runner, as in production. `listening`
  // stands for the chat checking status back-to-back; turn it off to model a
  // chat that has stopped following the task.
  const state = { listening: true };
  const store = createRunStore({ now: () => t });
  const calls = { status: [], suspend: [], agent: [], kill: [], order: [], launch: [], prepare: [], appLists: 0, appRefreshes: 0, cancelArm: 0 };
  const next = (list, n) => list[Math.min(n, list.length - 1)];
  let run = null;
  const proc = new EventEmitter();
  proc.kill = (sig) => { calls.kill.push(sig); setImmediate(() => proc.emit('close', null)); };
  const runner = createTaskRunner({
    store,
    devices: {
      status: async (uid, opts) => { calls.status.push(opts); return { ...WHERE, ...next(statuses, si++) }; },
      resolve: () => ({ state: 'enrolled', ...WHERE }),
    },
    supervisor: {
      inspect: async () => next(inspects, ii++),
      screenState: async () => next(screens, ci++),
      prepareScreen: async (w, opts) => { calls.order.push('prepareScreen'); calls.prepare.push(opts); return banner; },
      launchApp: async (w, id) => { calls.order.push('launchApp'); calls.launch.push(id); return { launched: true, foreground: id }; },
      cancelArm: async () => { calls.cancelArm += 1; return false; },
      suspend: async (w) => { calls.order.push('suspend'); calls.suspend.push(w); if (suspendThrows) throw new Error('host said no'); return { suspended: true }; },
    },
    startAgent: (ctx) => { calls.order.push('agent'); calls.agent.push(ctx); return { proc }; },
    sleep: async (ms) => { t += ms; if (state.listening && run) store.polled(run.id); await tick(); },
    now: () => t,
    returnApp,
    // phoneApps: a list ({ name: id }), null (the phone could not be read), or undefined (the server has no list keeper).
    ...(phoneApps === undefined ? {} : { phoneApps: {
      get: async (d) => { calls.order.push('listApps'); calls.appLists += 1; assert.equal(d.udid, WHERE.udid); return phoneApps ? { apps: phoneApps, from: 'phone', count: Object.keys(phoneApps).length, ageMs: 0 } : { apps: null, from: null, count: 0, ageMs: null, error: 'no live tunnel to the phone' }; },
      refresh: async () => { calls.order.push('refreshApps'); calls.appRefreshes += 1; return true; },
    } }),
    limits: { startTimeoutMs: 60000, startPollMs: 3000, watchEveryMs: 10000, misses: 2, abandonMs: 60000, dropGraceMs: 15000, clientCheckMs: 3000, ...limits },
  });
  run = store.create({ uid: UID, task: 'open Settings', meta: { model: LUNA.id, ...meta } });
  const view = () => store.get(run.id, UID);
  return { store, runner, run, calls, proc, view, state, clock: () => t, start: () => runner.start({ run, uid: UID, model: LUNA }) };
}
const READY = { ready: true, state: 'ready', message: 'The phone is connected and ready.' };
const WAKING = { ready: false, state: 'waking', message: 'Starting automation on your phone. This can take up to a minute; ask me again in a few seconds.' };

// ─── one task at a time, clean-up included ───────────────────────────────────

await ok('a task started while the last one is still cleaning up waits for it, then runs', async () => {
  const store = createRunStore({});
  const order = [];
  let releaseSuspend;
  const suspendGate = new Promise((r) => { releaseSuspend = r; });
  let suspends = 0;
  const procs = [];
  const runner = createTaskRunner({
    store,
    devices: { status: async () => { order.push('bring-up'); return { ...WHERE, ...READY }; }, resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: {
      inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }),
      cancelArm: async () => false,
      suspend: async () => { suspends += 1; order.push(`suspend-${suspends}-start`); if (suspends === 1) await suspendGate; order.push(`suspend-${suspends}-end`); return { suspended: true }; },
    },
    startAgent: () => { order.push('agent'); const proc = new EventEmitter(); proc.kill = () => setImmediate(() => proc.emit('close', null)); procs.push(proc); return { proc }; },
    sleep: async () => { for (const r of store.list?.(UID) || []) store.polled(r.id); await tick(); },
    limits: { startTimeoutMs: 60000, startPollMs: 10, watchEveryMs: 10, misses: 2, abandonMs: 1e9, dropGraceMs: 1e9, clientCheckMs: 10 },
  });
  const first = store.create({ uid: UID, task: 'turn on Bluetooth', meta: { model: LUNA.id } });
  const one = runner.start({ run: first, uid: UID, model: LUNA });
  while (!order.includes('agent')) await tick();
  // The agent reports failure: the run is over for the person, its clean-up is not.
  store.finish(first.id, { success: false, summary: 'No Bluetooth control.' });
  procs[0].emit('close', 1);
  while (!order.includes('suspend-1-start')) await tick();

  const second = store.create({ uid: UID, task: 'turn on Bluetooth in Settings', meta: { model: LUNA.id } });
  const two = runner.start({ run: second, uid: UID, model: LUNA });
  for (let i = 0; i < 50; i++) await tick();
  assert.equal(order.filter((o) => o === 'bring-up').length, 1, `the second task started before the first was cleaned up: ${order.join(', ')}`);
  assert.match(store.get(second.id, UID).last_action, /Finishing the previous task/);

  releaseSuspend();
  await settled(one);
  while (order.filter((o) => o === 'agent').length < 2) await tick();
  assert.deepEqual(order.slice(0, 6), ['bring-up', 'agent', 'suspend-1-start', 'suspend-1-end', 'bring-up', 'agent']);
  store.finish(second.id, { success: true, summary: 'done' });
  procs[1].emit('close', 0);
  assert.ok(await settled(two), 'the second task never finished');
});

await ok('a task stopped while it waits for the previous one never touches the phone', async () => {
  const w = world({ statuses: [READY] });
  const firstDone = w.start();
  while (w.calls.agent.length === 0) await tick();
  // The first run is over for the person; its agent has not exited, so its clean-up has not run.
  w.store.finish(w.run.id, { success: true, summary: 'ok' });
  const second = w.store.create({ uid: UID, task: 'another', meta: { model: LUNA.id } });
  const two = w.runner.start({ run: second, uid: UID, model: LUNA });
  w.store.finish(second.id, { success: false, summary: 'Stopped.', status: 'stopped' });
  w.proc.emit('close', 0);
  await settled(firstDone); await settled(two);
  assert.equal(w.calls.agent.length, 1, 'the stopped task started an agent anyway');
});

// ─── the lifecycle ───────────────────────────────────────────────────────────

await ok('a task starts automation, runs the agent with the chosen model, and puts automation down', async () => {
  const w = world({ statuses: [WAKING, WAKING, READY] });
  const done = w.start();
  await tick(); await tick();
  assert.equal(w.view().status, 'starting', 'the run claimed to be driving the phone while automation was still starting');
  assert.match(w.view().last_action, /Starting automation/);
  while (w.calls.agent.length === 0) await tick();
  assert.equal(w.calls.agent[0].model.id, 'gpt-6-luna');
  assert.equal(w.calls.agent[0].device.address, WHERE.address);
  assert.equal(w.calls.suspend.length, 0, 'automation was put down while the agent was still working');
  w.store.finish(w.run.id, { success: true, summary: 'iOS 27.0' });
  w.proc.emit('close', 0);
  await done;
  assert.deepEqual([w.view().status, w.view().summary, w.view().model], ['completed', 'iOS 27.0', 'gpt-6-luna']);
  assert.deepEqual([w.calls.suspend[0].address, w.calls.suspend[0].udid], [WHERE.address, WHERE.udid], 'the wrong phone was put down');
  assert.equal(w.calls.suspend.length, 1, 'the banner would still be showing after the task');
  assert.ok(w.calls.status.every((o) => o && o.start === true), 'the task runner must be the one caller that starts automation');
});

await ok('phone unreachable: the run fails with the real reason and the agent never starts', async () => {
  const w = world({ statuses: [{ ready: false, state: 'unreachable', message: 'I cannot reach your phone. It may be switched off…' }] });
  await w.start();
  assert.equal(w.view().status, 'failed');
  assert.match(w.view().summary, /cannot reach your phone/);
  assert.equal(w.calls.agent.length, 0);
  assert.equal(w.calls.suspend.length, 1, 'even a start that never happened must leave the phone clean');
});

await ok('waiting on the passcode is narrated, and the task goes ahead once the owner answers', async () => {
  const waiting = { ready: false, state: 'waiting_on_phone', message: 'Your phone needs you: unlock it and, if it asks for your passcode to allow automation, enter it.' };
  const w = world({ statuses: [WAKING, waiting, waiting, READY] });
  const done = w.start();
  let saw = false;
  for (let i = 0; i < 40 && w.calls.agent.length === 0; i++) { if (/passcode/.test(w.view().last_action || '')) saw = true; await tick(); }
  assert.ok(saw, 'the run never told the user the phone was waiting for them');
  w.store.finish(w.run.id, { success: true, summary: 'done' });
  w.proc.emit('close', 0);
  await done;
  assert.equal(w.view().status, 'completed');
});

await ok('a start that never completes times out, says so, and cleans up', async () => {
  const w = world({ statuses: [WAKING], limits: { startTimeoutMs: 9000 } });
  await w.start();
  assert.equal(w.view().status, 'failed');
  assert.match(w.view().summary, /did not start/);
  assert.equal(w.calls.agent.length, 0);
  assert.equal(w.calls.suspend.length, 1);
});

await ok('a start the owner must fix (needs attention) ends the run with that instruction', async () => {
  const w = world({ statuses: [WAKING, { ready: false, state: 'needs_attention', message: 'Your phone did not respond in time. Unlock it, enter your passcode…' }] });
  await w.start();
  assert.match(w.view().summary, /passcode/);
  assert.equal(w.calls.agent.length, 0);
});

await ok('locked phone: refused before the agent starts, automation put straight back down', async () => {
  const w = world({ statuses: [READY], screens: [{ locked: true, lockSignals: ['label:Swipe up to unlock'] }] });
  await w.start();
  assert.equal(w.view().status, 'failed');
  assert.match(w.view().summary, /locked/i);
  assert.equal(w.calls.agent.length, 0, 'the agent was started against a lock screen');
  assert.equal(w.calls.suspend.length, 1);
});

await ok('an unreadable screen is not treated as locked', async () => {
  const w = world({ statuses: [READY], screens: [null] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.equal(w.view().status, 'completed');
});

await ok('user says stop while automation is still starting: no agent, phone left clean', async () => {
  const w = world({ statuses: [WAKING, WAKING, WAKING, READY] });
  const done = w.start();
  await tick();
  w.store.stop(w.run.id, UID);
  await done;
  assert.equal(w.view().status, 'stopped');
  assert.equal(w.calls.agent.length, 0);
  assert.equal(w.calls.suspend.length, 1);
});

await ok('user says stop mid-task: the agent is killed and automation is put down', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store._raw(w.run.id).proc = w.proc;
  w.store.stop(w.run.id, UID);
  await done;
  assert.equal(w.view().status, 'stopped');
  assert.deepEqual(w.calls.kill, ['SIGTERM']);
  assert.equal(w.calls.suspend.length, 1);
});

// ─── failing while the agent is working ──────────────────────────────────────

await ok('stopped on the phone (both volume buttons) mid-task: said in those words', async () => {
  const gone = { runnerHealthy: false, phoneNet: 'wifi', tunnelState: 'live', lastSession: { endedOnDevice: true } };
  const w = world({ statuses: [READY], inspects: [{ runnerHealthy: true }, gone, gone] });
  await w.start();
  assert.equal(w.view().status, 'stopped');           // the person's own doing, not a failure
  assert.equal(w.view().success, false);
  assert.match(w.view().summary, /stopped on the phone/);
  assert.deepEqual(w.calls.kill, ['SIGTERM'], 'the agent kept running against a phone with no runner');
  assert.equal(w.calls.suspend.length, 1);
});

await ok('connection lost mid-task (power-off, no signal): said as a lost connection', async () => {
  const gone = { runnerHealthy: false, phoneNet: 'unreachable', tunnelState: 'stale', lastSession: { endedOnDevice: false } };
  const w = world({ statuses: [READY], inspects: [gone, gone] });
  await w.start();
  assert.match(w.view().summary, /connection to your phone was lost/);
  assert.equal(w.calls.suspend.length, 1, 'the leftover anchor would never be cleared');
});

await ok('one bad reading is a blip, not a verdict', async () => {
  const gone = { runnerHealthy: false, phoneNet: 'wifi', lastSession: { endedOnDevice: false } };
  const w = world({ statuses: [READY], inspects: [gone, { runnerHealthy: true }, { runnerHealthy: true }] });
  const done = w.start();
  for (let i = 0; i < 12; i++) await tick();
  assert.notEqual(w.view().status, 'failed', 'a single failed probe ended the task');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.equal(w.view().status, 'completed');
});

await ok('a status check that could not be read at all does not end the task', async () => {
  const w = world({ statuses: [READY], inspects: [null, null, null, { runnerHealthy: true }] });
  const done = w.start();
  for (let i = 0; i < 16; i++) await tick();
  assert.notEqual(w.view().status, 'failed');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
});

await ok('phone locked mid-task: the agent is stopped and the user is told why', async () => {
  const w = world({ statuses: [READY], screens: [{ locked: false }, { locked: true }, { locked: true }] });
  await w.start();
  assert.match(w.view().summary, /locked during the task/);
  assert.deepEqual(w.calls.kill, ['SIGTERM']);
  assert.equal(w.calls.suspend.length, 1);
});

await ok('the agent dying without a verdict still ends the run and cleans the phone', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.proc.emit('close', 1);
  await done;
  assert.equal(w.view().status, 'failed');
  assert.equal(w.calls.suspend.length, 1);
});

await ok('if putting automation down fails, the run still ends and nothing throws', async () => {
  const w = world({ statuses: [READY], suspendThrows: true });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.equal(w.view().status, 'completed');
});

// ─── is anyone still listening? ──────────────────────────────────────────────

await ok('the chat stops following a running task: the agent is stopped and automation put down', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  assert.notEqual(w.view().status, 'stopped');
  w.state.listening = false;                       // Stop pressed in the chat: no more status checks
  assert.ok(await settled(done), 'the task carried on although the chat had stopped following it');
  assert.equal(w.view().status, 'stopped');
  assert.match(w.view().summary, /chat stopped following/);
  assert.deepEqual(w.calls.kill, ['SIGTERM'], 'the agent kept driving the phone with nobody watching');
  assert.equal(w.calls.suspend.length, 1, 'the banner would stay up after the chat was stopped');
});

await ok('a status check cut off mid-wait ends the task much sooner than plain silence', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.state.listening = false;
  const at = w.clock();
  w.store.clientDropped(w.run.id);                 // the in-flight check was dropped
  assert.ok(await settled(done), 'the task carried on after its status check was cut off');
  assert.match(w.view().summary, /chat was stopped/);
  assert.ok(w.clock() - at < 40000, `took ${w.clock() - at}ms of task time to react to a dropped check`);
  assert.equal(w.calls.suspend.length, 1);
});

await ok('a dropped check followed by a fresh one is forgiven', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store.clientDropped(w.run.id);                 // dropped…
  for (let i = 0; i < 30; i++) await tick();       // …but the chat keeps checking (listening is on)
  assert.equal(w.view().status === 'stopped', false, 'one dropped request killed a task that was still being followed');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.equal(w.view().status, 'completed');
});

// ─── the chat says it cancelled a call: the Stop button ───────────────────────

await ok('Stop pressed in the chat ends the task 3 s after the notice, not after 30 s of silence (run_mxxxdk5w02)', async () => {
  assert.equal(TASK_LIMITS.cancelGraceMs, 3 * 1000);
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const proc = new EventEmitter(); const killed = []; proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'book the 1:20 slot', meta: { model: LUNA.id } });
  store.polled(run.id);
  const done = runner.start({ run, uid: UID, model: LUNA });
  for (let i = 0; i < 200; i++) await tick();
  const at = t;
  store.clientCancelled(run.id);                      // notifications/cancelled arrived; no check is waiting
  t = at + 2_500;
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'stopped inside the grace: a chat that cancels one call and makes another would lose its task');
  t = at + 3_200;
  for (let i = 0; i < 200; i++) await tick();
  assert.equal(store._raw(run.id).status, 'stopped', 'the phone kept going after Stop was pressed');
  assert.match(store._raw(run.id).summary, /Stop was pressed in the chat/);
  assert.deepEqual(killed, ['SIGTERM'], 'the agent was not told to stop');
  proc.emit('close', null);
  await settled(done);
});

await ok('a cancelled call followed by a fresh status check is forgiven', async () => {
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const proc = new EventEmitter(); const killed = []; proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'book the 1:20 slot', meta: { model: LUNA.id } });
  store.polled(run.id);
  const done = runner.start({ run, uid: UID, model: LUNA });
  for (let i = 0; i < 200; i++) await tick();
  const at = t;
  store.clientCancelled(run.id);
  t = at + 1_000;
  store.polled(run.id);                               // the chat is still there: it checked again
  t = at + 20_000;
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'one cancelled call killed a task the chat was still following');
  assert.equal(store._raw(run.id).clientCancelledAt, null);
  store.finish(run.id, { success: true, summary: 'done' }); proc.emit('close', 0);
  await settled(done);
});

await ok('a cancel while a status check is still waiting does not stop the task: someone is listening', async () => {
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const proc = new EventEmitter(); const killed = []; proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'book the 1:20 slot', meta: { model: LUNA.id } });
  store.polled(run.id);
  const done = runner.start({ run, uid: UID, model: LUNA });
  for (let i = 0; i < 200; i++) await tick();
  const at = t;
  store.checkBegan(run.id);                           // a second chat's check is waiting on this run
  store.clientCancelled(run.id);
  t = at + 8_000;
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'a waiting status check was ignored');
  store.checkEnded(run.id);                           // that check ends without a new one: now nobody is
  for (let i = 0; i < 200; i++) await tick();
  assert.equal(store._raw(run.id).status, 'stopped');
  proc.emit('close', null);
  await settled(done);
});

// ─── keeping the phone still while nobody is listening ───────────────────────
// A clock the test sets by hand, an agent that never ends, and a sink that
// records what the agent was told. Limits far apart so one rule is seen at a time.
const holdWorld = ({ limits = {}, startAgentLater = false } = {}) => {
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const proc = new EventEmitter(); const killed = []; proc.kill = (sig) => { killed.push(sig); };
  const told = [];
  const events = [];
  let release = null;
  const gate = startAgentLater ? new Promise((r) => { release = r; }) : null;
  const run = store.create({ uid: UID, task: 'book the 1:20 slot', meta: { model: LUNA.id } });
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => { if (gate) await gate; return { locked: false }; }, prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => { const raw = store._raw(run.id); raw.holdSink = (on) => told.push(on); if (raw.held) raw.holdSink(true); return { proc }; },
    records: { of: () => ({ ...NO_RECORD, event: (name, attrs) => events.push([name, attrs]) }) },
    limits: { abandonMs: 1e9, dropGraceMs: 1e9, cancelGraceMs: 1e9, ...limits },   // holdAfterMs: the default, on purpose
  });
  store.polled(run.id);
  const done = runner.start({ run, uid: UID, model: LUNA });
  const settle = async () => { for (let i = 0; i < 200; i++) await tick(); };
  return { store, run, told, events, killed, done, settle, startAgent: () => release?.(), advance: (ms) => { t += ms; }, raw: () => store._raw(run.id), names: () => events.map((e) => e[0]).filter((n) => n === 'held' || n === 'released') };
};

await ok('nobody has checked for 5 s: the agent is told to keep the phone still; the next check lets it carry on at once', async () => {
  const w = holdWorld();
  await w.settle();
  w.advance(4900); await w.settle();
  assert.deepEqual(w.told, [], 'held before the chat had been quiet for long enough');
  w.advance(200); await w.settle();
  assert.deepEqual(w.told, [true]);
  assert.equal(w.raw().held, true);
  assert.match(w.events.find((e) => e[0] === 'held')[1].why, /has not checked on the task for 5 s/);
  w.advance(16_000); await w.settle();
  assert.deepEqual(w.told, [true], 'told twice');
  assert.equal(w.raw().status === 'stopped', false, 'a hold must not end the task');
  assert.equal(w.killed.length, 0);
  // The chat comes back (it was doing something else for 21 s, as in run_mxy7itu104).
  w.store.polled(w.run.id);
  assert.deepEqual(w.told, [true, false], 'the agent is let go the moment the check arrives, not at the next look');
  w.store.checkBegan(w.run.id);
  await w.settle();
  assert.deepEqual(w.names(), ['held', 'released']);
  assert.equal(w.events.find((e) => e[0] === 'released')[1].held_ms, 16_000);
  w.store.finish(w.run.id, { success: true, summary: 'done' }); await w.settle();
});

await ok('the default: hold after 5 s of silence, which no healthy chat reaches, and long before the task is ended for it', () => {
  // Silences between two checks, measured 2026-12-21/22: 1.1-1.4 s in the Claude app, at most 1.9 s over 254 with
  // Claude Opus 5.6 through the API, 2.2-3.8 s in a desktop session.
  assert.equal(TASK_LIMITS.holdAfterMs, 5000);
  assert.ok(TASK_LIMITS.holdAfterMs > 3800 && TASK_LIMITS.holdAfterMs < TASK_LIMITS.abandonMs);
});

await ok('the agent is started already held when Stop came first: the launcher passes the hold on, and names the file the agent looks for', () => {
  const fakeProc = new EventEmitter(); fakeProc.stdout = new EventEmitter(); fakeProc.stderr = new EventEmitter(); fakeProc.pid = 1;
  for (const heldFirst of [true, false]) {
    const store = createRunStore({});
    const run = store.create({ uid: UID, task: 'open Settings', maxSteps: 25 });
    if (heldFirst) assert.equal(store.hold(run.id, true), true);
    let childEnv = null;
    const { tmpDir } = startAgentProcess({ run, store, repoRoot: '/repo', driverHost: '100.1.2.3', spawnFn: (cmd, args, opts) => { childEnv = opts.env; return fakeProc; }, env: {} });
    const file = join(tmpDir, 'agent-hold');
    assert.equal(childEnv.AGENT_HOLD_FILE, file);
    assert.equal(existsSync(file), heldFirst, heldFirst ? 'the agent would have started acting' : 'an agent nobody held would have waited for ever');
    store.hold(run.id, !heldFirst);
    assert.equal(existsSync(file), !heldFirst);
    store.polled(run.id);
    assert.equal(existsSync(file), false, 'a status check did not let the agent go');
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

await ok('a status check that is waiting means someone is listening: no hold, however long it waits', async () => {
  const w = holdWorld();
  await w.settle();
  w.store.polled(w.run.id); w.store.checkBegan(w.run.id);
  w.advance(60_000); await w.settle();
  assert.deepEqual(w.told, []);
  // It ends; the next one follows 1.4 s later, as in the Claude app. Still no hold.
  w.store.checkEnded(w.run.id);
  w.advance(1400); await w.settle();
  w.store.polled(w.run.id); w.store.checkBegan(w.run.id);
  w.advance(10_000); await w.settle();
  w.store.checkEnded(w.run.id);
  w.advance(3800); await w.settle();   // the longest silence seen in a desktop session
  assert.deepEqual(w.told, [], 'a healthy chat was held');
  // The silence is counted from when the check stopped waiting, not from when it began.
  w.advance(1300); await w.settle();
  assert.deepEqual(w.told, [true]);
  w.store.finish(w.run.id, { success: true, summary: 'done' }); await w.settle();
});

await ok('Stop pressed in the chat: the phone is kept still at once, and the task is ended when no check follows', async () => {
  const w = holdWorld({ limits: { cancelGraceMs: 3000 } });
  await w.settle();
  w.store.polled(w.run.id); w.store.checkBegan(w.run.id);
  w.advance(2000); await w.settle();
  w.store.clientCancelled(w.run.id);          // the notice arrives while the check is still waiting
  await w.settle();
  assert.deepEqual(w.told, [], 'held while the cancelled check had not ended yet');
  w.store.checkEnded(w.run.id);               // the server ends the cancelled call
  await w.settle();
  assert.deepEqual(w.told, [true], 'not held as soon as Stop was known');
  assert.match(w.events.find((e) => e[0] === 'held')[1].why, /Stop was pressed in the chat/);
  assert.equal(w.killed.length, 0, 'ended before the grace was over');
  w.advance(3100); await w.settle();
  assert.equal(w.raw().status, 'stopped');
  assert.deepEqual(w.killed, ['SIGTERM']);
});

await ok('a chat that cancels one call and at once makes another: held for that moment only, and not ended', async () => {
  const w = holdWorld({ limits: { cancelGraceMs: 3000 } });
  await w.settle();
  w.store.polled(w.run.id); w.store.checkBegan(w.run.id);
  w.store.clientCancelled(w.run.id); w.store.checkEnded(w.run.id);
  await w.settle();
  assert.deepEqual(w.told, [true]);
  w.advance(1200);
  w.store.polled(w.run.id); w.store.checkBegan(w.run.id);
  assert.deepEqual(w.told, [true, false]);
  w.advance(30_000); await w.settle();
  assert.equal(w.killed.length, 0);
  assert.notEqual(w.raw().status, 'stopped');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); await w.settle();
});

await ok('no hold while the task waits for the user\'s answer, and none once it has ended', async () => {
  const w = holdWorld();
  await w.settle();
  w.store.ask(w.run.id, { question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'] });
  w.advance(60_000); await w.settle();
  assert.deepEqual(w.told, [], 'held while it was the person\'s turn');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); await w.settle();
  assert.equal(w.store.hold(w.run.id, true), false, 'a finished task was held');
  assert.deepEqual(w.told, []);
});

await ok('Stop pressed while automation is still starting: the agent is held from its first moment', async () => {
  const w = holdWorld({ startAgentLater: true });
  await w.settle();
  w.advance(6000); await w.settle();
  assert.equal(w.raw().held, true);
  assert.deepEqual(w.told, [], 'no agent yet to tell');
  assert.equal(w.events.find((e) => e[0] === 'held')[1].agent_running, false);
  w.startAgent(); await w.settle();
  assert.deepEqual(w.told, [true], 'the agent started without being told it is held');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); await w.settle();
});

await ok('Stop pressed while the task waits for the user\'s answer does not end it', async () => {
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const proc = new EventEmitter(); const killed = []; proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'book the 1:20 slot', meta: { model: LUNA.id } });
  store.polled(run.id);
  const done = runner.start({ run, uid: UID, model: LUNA });
  for (let i = 0; i < 200; i++) await tick();
  store.ask(run.id, { question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'] });
  store.clientCancelled(run.id);
  t += 60_000;
  for (let i = 0; i < 200; i++) await tick();
  assert.equal(store._raw(run.id).status, 'awaiting_answer');
  store.finish(run.id, { success: false, summary: 'x' }); proc.emit('close', 1);
  await settled(done);
});

// ─── the agent says the phone stopped answering ───────────────────────────────

const lostWorld = (inspects) => {
  let t = 1_000_000; let i = 0; let run = null;
  const store = createRunStore({ now: () => t });
  const proc = new EventEmitter(); proc.kill = () => {};
  const order = [];
  const runner = createTaskRunner({
    // The watchdog (watchEveryMs) never gets a turn here: these tests are about the agent's own report.
    store, now: () => t, sleep: async (ms) => { if (ms >= 1e9) return new Promise(() => {}); t += Math.min(ms, 50); await tick(); }, returnApp: 'com.anthropic.claude',
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: {
      // Healthy while the agent works (the watchdog's readings); the scripted answers once the agent has reported the loss.
      inspect: async () => { order.push('inspect'); return inspects[Math.min(i++, inspects.length - 1)]; },
      screenState: async () => ({ locked: false }), prepareScreen: async () => null, cancelArm: async () => false,
      launchApp: async (w, id) => { order.push(`launch ${id}`); return { launched: true, via: 'tunnel', foreground: null }; },
      suspend: async () => { order.push('suspend'); return { suspended: true }; },
    },
    startAgent: () => ({ proc }),
    limits: { watchEveryMs: 1e9, abandonMs: 1e9, dropGraceMs: 1e9, lostRecheckMs: 10 },
  });
  run = store.create({ uid: UID, task: 'book the 1:20 slot', meta: { model: LUNA.id } });
  return { store, runner, run, proc, order, start: () => runner.start({ run, uid: UID, model: LUNA }), poll: () => store.polled(run.id) };
};

await ok('the agent loses the phone and the session was ended on the phone: "stopped", in those words, and the chat app is brought back', async () => {
  const w = lostWorld([{ runnerHealthy: false, phoneNet: 'wifi', lastSession: { endedOnDevice: true } }]);
  const done = w.start();
  for (let i = 0; i < 50; i++) { w.poll(); await tick(); }
  w.store.progress(w.run.id, { step: 7 });
  w.store.deviceLost(w.run.id, 'automation on the phone stopped answering (ECONNREFUSED)');
  w.proc.emit('close', 43);
  for (let i = 0; i < 400 && !['stopped', 'failed'].includes(w.store._raw(w.run.id).status); i++) { w.poll(); await tick(); }
  await settled(done);
  const r = w.store._raw(w.run.id);
  assert.equal(r.status, 'stopped', 'a task the person stopped on the phone was reported as a failure');
  assert.match(r.summary, /stopped on the phone itself \(both volume buttons were held\), so the task ended at step 7/);
  assert.equal(r.success, false);
  assert.deepEqual(w.order.filter((o) => o !== 'inspect'), ['launch com.anthropic.claude', 'suspend'], 'the person was not put back in the chat');
});

await ok('the agent loses the phone and it is out of reach: a lost connection, and a failure', async () => {
  const w = lostWorld([{ runnerHealthy: false, phoneNet: 'unreachable', lastSession: { endedOnDevice: false } }]);
  const done = w.start();
  for (let i = 0; i < 50; i++) { w.poll(); await tick(); }
  w.store.deviceLost(w.run.id, 'EHOSTUNREACH');
  w.proc.emit('close', 43);
  await settled(done);
  assert.equal(w.store._raw(w.run.id).status, 'failed');
  assert.match(w.store._raw(w.run.id).summary, /connection to your phone was lost/);
});

await ok('the session log trails the failed request: the supervisor is asked a second time before the ending is worded', async () => {
  const w = lostWorld([
    { runnerHealthy: false, phoneNet: 'wifi', lastSession: { endedOnDevice: false } },
    { runnerHealthy: false, phoneNet: 'wifi', lastSession: { endedOnDevice: true } },
  ]);
  const done = w.start();
  for (let i = 0; i < 50; i++) { w.poll(); await tick(); }
  w.store.deviceLost(w.run.id, 'ECONNREFUSED');
  w.proc.emit('close', 43);
  for (let i = 0; i < 400 && w.store._raw(w.run.id).status !== 'stopped'; i++) { w.poll(); await tick(); }
  await settled(done);
  assert.equal(w.store._raw(w.run.id).status, 'stopped');
  assert.equal(w.order.filter((o) => o === 'inspect').length, 2);
});

await ok('the agent lost the phone but the phone answers the server: still told as a lost connection, not "stopped unexpectedly"', async () => {
  // What the connector evals caught (task-connection-lost, 3 of 3): the chat was
  // told "Automation stopped unexpectedly" and no longer said the connection was lost.
  for (const [inspects, summary] of [
    [[{ runnerHealthy: true, phoneNet: 'wifi', lastSession: { endedOnDevice: false } }], /^The connection to your phone was lost for a moment during the task, so the task ended\. The phone is answering again now\.$/],
    [[null], /^The connection to your phone was lost during the task, so the task ended\.$/],
  ]) {
    const w = lostWorld(inspects);
    const done = w.start();
    for (let i = 0; i < 50; i++) { w.poll(); await tick(); }
    w.store.deviceLost(w.run.id, 'ECONNRESET');
    w.proc.emit('close', 43);
    for (let i = 0; i < 400 && w.store._raw(w.run.id).status !== 'failed'; i++) { w.poll(); await tick(); }
    await settled(done);
    const r = w.store._raw(w.run.id);
    assert.deepEqual([r.status, r.error], ['failed', 'connection lost mid-run']);
    assert.match(r.summary, summary);
  }
  // A runner that is down with the phone in reach and no stop on the phone is not a connection problem.
  const w = lostWorld([{ runnerHealthy: false, phoneNet: 'wifi', lastSession: { endedOnDevice: false } }]);
  const done = w.start();
  for (let i = 0; i < 50; i++) { w.poll(); await tick(); }
  w.store.deviceLost(w.run.id, 'ECONNREFUSED');
  w.proc.emit('close', 43);
  for (let i = 0; i < 400 && w.store._raw(w.run.id).status !== 'failed'; i++) { w.poll(); await tick(); }
  await settled(done);
  assert.match(w.store._raw(w.run.id).summary, /^Automation stopped unexpectedly on the phone/);
});

await ok('the default limit is 20 s: a Stop pressed between two checks ends the task at 20 s of silence, not 30 (run_mxybyd6d01)', async () => {
  assert.equal(TASK_LIMITS.abandonMs, 20 * 1000);
  // A clock the test sets by hand: the world() clock adds up the waits of loops
  // that run side by side, so it cannot time a threshold.
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const killed = []; const proc = new EventEmitter(); proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'open Instagram', meta: { model: LUNA.id } });
  store.polled(run.id);
  const last = t;
  const done = runner.start({ run, uid: UID, model: LUNA });
  for (let i = 0; i < 200; i++) await tick();
  t = last + 14_000;                                  // 14 s: the longest any chat model was measured to take (13.9 s)
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'a chat model thinking for 14 s was taken for a Stop');
  t = last + 19_000;                                  // 19 s of silence: still followed
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'stopped before 20 s of silence');
  t = last + 20_500;                                  // past 20 s
  for (let i = 0; i < 200; i++) await tick();
  await settled(done);
  assert.equal(store._raw(run.id).status, 'stopped');
  assert.match(store._raw(run.id).summary, /the chat stopped following it/);
  assert.deepEqual(killed, ['SIGTERM']);
});

// The limit and the longest wait of a status check are the same 20 s. So the
// count must not run while a check is waiting: a chat that has been waiting on
// one call for 20 s is following the task, not gone.
await ok('silence is not counted while a status check is waiting, however long it waits; it is counted from when the check stopped waiting', async () => {
  let t = 1_000_000;
  const store = createRunStore({ now: () => t });
  const killed = []; const proc = new EventEmitter(); proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'open Settings', meta: { model: LUNA.id } });
  const done = runner.start({ run, uid: UID, model: LUNA });
  store.polled(run.id); store.checkBegan(run.id);     // a status check arrives and waits
  const began = t;
  for (let i = 0; i < 200; i++) await tick();
  t = began + 45_000;                                 // it has waited 45 s (longer than any check does)
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'the task was ended while a status check was waiting on it');
  assert.equal(store._raw(run.id).held, false, 'the phone was held while a status check was waiting');
  store.checkEnded(run.id); store.polled(run.id);     // the check answers
  const ended = t;
  t = ended + 19_000;
  for (let i = 0; i < 200; i++) await tick();
  assert.notEqual(store._raw(run.id).status, 'stopped', 'the silence was counted from when the check began, not from when it stopped waiting');
  t = ended + 20_500;
  for (let i = 0; i < 200; i++) await tick();
  await settled(done);
  assert.equal(store._raw(run.id).status, 'stopped');
});

// A check that waited a long time and was then cancelled or cut off must be
// judged by what ended it, from the moment it ended. Counting from when it
// BEGAN would call 19 s of waiting "silence" and end the task one second later
// for the wrong reason.
for (const [how, mark, why, graceMs] of [
  ['cancelled by the chat (Stop)', (store, id) => store.clientCancelled(id), /Stop was pressed in the chat/, 3000],
  ['cut off (the connection dropped)', (store, id) => store.clientDropped(id), /the chat was stopped/, 15000],
]) {
  await ok(`a status check that waited 19 s and was then ${how} ends the task for that reason, ${graceMs / 1000} s later`, async () => {
    let t = 1_000_000;
    const store = createRunStore({ now: () => t });
    const killed = []; const proc = new EventEmitter(); proc.kill = (sig) => { killed.push(sig); };
    const runner = createTaskRunner({
      store, now: () => t, sleep: async () => { await tick(); },
      devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
      supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
      startAgent: () => ({ proc }),
    });
    const run = store.create({ uid: UID, task: 'open Settings', meta: { model: LUNA.id } });
    const done = runner.start({ run, uid: UID, model: LUNA });
    store.polled(run.id); store.checkBegan(run.id);     // a check arrives and waits…
    for (let i = 0; i < 200; i++) await tick();
    t += 19_000;                                        // …for 19 s…
    for (let i = 0; i < 200; i++) await tick();
    mark(store, run.id); store.checkEnded(run.id);      // …and ends this way, with no answer given
    const ended = t;
    t = ended + graceMs - 1000;
    for (let i = 0; i < 200; i++) await tick();
    assert.notEqual(store._raw(run.id).status, 'stopped', 'the time the check spent WAITING was counted as silence');
    t = ended + graceMs + 500;
    for (let i = 0; i < 200; i++) await tick();
    await settled(done);
    assert.equal(store._raw(run.id).status, 'stopped');
    assert.match(store._raw(run.id).summary, why);
  });
}

await ok('a 14 s gap between checks, as long as any chat model was measured to take, does not end a followed task; the count starts again at each check', async () => {
  let t = 1_000_000;                                 // set by hand: see the test of the default limit above
  const store = createRunStore({ now: () => t });
  const killed = []; const proc = new EventEmitter(); proc.kill = (sig) => { killed.push(sig); };
  const runner = createTaskRunner({
    store, now: () => t, sleep: async () => { await tick(); },
    devices: { status: async () => ({ ...WHERE, ...READY }), resolve: () => ({ state: 'enrolled', ...WHERE }) },
    supervisor: { inspect: async () => ({ runnerHealthy: true }), screenState: async () => ({ locked: false }), prepareScreen: async () => null, launchApp: async () => ({ launched: true }), cancelArm: async () => false, suspend: async () => ({ suspended: true }) },
    startAgent: () => ({ proc }),
  });
  const run = store.create({ uid: UID, task: 'open Settings', meta: { model: LUNA.id } });
  store.polled(run.id);
  const done = runner.start({ run, uid: UID, model: LUNA });
  for (let i = 0; i < 200; i++) await tick();
  for (let gap = 0; gap < 3; gap++) {                // three 14 s silences in a row, 42 s in all
    t += 14_000;
    for (let i = 0; i < 200; i++) await tick();
    assert.notEqual(store._raw(run.id).status, 'stopped', `a 14 s pause between checks was taken for a Stop (pause ${gap + 1})`);
    assert.equal(store._raw(run.id).held, true, 'the phone was not kept still during a 14 s silence');
    store.polled(run.id);                            // the chat checks again
    assert.equal(store._raw(run.id).held, false, 'the check did not let the agent carry on');
  }
  assert.deepEqual(killed, []);
  store.finish(run.id, { success: true, summary: 'done' }); proc.emit('close', 0);
  await done;
  assert.equal(store._raw(run.id).status, 'completed');
});

await ok('a task waiting for the user\'s answer is NOT treated as abandoned', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store.ask(w.run.id, { question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'] });
  w.state.listening = false;
  for (let i = 0; i < 80; i++) await tick();
  assert.equal(w.view().status, 'awaiting_answer', 'the task was killed while the user was deciding');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
});

await ok('the chat goes away while automation is still STARTING: the bring-up is cancelled, nothing is left running', async () => {
  const w = world({ statuses: [WAKING], limits: { startTimeoutMs: 10 * 60 * 1000 } });
  w.state.listening = false;
  assert.ok(await settled(w.start()), 'a start nobody was waiting for was never given up');
  assert.equal(w.view().status, 'stopped');
  assert.equal(w.calls.agent.length, 0);
  assert.ok(w.calls.cancelArm >= 1, 'a bring-up in flight would finish later and leave the banner up');
  assert.equal(w.calls.suspend.length, 1);
});

// ─── the screen before, and the phone after ──────────────────────────────────

await ok('before the agent starts, the top of the screen is cleared — after the lock check, before the agent', async () => {
  const w = world({ statuses: [READY], banner: { bannerFound: true, text: 'Claude’s reply', cleared: true, swipes: 1 } });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  assert.deepEqual(w.calls.order.slice(0, 2), ['prepareScreen', 'agent']);
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
});

await ok('the chat app that asked for the task is named to the screen preparation, so it is left before the agent looks', async () => {
  const w = world({ statuses: [READY], returnApp: 'com.anthropic.claude' });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  assert.deepEqual(w.calls.prepare, [{ leaveApp: 'com.anthropic.claude' }]);
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  const none = world({ statuses: [READY] });
  const d2 = none.start();
  while (none.calls.agent.length === 0) await tick();
  assert.deepEqual(none.calls.prepare, [{ leaveApp: null }], 'with no chat app configured there is nothing to leave');
  none.store.finish(none.run.id, { success: true, summary: 'done' }); none.proc.emit('close', 0);
  await d2;
});

await ok('the phone\'s own app list is handed to the agent: read after the screen is ready, read again once the task is over', async () => {
  const LIST = { 'Best Buy': 'com.bestbuy.buyphone' };
  const w = world({ statuses: [READY], phoneApps: LIST, returnApp: 'com.anthropic.claude' });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  assert.deepEqual(w.calls.order.slice(0, 3), ['prepareScreen', 'listApps', 'agent']);
  assert.deepEqual(w.calls.agent[0].apps, LIST);
  assert.equal(w.calls.appRefreshes, 0, 'the list was read again while the agent was driving the phone');
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  await tick();
  assert.deepEqual(w.calls.order.slice(-2), ['suspend', 'refreshApps'], 'the list must be read again only after automation is put down');
});

await ok('the app list cannot be read: the task runs all the same, and the agent is given none', async () => {
  const w = world({ statuses: [READY], phoneApps: null });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  assert.deepEqual([w.calls.appLists, w.calls.agent[0].apps], [1, null]);
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.equal(w.view().status, 'completed');
});

await ok('a server that keeps no app list asks the phone nothing (PHONE_CONTROL_APP_LIST=0)', async () => {
  const w = world({ statuses: [READY] });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  assert.deepEqual([w.calls.appLists, w.calls.agent[0].apps, w.calls.order.slice(0, 2)], [0, null, ['prepareScreen', 'agent']]);
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.equal(w.calls.appRefreshes, 0);
});

await ok('a phone whose automation never came up is not asked for its apps afterwards', async () => {
  const w = world({ statuses: [{ ready: false, state: 'unreachable', message: 'I cannot reach your phone.' }], phoneApps: { A: 'com.a.b' } });
  await w.start();
  await tick();
  assert.deepEqual([w.calls.appLists, w.calls.appRefreshes], [0, 0]);
});

await ok('a locked phone is never swiped at', async () => {
  const w = world({ statuses: [READY], screens: [{ locked: true }] });
  await w.start();
  assert.equal(w.calls.order.includes('prepareScreen'), false);
});

await ok('when a task ends, the phone is returned to the Claude app, THEN automation is put down', async () => {
  const w = world({ statuses: [READY], returnApp: 'com.anthropic.claude' });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.deepEqual(w.calls.launch, ['com.anthropic.claude']);
  assert.deepEqual(w.calls.order.slice(-2), ['launchApp', 'suspend'], 'the runner was put down before it could bring the app back');
});

await ok('"stay" leaves the phone where the task ended', async () => {
  const w = world({ statuses: [READY], returnApp: 'com.anthropic.claude', meta: { whenDone: 'stay' } });
  const done = w.start();
  while (w.calls.agent.length === 0) await tick();
  w.store.finish(w.run.id, { success: true, summary: 'done' }); w.proc.emit('close', 0);
  await done;
  assert.deepEqual(w.calls.launch, []);
  assert.equal(w.calls.suspend.length, 1);
});

await ok('nothing is brought forward when automation never came up', async () => {
  const w = world({ statuses: [{ ready: false, state: 'unreachable', message: 'I cannot reach your phone.' }], returnApp: 'com.anthropic.claude' });
  await w.start();
  assert.deepEqual(w.calls.launch, []);
});

// ─── the waiting status check ────────────────────────────────────────────────

function waitingApi() {
  let t = 0;
  const store = createRunStore({ now: () => t });
  const a = createToolApi({
    store, statusWaitMs: 10000,
    devices: { status: async () => ({ ready: true, state: 'ready', ...WHERE, message: 'ok' }) },
    startRun: () => {},
    now: () => t,
    sleep: async (ms) => { t += ms; await tick(); },
  });
  return { a, store, clock: () => t, advance: (ms) => { t += ms; }, caller: { uid: UID } };
}

await ok('a status check answers the moment the task begins to drive the phone (starting → running)', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  const pending = a.call('get_run_status', {}, caller);
  await tick(); await tick();
  store.progress(run, { step: 1, lastAction: 'Opening Settings' });
  const r = await pending;
  assert.deepEqual([r.status, r.step, r.last_action], ['running', 1, 'Opening Settings']);
  assert.ok(clock() < 3000, `answered after ${clock()}ms although the run had already changed`);
});

await ok('with nothing new it answers when its wait is over, and tells the model to call straight back', async () => {
  const { a, clock, caller } = waitingApi();
  await a.call('run_phone_task', { task: 'open Settings' }, caller);
  const r = await a.call('get_run_status', {}, caller);
  assert.ok(clock() >= 10000 && clock() < 11000, `waited ${clock()}ms`);
  assert.equal(r.status, 'starting');
  assert.match(r.next_step, /right away/);
  assert.doesNotMatch(r.next_step, /[Ww]ait a few seconds/);
});

// What ends a wait is something the chat must act on. A step is not: the Stop
// button is only announced to the server while a check is waiting, so a check
// that every step ended left the phone unguarded for half of a busy task.
await ok('a new step of a RUNNING task does not end the wait: the check answers at its time, with the latest step', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  store.progress(run, { step: 1, lastAction: 'Opening Settings' });      // already running when the check arrives
  const pending = a.call('get_run_status', {}, caller);
  await tick(); await tick();
  assert.equal(store._raw(run).checksInFlight, 1);
  store.progress(run, { step: 2, lastAction: 'Tapping General' });
  for (let i = 0; i < 8; i++) await tick();
  store.progress(run, { step: 3, lastAction: 'Scrolling' });
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(store._raw(run).checksInFlight, 1, 'a step ended the wait: nothing is listening for Stop until the chat asks again');
  const r = await pending;
  assert.ok(clock() >= 10000 && clock() < 11000, `answered after ${clock()} ms of 10000`);
  assert.deepEqual([r.status, r.step, r.last_action], ['running', 3, 'Scrolling'], 'the answer must carry the newest step, not the one the check began on');
  assert.match(r.next_step, /right away/);
});

await ok('the end of the task ends the wait at once, whatever step it was on', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  store.progress(run, { step: 4, lastAction: 'Reading About' });
  const pending = a.call('get_run_status', {}, caller);
  await tick(); await tick();
  store.finish(run, { success: true, summary: 'iOS 27.3' });
  const r = await pending;
  assert.ok(clock() < 3000, `the result waited ${clock()} ms to be told`);
  assert.deepEqual([r.status, r.message], ['completed', 'iOS 27.3']);
});

await ok('a question for the person ends the wait at once', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'message Sam' }, caller)).run_id;
  store.progress(run, { step: 2, lastAction: 'Opening Messages' });
  const pending = a.call('get_run_status', {}, caller);
  await tick(); await tick();
  store.ask(run, { question: 'Which Sam?', options: ['Sam Chen', 'Sam Ortiz'] });
  const r = await pending;
  assert.ok(clock() < 3000, `the question waited ${clock()} ms to be asked`);
  assert.equal(r.status, 'awaiting_answer');
  assert.match(r.message, /Which Sam\?/);
});

await ok('before the phone is being driven, a new message for the person ("unlock your phone") ends the wait at once', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  store.note(run, 'Starting automation on your phone…');
  const pending = a.call('get_run_status', {}, caller);
  await tick(); await tick();
  store.note(run, 'Your phone needs you: unlock it.');
  const r = await pending;
  assert.ok(clock() < 3000, `the person was told to unlock the phone ${clock()} ms late`);
  assert.equal(r.status, 'starting');
  assert.match(r.message, /unlock it/);
});

await ok('by default a status check waits 20 s, and the chat is told so', async () => {
  assert.equal(STATUS_WAIT_MS, 20000);
  const tool = TOOL_DEFINITIONS.find((t) => t.name === 'get_run_status');
  assert.match(tool.description, /about 20 seconds/);
  assert.doesNotMatch(tool.description, /10 seconds/);
  // The chat's silence limit must leave room for the chat to ask again after a full wait.
  assert.ok(TASK_LIMITS.abandonMs >= 15000, 'no chat model was measured silent for 15 s; a limit below that ends followed tasks');
});

await ok('repeating the same progress note does not wake a waiting status check', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  store.note(run, 'Starting automation on your phone…');
  const pending = a.call('get_run_status', {}, caller);
  for (let i = 0; i < 6; i++) { await tick(); store.note(run, 'Starting automation on your phone…'); }
  store.note(run, 'Your phone needs you: unlock it.');
  const r = await pending;
  assert.match(r.message, /needs you/);
  assert.ok(clock() >= 1500, `woke after ${clock()}ms on a note that said nothing new`);
});

await ok('a finished run is answered at once, however often it is asked', async () => {
  const { a, store, clock, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  store.finish(run, { success: true, summary: 'iOS 27.0' });
  const before = clock();
  const r = await a.call('get_run_status', {}, caller);
  assert.equal(clock(), before);
  assert.deepEqual([r.status, r.message], ['completed', 'iOS 27.0']);
});

await ok('every check marks the chat as listening; one cut off mid-wait is recorded as dropped', async () => {
  const { a, store, advance, caller } = waitingApi();
  const run = (await a.call('run_phone_task', { task: 'open Settings' }, caller)).run_id;
  advance(30000);
  const gone = new AbortController();
  const pending = a.call('get_run_status', {}, { ...caller, signal: gone.signal });
  await tick();
  assert.ok(store._raw(run).lastPolledAt >= 30000, 'the check did not register as the chat listening');
  gone.abort();
  const r = await pending;
  assert.equal(r.error, 'cancelled');
  assert.ok(store._raw(run).clientDroppedAt !== null, 'a dropped check left no trace');
  await a.call('get_run_status', {}, caller);
  assert.equal(store._raw(run).clientDroppedAt, null, 'a later check should clear the drop');
});

await ok('where to leave the phone is recorded with the task', async () => {
  const { a, store, caller } = waitingApi();
  const r1 = (await a.call('run_phone_task', { task: 'tell me the iOS version' }, caller)).run_id;
  assert.equal(store._raw(r1).meta.whenDone, 'return');
  store.finish(r1, { success: true, summary: 'x' });
  const r2 = (await a.call('run_phone_task', { task: 'open Maps and start directions', when_done: 'stay' }, caller)).run_id;
  assert.equal(store._raw(r2).meta.whenDone, 'stay');
});

// ─── choosing the model ──────────────────────────────────────────────────────

// The menu: one model per family, its newest. Ids and release order are from
// the providers' own model pages, read 2026-12-21.
const MENU = ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.3-astra',
  'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2',
  'gemini-helium', 'gemini-4-neon', 'hybrid-decisions', 'hybrid-jev'];
// What a bare family name must mean.
const FAMILY = {
  Luna: 'gpt-6-luna', Sol: 'gpt-6.2-sol', Terra: 'gpt-6.1-terra', Astra: 'gpt-6.3-astra',
  Opus: 'claude-opus-5-6', Sonnet: 'claude-sonnet-5-6', Haiku: 'claude-haiku-5-5', Fable: 'claude-fable-5-2',
  'Claude Opus': 'claude-opus-5-6', 'claude sonnet': 'claude-sonnet-5-6', 'Claude Haiku': 'claude-haiku-5-5', 'claude fable': 'claude-fable-5-2',
  Gemini: 'gemini-helium', flash: 'gemini-helium', 'Gemini Flash': 'gemini-helium', Helium: 'gemini-helium',
  'gemini pro': 'gemini-4-neon', Neon: 'gemini-4-neon',
  Jev: 'hybrid-jev', Decisions: 'hybrid-decisions',
};
// Every id this menu offered before 2026-12-21 and every name it accepted for
// one (git log -p server/src/models.mjs), with the model that must run now.
// Written out here, not read from SUPERSEDED: the table must agree with this.
const RETIRED = {
  'gpt-6.1-sol': 'gpt-6.2-sol', 'GPT-6.1 Sol': 'gpt-6.2-sol', 'sol 6.1': 'gpt-6.2-sol', 'gpt 6.1 sol': 'gpt-6.2-sol',
  'gpt-6-sol': 'gpt-6.2-sol', 'GPT-6 Sol': 'gpt-6.2-sol', 'sol 6': 'gpt-6.2-sol', 'gpt 6 sol': 'gpt-6.2-sol',
  'gpt-5.6-sol': 'gpt-6.2-sol', 'GPT-5.6 Sol': 'gpt-6.2-sol', 'sol 5.6': 'gpt-6.2-sol',
  'gpt-5.6-terra': 'gpt-6.1-terra', 'GPT-5.6 Terra': 'gpt-6.1-terra',
  'gpt-6-astra': 'gpt-6.3-astra', 'GPT-6 Astra': 'gpt-6.3-astra',
  'gpt-5.6-luna': 'gpt-6-luna', 'GPT-5.6 Luna': 'gpt-6-luna', 'luna 5.6': 'gpt-6-luna',
  'claude-opus-5-5': 'claude-opus-5-6', 'Claude Opus 5.5': 'claude-opus-5-6', 'opus 5.5': 'claude-opus-5-6',
  'claude-opus-5': 'claude-opus-5-6', 'Claude Opus 5': 'claude-opus-5-6', 'opus 5': 'claude-opus-5-6',
  'claude-sonnet-5-5': 'claude-sonnet-5-6', 'Claude Sonnet 5.5': 'claude-sonnet-5-6', 'sonnet 5.5': 'claude-sonnet-5-6',
  'claude-sonnet-5': 'claude-sonnet-5-6', 'Claude Sonnet 5': 'claude-sonnet-5-6', 'sonnet 5': 'claude-sonnet-5-6',
  'claude-fable-5-1': 'claude-fable-5-2', 'Claude Fable 5.1': 'claude-fable-5-2', 'fable 5.1': 'claude-fable-5-2',
  'claude-fable-5': 'claude-fable-5-2', 'Claude Fable 5': 'claude-fable-5-2', 'fable 5': 'claude-fable-5-2',
  'gemini-3.6-flash': 'gemini-helium', 'Gemini 3.6 Flash': 'gemini-helium',
  'gemini-3.1-pro-preview': 'gemini-4-neon', 'Gemini 3.1 Pro': 'gemini-4-neon',
  // Never on the menu, but versions of its families a chat may name.
  'gpt-6.2-astra': 'gpt-6.3-astra', 'gemini-3.8-flash': 'gemini-helium',
};
const RETIRED_IDS = Object.keys(RETIRED).filter((n) => /^(gpt|claude|gemini)-/.test(n));

await ok('models resolve from ids and from how people say them', () => {
  assert.equal(resolveModel('gpt-6-luna').id, 'gpt-6-luna');
  assert.equal(resolveModel('Luna').id, 'gpt-6-luna');
  assert.equal(resolveModel('GPT-6 Luna').id, 'gpt-6-luna');
  assert.equal(resolveModel('Sonnet').provider, 'anthropic');
  assert.equal(resolveModel('gemini flash').id, 'gemini-helium');
  assert.equal(resolveModel('GPT 6.2 Sol').id, 'gpt-6.2-sol');
  assert.equal(resolveModel('Claude Opus 5.6').id, 'claude-opus-5-6');
  assert.equal(resolveModel('gpt-9000'), null);
  assert.equal(resolveModel('claude-sonnet-9'), null, 'a version nobody listed was guessed at');
  assert.equal(resolveModel(''), null);
  assert.equal(resolveModel(undefined), null);
  const all = Object.values(MODELS).flatMap((m) => m.aliases.map((a) => a.toLowerCase()));
  assert.equal(new Set(all).size, all.length, 'two models share an alias');
});

await ok('the menu is exactly the newest model of each family, plus the two hybrids', () => {
  assert.deepEqual(Object.keys(MODELS).sort(), [...MENU].sort());
  for (const id of MENU) {
    const m = resolveModel(id);
    assert.equal(m.id, id);
    assert.equal(m.retired, undefined, `${id} is on the menu and was called retired`);
    assert.ok(modelChoices().includes(`${m.label} (${id})`), `${id} is missing from the menu text`);
    assert.equal(resolveModel(m.label).id, id, `"${m.label}" does not resolve to its own model`);
  }
  assert.equal(FALLBACK_DEFAULT_MODEL, 'gpt-6-luna');
});

await ok('a bare family name is the family\'s newest member, whatever the capitals', () => {
  for (const [name, id] of Object.entries(FAMILY)) {
    for (const said of [name, name.toUpperCase(), name.toLowerCase(), `  ${name} `]) {
      const m = resolveModel(said);
      assert.equal(m?.id, id, `"${said}" → ${m?.id}, expected ${id}`);
      assert.equal(m.retired, undefined, `"${said}" was treated as an old model`);
    }
  }
});

await ok('an id or name that left the menu resolves to its family\'s current model, and says what was asked for', () => {
  const family = (id) => id.replace(/^(gpt|claude|gemini)-/, '').replace(/[0-9.]+|preview/g, '').replace(/-+/g, ' ').trim();
  for (const [name, id] of Object.entries(RETIRED)) {
    const m = resolveModel(name);
    assert.ok(m, `"${name}" resolves to nothing: a stored default or a chat's memory of it would now be an error`);
    assert.equal(m.id, id, `"${name}" → ${m.id}, expected ${id}`);
    assert.ok(MODELS[m.id], `"${name}" resolved to ${m.id}, which is not on the menu`);
    assert.ok(m.retired?.id && m.retired?.label, `"${name}" resolved without saying it was replaced`);
    assert.notEqual(m.retired.id, m.id);
    assert.equal(resolveModel(m.retired.id).provider, m.provider, `"${name}" changed provider`);
    assert.equal(m.agentModel, id, `"${name}" would launch the agent with ${m.agentModel}`);
    assert.deepEqual(m.keys, [m.provider]);
    assert.match(retiredNote(m), new RegExp(`${m.retired.label.replace(/\./g, '\\.')} is no longer offered.*${m.label.replace(/\./g, '\\.')} is used`));
  }
  // The same family, not merely the same provider: Sol never becomes Astra, Opus never Sonnet.
  for (const id of RETIRED_IDS.filter((i) => !i.startsWith('gemini'))) {
    assert.equal(family(resolveModel(id).id), family(id), `${id} left its family`);
  }
  assert.equal(retiredNote(resolveModel('Sol')), null);
  assert.equal(retiredNote(null), null);
});

await ok('the table of older models is sound: each points at the menu, none shadows a name the menu uses', () => {
  for (const id of RETIRED_IDS) assert.ok(SUPERSEDED[id], `${id} was on the menu and is not in the table of older models`);
  const current = new Set(Object.entries(MODELS).flatMap(([id, m]) => [id, m.label, ...m.aliases]).map((s) => s.toLowerCase()));
  const seen = new Set();
  for (const [id, old] of Object.entries(SUPERSEDED)) {
    assert.ok(MODELS[old.by], `${id} points at ${old.by}, which is not on the menu`);
    assert.notEqual(MODELS[old.by].provider, 'hybrid');
    assert.equal(MODELS[id], undefined, `${id} is both offered and retired`);
    for (const name of [id, old.label, ...old.aliases].map((s) => s.toLowerCase())) {
      assert.ok(!current.has(name), `"${name}" is a name on the menu and also an older model's`);
      assert.ok(!seen.has(name), `two older models share the name "${name}"`);
      seen.add(name);
    }
  }
});

await ok('only a model that has driven a real phone carries a "verified" date', () => {
  // gpt-6-luna on 2026-10-12. Add an id here only with the run that earned it.
  const verified = Object.entries(MODELS).filter(([, m]) => m.verified).map(([id, m]) => `${id} ${m.verified}`);
  assert.deepEqual(verified, ['gpt-6-luna 2026-10-12']);
});

await ok('a key is "present" only when it is actually set', () => {
  assert.equal(providerKeyPresent('openai', { OPENAI_API_KEY: 'sk-x' }), true);
  assert.equal(providerKeyPresent('openai', { OPENAI_API_KEY: '  ' }), false);
  assert.equal(providerKeyPresent('anthropic', { OPENAI_API_KEY: 'sk-x' }), false);
  assert.equal(providerKeyPresent('nope', {}), false);
});

const dir = mkdtempSync(join(tmpdir(), 'prefs-'));
function api({ status = { ready: false, startable: true, state: 'standby', ...WHERE, message: 'standby' }, keys = ['openai', 'anthropic'] } = {}) {
  const store = createRunStore({});
  const started = []; const statusOpts = [];
  const prefs = createPrefs({ path: join(dir, `p-${Math.random().toString(36).slice(2)}.json`) });
  const a = createToolApi({ statusWaitMs: 0,
    store, prefs,
    devices: { status: async (_u, o) => { statusOpts.push(o); return status; } },
    hasProviderKey: (p) => keys.includes(p),
    startRun: (ctx) => { started.push(ctx); },
  });
  return { a, store, started, statusOpts, prefs, caller: { uid: UID, email: 'a@b.c' } };
}

await ok('no model that left the menu shows in the menu text, the tool descriptions or the tool schema', () => {
  const { a } = api();
  const served = JSON.stringify(a.definitions);
  const snapshot = readFileSync(new URL('./__snapshots__/tools.json', import.meta.url), 'utf8');
  // The name as a whole: "claude-opus-5" is not "in" claude-opus-5-6, nor "Claude Opus 5" in "Claude Opus 5.6".
  const names = (text, name) => new RegExp(`(?<![\\w.-])${name.replace(/[.\\-]/g, '\\$&')}(?![\\w-]|\\.\\d)`, 'i').test(text);
  assert.ok(names('x claude-opus-5.', 'claude-opus-5') && !names('claude-opus-5-6', 'claude-opus-5') && !names('Claude Opus 5.6', 'Claude Opus 5') && names('(gpt-6-sol)', 'gpt-6-sol'));
  for (const [id, old] of Object.entries(SUPERSEDED)) {
    for (const [where, text] of [['the menu text', modelChoices()], ['the tools as served', served], ['the tool snapshot', snapshot]]) {
      assert.ok(!names(text, id), `${id} is in ${where}`);
      assert.ok(!names(text, old.label), `"${old.label}" is in ${where}`);
    }
  }
  // …and the current ones are all there.
  for (const id of MENU) assert.ok(served.includes(`(${id})`) || served.includes(`= ${id}`), `${id} is missing from the tool descriptions`);
  const schema = a.definitions.find((t) => t.name === 'run_phone_task').inputSchema.properties.model;
  assert.equal(schema.enum, undefined, 'the model argument became an enum: a name from memory would be refused by the client before the server could answer');
});

await ok('the default is GPT-6 Luna, and a task on a standby phone is accepted without starting automation itself', async () => {
  const { a, started, statusOpts, caller } = api();
  const r = await a.call('run_phone_task', { task: 'open Settings' }, caller);
  assert.deepEqual([r.ok, r.status, r.model], [true, 'starting', 'gpt-6-luna']);
  assert.match(r.message, /GPT-6 Luna/);
  assert.equal(started[0].model.id, 'gpt-6-luna');
  assert.equal(started[0].uid, UID);
  assert.ok(statusOpts.every((o) => !o || o.start !== true), 'the tool started automation instead of leaving it to the task runner');
});

await ok('"use Sonnet for this one" changes that task only', async () => {
  const { a, started, store, caller } = api();
  const r = await a.call('run_phone_task', { task: 'open Maps', model: 'Sonnet' }, caller);
  assert.equal(r.model, 'claude-sonnet-5-6', 'a bare family name is its newest member');
  assert.equal(started[0].model.agentModel, 'claude-sonnet-5-6');
  assert.deepEqual([r.replaced_model, r.model_note], [undefined, undefined], 'a current model was reported as a replacement');
  assert.equal(started[0].model.provider, 'anthropic');
  store.finish(r.run_id, { success: true, summary: 'x' });
  const next = await a.call('run_phone_task', { task: 'open Maps again' }, caller);
  assert.equal(next.model, 'gpt-6-luna', 'a one-off choice changed the default');
});

await ok('"from now on use Sol" changes the default, per user, and shows up in the status answer', async () => {
  const { a, caller } = api();
  const set = await a.call('set_default_model', { model: 'Sol' }, caller);
  assert.deepEqual([set.ok, set.default_model], [true, 'gpt-6.2-sol']);
  assert.match(set.message, /GPT-6\.2 Sol/);
  assert.equal(set.model_note, undefined);
  assert.equal((await a.call('run_phone_task', { task: 'open Notes' }, caller)).model, 'gpt-6.2-sol');
  assert.equal((await a.call('get_phone_status', {}, caller)).default_model, 'gpt-6.2-sol');
  assert.equal((await a.call('get_phone_status', {}, { uid: 'someone-else' })).default_model, 'gpt-6-luna', 'one user\'s choice leaked to another');
});

// ─── models that are no longer offered ───────────────────────────────────────

await ok('a task that names a model no longer offered runs on the one offered in its place, and the answer says so', async () => {
  for (const [name, id] of [['Sonnet 5', 'claude-sonnet-5-6'], ['claude-sonnet-5', 'claude-sonnet-5-6'], ['gpt-6.1-sol', 'gpt-6.2-sol'], ['opus 5.5', 'claude-opus-5-6'], ['GPT-6 Astra', 'gpt-6.3-astra'], ['gemini-3.6-flash', 'gemini-helium']]) {
    const { a, started, caller } = api({ keys: ['openai', 'anthropic', 'gemini'] });
    const r = await a.call('run_phone_task', { task: 'open Maps', model: name }, caller);
    assert.deepEqual([r.ok, r.status, r.model], [true, 'starting', id], `"${name}": ${JSON.stringify(r)}`);
    assert.equal(started.length, 1);
    assert.deepEqual([started[0].model.id, started[0].model.agentModel], [id, id], `"${name}" launched the agent with ${started[0].model.agentModel}`);
    const old = started[0].model.retired;
    assert.equal(r.replaced_model, old.id);
    assert.match(r.message, new RegExp(`^Started on the phone with ${MODELS[id].label.replace(/\./g, '\\.')}: `), 'the answer does not lead with the model really used');
    for (const text of [r.message, r.model_note]) {
      assert.ok(text.includes(`${old.label} is no longer offered`) && text.includes(`${MODELS[id].label} is used in its place`), `"${name}": ${text}`);
    }
    assert.ok(!r.message.includes(' default model'), 'a model named for this task was called the default');
  }
});

await ok('a model no longer offered needs the key of the one that replaces it, and is refused in that one\'s name', async () => {
  const { a, started, caller } = api({ keys: ['openai'] });
  const r = await a.call('run_phone_task', { task: 'x', model: 'claude-sonnet-5' }, caller);
  assert.deepEqual([r.ok, r.error], [false, 'model_unavailable']);
  assert.match(r.message, /Claude Sonnet 5\.6 .*no anthropic API key/);
  assert.equal((await a.call('set_default_model', { model: 'opus 5.5' }, caller)).error, 'model_unavailable');
  assert.equal(started.length, 0);
});

await ok('"from now on use" a model no longer offered: the current one is stored, never the old id, and the answer says so', async () => {
  const { a, prefs, caller } = api();
  for (const [name, id, label, oldLabel] of [['gpt-6-sol', 'gpt-6.2-sol', 'GPT-6.2 Sol', 'GPT-6 Sol'], ['Opus 5.5', 'claude-opus-5-6', 'Claude Opus 5.6', 'Claude Opus 5.5'], ['claude-fable-5-1', 'claude-fable-5-2', 'Claude Fable 5.2', 'Claude Fable 5.1']]) {
    const set = await a.call('set_default_model', { model: name }, caller);
    assert.deepEqual([set.ok, set.default_model], [true, id], JSON.stringify(set));
    assert.ok(set.message.startsWith(`From now on I will use ${label} on your phone.`), set.message);
    assert.ok(set.message.includes(`${oldLabel} is no longer offered`) && set.model_note.includes(`${label} is used in its place`), set.message);
    assert.equal(prefs.modelFor(UID), id);
    assert.equal(prefs.resolvedFor(UID).retired, undefined, 'the retired id was what got stored');
    // The next task has nothing to explain: the stored default is a current model.
    const status = await a.call('get_phone_status', {}, caller);
    assert.deepEqual([status.default_model, status.default_model_note], [id, undefined]);
  }
});

/** A prefs file as an earlier release of this server left it: ids the menu had then. */
function storedDefaults(models, { serverDefault, keys = ['openai', 'anthropic', 'gemini'] } = {}) {
  const path = join(dir, `old-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(Object.fromEntries(Object.entries(models).map(([uid, model]) => [uid, { model }])), null, 2));
  const store = createRunStore({}); const started = [];
  const prefs = createPrefs({ path, ...(serverDefault ? { defaultModel: serverDefault } : {}) });
  const a = createToolApi({ statusWaitMs: 0, store, prefs,
    devices: { status: async () => ({ ready: false, startable: true, state: 'standby', ...WHERE, message: 'standby' }) },
    hasProviderKey: (p) => keys.includes(p),
    startRun: (ctx) => { started.push(ctx); },
  });
  return { a, store, started, prefs, path };
}

await ok('a stored default that left the menu still works: the family\'s current model runs, the answer says so, the file is not touched', async () => {
  // Every id the menu ever held, each as some user's stored default.
  const users = Object.fromEntries(RETIRED_IDS.map((id, i) => [`user-${i}`, id]));
  const { a, store, started, prefs, path } = storedDefaults(users);
  const before = readFileSync(path, 'utf8');
  for (const [uid, oldId] of Object.entries(users)) {
    const want = RETIRED[oldId];
    assert.equal(prefs.modelFor(uid), want, `stored ${oldId} → ${prefs.modelFor(uid)}`);
    const status = await a.call('get_phone_status', {}, { uid });
    assert.equal(status.default_model, want, `status for a stored ${oldId}`);
    assert.ok(status.default_model_note.includes(`${SUPERSEDED[oldId].label} is no longer offered`) && status.default_model_note.includes(`${MODELS[want].label} is used in its place`), status.default_model_note);
    const r = await a.call('run_phone_task', { task: 'open Notes' }, { uid });
    assert.deepEqual([r.ok, r.model, r.replaced_model], [true, want, oldId], `a task on a stored ${oldId}: ${JSON.stringify(r)}`);
    assert.ok(r.message.startsWith(`Started on the phone with ${MODELS[want].label}: `), r.message);
    assert.ok(r.message.includes(`Their default model ${SUPERSEDED[oldId].label} is no longer offered`), r.message);
    assert.ok(r.model_note.startsWith('The user\'s default model '), r.model_note);
    assert.equal(started.at(-1).model.agentModel, want);
    store.finish(r.run_id, { success: true, summary: 'x' });
  }
  assert.equal(readFileSync(path, 'utf8'), before, 'reading a stored default rewrote the file');
});

await ok('with an old stored default, a model named for one task wins, and choosing a new default ends the note', async () => {
  const { a, store, started, path } = storedDefaults({ [UID]: 'claude-sonnet-5', other: 'gemini-3.6-flash' });
  const caller = { uid: UID };
  const once = await a.call('run_phone_task', { task: 'open Maps', model: 'Luna' }, caller);
  assert.deepEqual([once.model, once.replaced_model, once.model_note], ['gpt-6-luna', undefined, undefined]);
  assert.ok(!once.message.includes('no longer offered'), once.message);
  store.finish(once.run_id, { success: true, summary: 'x' });
  await a.call('set_default_model', { model: 'Sonnet' }, caller);
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored[UID].model, 'claude-sonnet-5-6', 'the new default was not stored as the current id');
  assert.equal(stored.other.model, 'gemini-3.6-flash', 'another user\'s stored choice was rewritten');
  const next = await a.call('run_phone_task', { task: 'open Notes' }, caller);
  assert.deepEqual([next.model, next.replaced_model], ['claude-sonnet-5-6', undefined]);
  assert.equal(started.length, 2);
});

await ok('a stored default this server has never known falls back to the server\'s default, without a note', async () => {
  const { a, prefs } = storedDefaults({ [UID]: 'gpt-4-turbo-preview', blank: '' });
  for (const uid of [UID, 'blank', 'nobody']) {
    assert.equal(prefs.modelFor(uid), 'gpt-6-luna');
    const status = await a.call('get_phone_status', {}, { uid });
    assert.deepEqual([status.default_model, status.default_model_note], ['gpt-6-luna', undefined]);
  }
});

await ok('a server whose configured default left the menu keeps the family, and says so once for the log', async () => {
  const sol = createPrefs({ defaultModel: 'gpt-6.1-sol' });
  assert.equal(sol.serverDefault, 'gpt-6.2-sol', 'a retired CONNECTOR_DEFAULT_MODEL fell back to another family');
  assert.equal(sol.modelFor('anyone'), 'gpt-6.2-sol');
  assert.match(sol.serverDefaultNote, /gpt-6\.1-sol is no longer offered; the default is gpt-6\.2-sol/);
  assert.equal(sol.resolvedFor('anyone').retired, undefined, 'every task would carry a note about the server\'s own setting');
  assert.equal(createPrefs({ defaultModel: 'claude-sonnet-5-5' }).serverDefault, 'claude-sonnet-5-6');
  assert.equal(createPrefs({ defaultModel: 'gemini-3.6-flash' }).serverDefault, 'gemini-helium');
  const cur = createPrefs({ defaultModel: 'gpt-6-luna' });
  assert.deepEqual([cur.serverDefault, cur.serverDefaultNote], ['gpt-6-luna', null]);
  const unset = createPrefs({});
  assert.deepEqual([unset.serverDefault, unset.serverDefaultNote], ['gpt-6-luna', null]);
  const typo = createPrefs({ defaultModel: 'gpt-9000' });
  assert.equal(typo.serverDefault, 'gpt-6-luna');
  assert.match(typo.serverDefaultNote, /"gpt-9000" is not a model this server knows; the default is gpt-6-luna/);
  // A stored choice still beats the server's default, old or not.
  const { prefs } = storedDefaults({ [UID]: 'claude-opus-5' }, { serverDefault: 'gpt-6.1-sol' });
  assert.deepEqual([prefs.modelFor(UID), prefs.modelFor('someone-else')], ['claude-opus-5-6', 'gpt-6.2-sol']);
});

await ok('an unknown model, or one with no key on the server, is refused BEFORE the phone is touched', async () => {
  const { a, started, statusOpts, caller } = api({ keys: ['openai'] });
  const typo = await a.call('run_phone_task', { task: 'x', model: 'lunar-9' }, caller);
  assert.equal(typo.error, 'unknown_model');
  assert.match(typo.message, /GPT-6 Luna/);
  const nokey = await a.call('run_phone_task', { task: 'x', model: 'sonnet' }, caller);
  assert.equal(nokey.error, 'model_unavailable');
  assert.match(nokey.message, /anthropic/);
  assert.equal((await a.call('set_default_model', { model: 'sonnet' }, caller)).error, 'model_unavailable');
  assert.equal(started.length, 0);
  assert.equal(statusOpts.length, 0, 'the phone was probed for a task that could never run');
});

await ok('a phone that cannot start is refused with its own message', async () => {
  const { a, started, caller } = api({ status: { ready: false, state: 'needs_wifi', message: 'Your phone is on cellular and automation is not running…' } });
  const r = await a.call('run_phone_task', { task: 'x' }, caller);
  assert.deepEqual([r.ok, r.error], [false, 'needs_wifi']);
  assert.equal(started.length, 0);
});

await ok('the tool list offers set_default_model and a model argument only where they exist', () => {
  const { a } = api();
  assert.ok(a.definitions.some((t) => t.name === 'set_default_model'));
  assert.ok(a.definitions.find((t) => t.name === 'run_phone_task').inputSchema.properties.model);
  const plain = createToolApi({ statusWaitMs: 0, store: createRunStore({}), devices: { status: async () => ({}) }, startRun: () => {} });
  assert.equal(plain.definitions.some((t) => t.name === 'set_default_model'), false);
});

await ok('the agent is launched with the chosen model, or with none to use its own default', () => {
  const base = { agentPath: '/a/agent.mjs', task: 't', driverHost: '1.2.3.4', runId: 'r1' };
  const withModel = buildAgentArgs({ ...base, provider: 'openai', model: 'gpt-6-luna' });
  assert.equal(withModel[withModel.indexOf('--model') + 1], 'gpt-6-luna');
  assert.equal(withModel[withModel.indexOf('--provider') + 1], 'openai');
  assert.equal(buildAgentArgs(base).includes('--model'), false);
});

// ─── the hybrids: "Jev" and "Decisions" ──────────────────────────────────────

await ok('"Jev" and "Decisions" are the sticky hybrids, each naming the keys it needs', () => {
  const jev = resolveModel('Jev'); const dec = resolveModel('decisions');
  assert.deepEqual([jev.id, jev.provider, jev.agentModel], ['hybrid-jev', 'hybrid', 'typesafe:jev-latest+openai:gpt-6-luna']);
  assert.deepEqual([dec.id, dec.provider, dec.agentModel], ['hybrid-decisions', 'hybrid', 'openai-decisions:gpt-6-luna+openai:gpt-6-luna']);
  assert.deepEqual(jev.agentArgs, ['--escalation-mode', 'sticky']);
  assert.deepEqual(dec.agentArgs, ['--escalation-mode', 'sticky']);
  assert.deepEqual(jev.keys, ['openai', 'typesafe']);
  assert.deepEqual(dec.keys, ['openai']);
  assert.equal(resolveModel('Jev hybrid').id, 'hybrid-jev');
  assert.equal(resolveModel('hybrid-decisions').id, 'hybrid-decisions');
});

await ok('an ordinary model is unchanged: its id is the agent\'s model, no extra flags, its own key', () => {
  const luna = resolveModel('Luna');
  assert.deepEqual([luna.agentModel, luna.agentArgs, luna.keys], ['gpt-6-luna', [], ['openai']]);
  assert.equal(missingProviderKey(luna, (p) => p === 'openai'), null);
});

await ok('a hybrid with one of its two keys missing is refused, naming the missing one', async () => {
  const jev = resolveModel('jev');
  assert.equal(missingProviderKey(jev, (p) => p === 'openai'), 'typesafe');
  assert.equal(missingProviderKey(jev, (p) => p === 'typesafe'), 'openai');
  assert.equal(missingProviderKey(jev, () => true), null);
  assert.equal(providerKeyPresent('typesafe', { TYPESAFE_API_KEY: 'k' }), true);
  const { a, started, statusOpts, caller } = api({ keys: ['openai'] });
  const r = await a.call('run_phone_task', { task: 'x', model: 'Jev' }, caller);
  assert.deepEqual([r.ok, r.error], [false, 'model_unavailable']);
  assert.match(r.message, /Jev hybrid .*no typesafe API key/);
  assert.equal((await a.call('set_default_model', { model: 'jev' }, caller)).error, 'model_unavailable');
  assert.equal(started.length, 0);
  assert.equal(statusOpts.length, 0, 'the phone was probed for a task that could never run');
});

await ok('"switch to Jev" sets the default; "use Decisions for this one" changes that task only', async () => {
  const { a, started, store, caller } = api({ keys: ['openai', 'typesafe'] });
  const set = await a.call('set_default_model', { model: 'Jev' }, caller);
  assert.deepEqual([set.ok, set.default_model], [true, 'hybrid-jev']);
  assert.match(set.message, /Jev hybrid/);
  const r = await a.call('run_phone_task', { task: 'open Notes' }, caller);
  assert.equal(r.model, 'hybrid-jev');
  assert.equal(started[0].model.agentModel, 'typesafe:jev-latest+openai:gpt-6-luna');
  store.finish(r.run_id, { success: true, summary: 'x' });
  const once = await a.call('run_phone_task', { task: 'open Maps', model: 'Decisions' }, caller);
  assert.equal(once.model, 'hybrid-decisions');
  store.finish(once.run_id, { success: true, summary: 'x' });
  assert.equal((await a.call('run_phone_task', { task: 'open Mail' }, caller)).model, 'hybrid-jev', 'a one-off choice changed the default');
});

await ok('the tool descriptions list both hybrids and say what "Jev" and "Decisions" mean', () => {
  const { a } = api();
  const text = a.definitions.find((t) => t.name === 'run_phone_task').inputSchema.properties.model.description;
  assert.match(text, /Jev hybrid = hybrid-jev/);
  assert.match(text, /Decisions hybrid = hybrid-decisions/);
  assert.match(text, /"Jev" and "Decisions" are hybrids/);
  for (const d of [text, a.definitions.find((t) => t.name === 'set_default_model').description]) {
    assert.match(d, /A family name on its own .* means the newest model of that family/);
    assert.match(d, /If the user names an older version of a model listed here, pass that as they said it too: a version this server used to offer runs on the listed model in its place, and the result says so\./);
  }
});

await ok('CONNECTOR_WEB_SEARCH=on-demand reaches the agent as --web-search on-demand, and nothing else does', () => {
  assert.deepEqual(webSearchArgs({}), []);
  assert.deepEqual(webSearchArgs({ CONNECTOR_WEB_SEARCH: '' }), []);
  assert.deepEqual(webSearchArgs({ CONNECTOR_WEB_SEARCH: 'built-in' }), []);
  assert.deepEqual(webSearchArgs({ CONNECTOR_WEB_SEARCH: 'yes' }), []);            // a typo must not break every task
  assert.deepEqual(webSearchArgs({ CONNECTOR_WEB_SEARCH: ' On-Demand ' }), ['--web-search', 'on-demand']);
  for (const name of ['Luna', 'Decisions', 'Opus']) {
    const m = resolveModel(name);
    const spawned = [];
    const fakeProc = new EventEmitter(); fakeProc.stdout = new EventEmitter(); fakeProc.stderr = new EventEmitter(); fakeProc.pid = 1;
    const store = createRunStore({});
    const run = store.create({ uid: UID, task: 'open Settings', maxSteps: 25 });
    const { tmpDir } = startAgentProcess({
      run, store, repoRoot: '/repo', driverHost: '100.1.2.3', provider: m.provider, model: m.agentModel,
      extraArgs: [...m.agentArgs, ...webSearchArgs({ CONNECTOR_WEB_SEARCH: 'on-demand' })],
      spawnFn: (cmd, args) => { spawned.push(args); return fakeProc; }, env: {},
    });
    rmSync(tmpDir, { recursive: true, force: true });
    // The agent's own parser accepts what the server sends, for every kind of model.
    const parsed = parseAgentArgs(spawned[0].slice(1));
    assert.ok(!parsed.error, parsed.error?.message);
    assert.equal(parsed.config.webSearchMode, 'on-demand');
  }
});

await ok('a hybrid run spawns the agent with the hybrid spec and sticky escalation, and the agent accepts it', () => {
  for (const name of ['Jev', 'Decisions']) {
    const m = resolveModel(name);
    const spawned = [];
    const fakeProc = new EventEmitter(); fakeProc.stdout = new EventEmitter(); fakeProc.stderr = new EventEmitter(); fakeProc.pid = 1;
    const store = createRunStore({});
    const run = store.create({ uid: UID, task: 'open Settings', maxSteps: 25 });
    const { tmpDir } = startAgentProcess({
      run, store, repoRoot: '/repo', driverHost: '100.1.2.3', provider: m.provider, model: m.agentModel, extraArgs: m.agentArgs,
      spawnFn: (cmd, args) => { spawned.push(args); return fakeProc; }, env: {},
    });
    rmSync(tmpDir, { recursive: true, force: true });
    const args = spawned[0];
    assert.equal(args[args.indexOf('--provider') + 1], 'hybrid');
    assert.equal(args[args.indexOf('--model') + 1], m.agentModel);
    assert.equal(args[args.indexOf('--escalation-mode') + 1], 'sticky');
    // The agent's own parser, on exactly that argv: what the server sends is what the agent runs.
    const parsed = parseAgentArgs(args.slice(1));
    assert.ok(!parsed.error, parsed.error?.message);
    assert.deepEqual([parsed.config.provider, parsed.config.model, parsed.config.escalationMode, parsed.config.driverHost], ['hybrid', m.agentModel, 'sticky', '100.1.2.3']);
  }
});

// ─── the agent's log, into the server's log ──────────────────────────────────

await ok('the line splitter gives whole lines, however the stream is chunked, and flushes the last one', () => {
  const got = [];
  const sp = createLineSplitter((l) => got.push(l));
  sp.feed('[model] tap_2: Tap "Ad'); sp.feed('d" (p=0.99)\r\n[tool] tap('); sp.feed('{"x":1})\n\n--- Step 2/25 ---\n[outc'); sp.end();
  assert.deepEqual(got, ['[model] tap_2: Tap "Add" (p=0.99)', '[tool] tap({"x":1})', '', '--- Step 2/25 ---', '[outc']);
  sp.end();
  assert.equal(got.length, 5, 'end() flushed twice');
});

await ok('a journal line is tagged with its run and cut at 400 characters', () => {
  assert.equal(agentLogLine('run_x', '[tool] openApp({"appName":"Instagram"})'), 'run run_x | [tool] openApp({"appName":"Instagram"})');
  const long = agentLogLine('run_x', 'a'.repeat(1000));
  assert.equal(long, `run run_x | ${'a'.repeat(400)}…`);
});

await ok('onLog gets the agent\'s standard error line by line, never its events, including a last unterminated line', () => {
  const lines = [];
  const proc = new EventEmitter(); proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.pid = 1;
  const store = createRunStore({});
  const run = store.create({ uid: UID, task: 'open Instagram', maxSteps: 25 });
  startAgentProcess({ run, store, repoRoot: '/repo', driverHost: '100.1.2.3', spawnFn: () => proc, env: {}, onLog: (l) => lines.push(l) });
  proc.stdout.emit('data', '@agent-event {"type":"step","step":1,"total":25}\n');
  proc.stderr.emit('data', '\n--- Step 1/25 ---\n[model] open_instagram: Open the Instagram app (p=1, confidence 1)\n[tool] openApp({"appNa');
  proc.stderr.emit('data', 'me":"Instagram"})\n[hybrid] → LLM: the decision model chose "done" (p=0.4)');
  proc.emit('close', 0);
  assert.deepEqual(lines, ['--- Step 1/25 ---', '[model] open_instagram: Open the Instagram app (p=1, confidence 1)', '[tool] openApp({"appName":"Instagram"})', '[hybrid] → LLM: the decision model chose "done" (p=0.4)']);
  assert.ok(!lines.some((l) => l.includes('@agent-event')), 'an event line was logged as text');
  assert.equal(store._raw(run.id).step, 1, 'events no longer reach the run record');
});

await ok('without onLog nothing changes: events still update the run', () => {
  const proc = new EventEmitter(); proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.pid = 1;
  const store = createRunStore({});
  const run = store.create({ uid: UID, task: 't', maxSteps: 25 });
  startAgentProcess({ run, store, repoRoot: '/repo', driverHost: '100.1.2.3', spawnFn: () => proc, env: {} });
  proc.stderr.emit('data', '[model] x\n');
  proc.stdout.emit('data', '@agent-event {"type":"step","step":3,"total":25}\n');
  assert.equal(store._raw(run.id).step, 3);
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} task-runner assertions passed`);
// A mutated or broken runner can leave a watch loop spinning; do not let that
// keep the process (and CI) alive after the verdict is in.
process.exit(process.exitCode || 0);
