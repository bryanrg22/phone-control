// whole-task.mjs — one task through the REAL server pieces and the REAL agent process.
//
// Real: the run store, the tool API a chat calls, the task runner, the agent
// launcher, the agent itself (agent/agent.mjs as a child process) and the run
// records. Scripted: the phone (agent/test/rig/fake-runner.mjs), the model API
// (fake-model.mjs), and the supervisor's readings. The "chat" is a loop that
// checks status the way an assistant does.
//
// So a test of a record is a test of what a real task leaves behind.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunStore } from '../../src/runs.mjs';
import { createRunRecords } from '../../src/run-record.mjs';
import { createTaskRunner } from '../../src/task-runner.mjs';
import { createPhoneApps } from '../../src/phone-apps.mjs';
import { createToolApi } from '../../src/tool-api.mjs';
import { createMcpHandler } from '../../src/mcp.mjs';
import { startAgentProcess } from '../../src/agent-runner.mjs';
import { startFakeRunner, tree, el } from '../../../agent/test/rig/fake-runner.mjs';
import { startFakeModel } from '../../../agent/test/rig/fake-model.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const CALLER = { uid: 'u1', email: 'owner@example.com', platform: 'claude', linkId: 'link_1' };

/**
 * @param {object} o
 * @param {object[]|((ctx) => object[])} o.script   the model's replies (fake-model.mjs); a function is given { runner, agent() }
 * @param {(state) => object} [o.screen]   the phone's screen (fake-runner.mjs)
 * @param {string|null} [o.root]           where records go; null = records off; default a new temp folder
 * @param {string} [o.task]
 * @param {(ctx) => void} [o.onAgent]      called with { proc, runner, model } when the agent has started
 * @param {object|null} [o.phoneApps]     what the phone lists as installed, { name: bundle id }; null: it cannot be read; left out: the server keeps no list
 * @param {boolean} [o.poll]               false: the chat never checks status (it walked away)
 * @param {object} [o.agentEnv]            extra environment for the agent process
 * @param {(ctx) => Promise<void>} [o.chat] plays the chat in place of the status-checking loop: given { api, mcp, runId, store, runner, model, agent(), sleep }
 * @param {object} [o.limits]              task-runner limits
 * @param {object} [o.supervisor]          overrides for the scripted supervisor
 * @param {(opts) => object} [o.phone]     what the phone's status reads as when a start is asked for (default: ready)
 * @param {number} [o.maxSteps]
 * @returns everything a test needs: { root, runId, dir, view, runner, model, statusOpts, cleanup }
 */
export async function wholeTask({ script, screen = () => tree(el('Home')), root, task = 'Set an alarm for 6:45', onAgent = null, poll = true, chat = null, agentEnv = {}, phoneApps = undefined, limits = {}, supervisor = {}, phone = null, maxSteps = 10, versionInfo = () => ({ release: '0.0.0-test', commit: 'abc123', server: 's', agent: 'a', device: 'd', stale: false }) }) {
  const made = root === undefined;
  if (made) root = join(mkdtempSync(join(tmpdir(), 'run-records-')), 'runs');
  const state = mkdtempSync(join(tmpdir(), 'whole-task-state-'));
  const runner = await startFakeRunner({ screen });
  let agentProc = null;
  const model = await startFakeModel(typeof script === 'function' ? script({ runner, agent: () => agentProc }) : script);
  const logs = [];
  const log = (m) => logs.push(m);
  const records = createRunRecords({ root, log, versionInfo });
  const store = createRunStore({ onChange: records.sync });
  const statusOpts = [];
  const where = { address: '127.0.0.1', udid: 'UDID-TEST' };
  const devices = {
    status: async (_uid, opts) => { statusOpts.push(opts); return opts?.start ? { ...where, ...(phone ? phone(opts) : { ready: true, state: 'ready', message: 'The phone is connected and ready.' }) } : { ready: false, startable: true, state: 'standby', ...where, message: 'A task can start.' }; },
    resolve: () => ({ state: 'enrolled', ...where }),
  };
  const sup = {
    inspect: async () => ({ runnerHealthy: true, phoneNet: 'wifi' }),
    screenState: async () => ({ locked: false }),
    prepareScreen: async () => ({ bannerFound: false }),
    launchApp: async () => ({ launched: true, foreground: 'com.anthropic.claude' }),
    cancelArm: async () => false,
    suspend: async () => ({ ok: true }),
    ...supervisor,
  };
  const env = {
    // A bare PATH: nothing here can reach a real device.
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: state, PHONE_CONTROL_STATE_DIR: state,
    // Key-shaped (not a key), so the records' scrubbing is exercised.
    ANTHROPIC_API_KEY: `sk-ant-api03-${'TESTKEY0'.repeat(8)}`, ANTHROPIC_BASE_URL: model.url,
    ...agentEnv,
  };
  const startAgent = ({ run, record, apps = null }) => {
    const started = startAgentProcess({ run, store, repoRoot: REPO, driverHost: '127.0.0.1', driverPort: runner.port, provider: 'anthropic', model: 'claude-test-model', env, record, deferDeviceLost: true, phoneApps: apps, onLog: (line) => log(`agent | ${line}`) });
    agentProc = started.proc;
    if (onAgent) onAgent({ proc: started.proc, runner, model, store, run });
    return started;
  };
  const taskRunner = createTaskRunner({ store, devices, supervisor: sup, startAgent, log, records, returnApp: 'com.anthropic.claude',
    // The real list keeper over a scripted phone: phoneApps is what the phone lists (null: it cannot be read).
    ...(phoneApps === undefined ? {} : { phoneApps: createPhoneApps({ listApps: async () => (phoneApps ? { apps: phoneApps } : { apps: null, error: 'no live tunnel to the phone' }), log }) }), limits: { watchEveryMs: 300, clientCheckMs: 100, ...limits } });
  let whole = null;
  const api = createToolApi({ store, devices, log, records, statusWaitMs: 150, startRun: (ctx) => { whole = taskRunner.start({ ...ctx, model: { id: 'claude-test-model', label: 'Test model' } }); } });

  const started = await api.call('run_phone_task', { task, max_steps: maxSteps }, CALLER);
  const runId = started.run_id;
  let view = null;
  let chatError = null;
  if (chat) {
    // A chat script that throws (a failed assertion) must not leave the task, and its agent, running.
    try { await chat({ api, mcp: createMcpHandler({ api }), runId, store, runner, model, agent: () => agentProc, sleep }); } catch (e) { chatError = e; store.stop(runId, CALLER.uid); }
  } else if (poll) {
    for (let i = 0; i < 400; i++) {
      view = await api.call('get_run_status', { run_id: runId }, CALLER);
      if (['completed', 'failed', 'stopped'].includes(view.status)) break;
      await sleep(20);
    }
  }
  await whole;                       // the clean-up too
  if (!view || !['completed', 'failed', 'stopped'].includes(view.status)) view = store.get(runId, CALLER.uid);
  await runner.close().catch(() => {}); await model.close();
  rmSync(state, { recursive: true, force: true });
  if (chatError) { if (made) rmSync(dirname(root), { recursive: true, force: true }); throw chatError; }
  return {
    root, runId, dir: root ? join(root, runId) : null, view, runner, model, statusOpts, logs, api, store, records,
    cleanup() { if (made) rmSync(dirname(root), { recursive: true, force: true }); },
  };
}
