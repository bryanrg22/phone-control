#!/usr/bin/env node
// agent.mjs — operate the iPhone until a task is done. See README.md in this directory.
//
//   node agent/agent.mjs "<task>" --provider anthropic --model claude-opus-5-6 --driver-host 100.64.0.11
//
// This file only wires the parts together and turns the outcome into events
// and an exit code; the loop itself is loop.mjs.

import 'dotenv/config';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseAgentArgs, helpText } from './cli-args.mjs';
import { createProtocol } from './protocol.mjs';
import { HOLD_ABANDONED, createDevice, installedApps, keyboardCandidates } from './device.mjs';
import { createModel, createDecider, isDecisionProvider, parseHybridModel, HYBRID_PROVIDER, KEY_ENV } from './providers/index.mjs';
import { toolDefinitions, createToolRunner } from './tools.mjs';
import { systemPrompt } from './prompt.mjs';
import { createContext } from './context.mjs';
import { createStuckDetector, createProgressMonitor } from './stuck.mjs';
import { createRecorder, parseTraceparent } from './record.mjs';
import { runLoop } from './loop.mjs';
import { runDecisionLoop } from './decision/loop.mjs';
import { INSTRUCTIONS as DECISION_INSTRUCTIONS } from './decision/question.mjs';
import { STICKY_MAX } from './decision/escalate.mjs';
import { releaseOf, commitOf } from '../server/src/version.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXIT = { completed: 0, failed: 1, step_budget: 1, no_progress: 1, stopped: 1, errored: 42, device_lost: 43 };
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

const parsed = parseAgentArgs(process.argv.slice(2));
if (parsed.help) { console.log(helpText()); process.exit(0); }
if (parsed.error) { console.error(parsed.error.message); process.exit(parsed.error.exitCode); }
const cfg = parsed.config;

const protocol = createProtocol({ askUserTimeoutSec: cfg.askUserTimeoutSec });
const { emit, log } = protocol;
// Hybrid: a decision model (the chooser) and an LLM, each with its own key.
const hybrid = cfg.provider === HYBRID_PROVIDER ? parseHybridModel(cfg.model) : null;
const keyFor = (provider) => {
  const key = process.env[KEY_ENV[provider]];
  if (!key) { log(`ERROR: set ${KEY_ENV[provider]} for --provider ${cfg.provider}`); process.exit(1); }
  return key;
};
const apiKey = hybrid ? null : keyFor(cfg.provider);
const hybridKeys = hybrid ? { chooser: keyFor(hybrid.chooser.provider), llm: keyFor(hybrid.llm.provider) } : null;

// ─── the phone ───
// A real phone's own app list, read by the server over the tunnel and handed over.
let phoneApps = null;
if (process.env.AGENT_PHONE_APPS) { try { phoneApps = JSON.parse(process.env.AGENT_PHONE_APPS); } catch { log('[setup] AGENT_PHONE_APPS is not JSON: using the built-in app names'); } }
const { apps, source: appsSource, fromPhone } = await installedApps({ simulatorUdid: cfg.simulator, phoneApps });
// Requests to the phone made before the record exists are held, then filed with it.
let deviceCallSink = null;
const earlyDeviceCalls = [];
const device = createDevice({
  // The server names a file; while it exists the agent keeps the phone still (see createDevice).
  holdFile: process.env.AGENT_HOLD_FILE || null,
  ...(Number(process.env.AGENT_HOLD_MAX_MS) > 0 ? { holdMaxMs: Number(process.env.AGENT_HOLD_MAX_MS) } : {}),
  onHold: (what, ms) => {
    if (what === 'held') return log('[hold] nobody is following the task in the chat: keeping the phone still');
    if (what === 'released') return log(`[hold] released after ${(ms / 1000).toFixed(1)} s`);
    // Held for far longer than the server lets a task go unfollowed: the server is gone. End here, with the phone as it is.
    log(`[hold] nobody came back in ${Math.round(ms / 60000)} min: ending`);
    finish({ status: 'stopped', reason: HOLD_ABANDONED });
    process.exit(EXIT.stopped);
  },
  host: cfg.driverHost, port: cfg.driverPort, knownApps: fromPhone ? keyboardCandidates(apps, cfg.task) : Object.values(apps), onCall: (c) => (deviceCallSink ? deviceCallSink(c) : earlyDeviceCalls.push(c)) });
let screenInfo;
try { screenInfo = await device.info(); } catch (e) {
  const detail = `the runner on the phone is not answering at ${device.address}: ${e.message}`;
  log(`[setup] ${detail}`);
  // Leave a record even so. An agent that ended here used to leave nothing of its own, and the
  // task's record could only say "the agent was started but left no record" (run_mxy8dstg07, 2026-12-22).
  try {
    const at = commitOf(REPO);
    const early = createRecorder({
      dir: cfg.traceDir, parent: parseTraceparent(process.env.TRACEPARENT),
      manifest: {
        task: cfg.task, run_id: cfg.runId, provider: cfg.provider, model: cfg.model,
        agent: { release: releaseOf(REPO), commit: at.commit, dirty: at.dirty },
        settings: { max_steps: cfg.maxSteps },
        device: { address: device.address, simulator: cfg.simulator, screen: null, apps: Object.keys(apps).length, apps_source: appsSource, app_names: Object.keys(apps) },
        node: process.version,
      },
    });
    for (const c of earlyDeviceCalls.splice(0)) early.deviceCall(c);
    early.finish({ status: 'device_lost', reason: detail, steps: 0 });
  } catch (err) { log(`[setup] no record could be written: ${err.message}`); }
  log(`[outcome] device_lost: ${detail}`);
  emit('infra', { detail });
  process.exit(EXIT.device_lost);
}
log(`[setup] runner ${device.address} · screen ${screenInfo.widthPoints}x${screenInfo.heightPoints} pt · ${Object.keys(apps).length} apps (${appsSource})`);

// ─── the model, the tools, the prompt ───
// Three modes: an LLM converses with the tools (loop.mjs); a decision model
// picks one of the actions the harness enumerates from the screen (decision/);
// hybrid: the decision model picks, and hands some steps to an LLM (decision/escalate.mjs).
const decision = isDecisionProvider(cfg.provider) || !!hybrid;
const llmSpec = hybrid ? hybrid.llm : (decision ? null : { provider: cfg.provider, model: cfg.model });
// Web search, for the LLM only: the provider's own for Anthropic and OpenAI, Brave for Gemini; none with --no-web-search.
// --web-search on-demand (OpenAI): its built-in tool adds about 4,300 tokens and 0.3-0.5 s to every request,
// so the model gets a small tool of ours and the built-in one is asked only when that is called.
const searchOnDemand = !!llmSpec && cfg.webSearch && cfg.webSearchMode === 'on-demand' && llmSpec.provider === 'openai';
const nativeSearch = !!llmSpec && cfg.webSearch && llmSpec.provider !== 'gemini' && !searchOnDemand;
const model = hybrid
  ? createDecider({ provider: hybrid.chooser.provider, model: hybrid.chooser.model, apiKey: hybridKeys.chooser, log })
  : decision
    ? createDecider({ provider: cfg.provider, model: cfg.model, apiKey, log })
    : createModel({ provider: cfg.provider, model: cfg.model, apiKey, temperature: cfg.temperature, effort: cfg.effort, nativeWebSearch: nativeSearch, log });
const llmModel = hybrid ? createModel({ provider: hybrid.llm.provider, model: hybrid.llm.model, apiKey: hybridKeys.llm, effort: cfg.effort, nativeWebSearch: nativeSearch, log }) : null;
const sticky = !!hybrid && cfg.escalationMode === 'sticky';
const toolDefs = toolDefinitions({ apps, braveSearch: !!llmSpec && cfg.webSearch && llmSpec.provider === 'gemini', searchOnDemand, handBack: sticky });
const llmSystem = llmSpec ? systemPrompt({ apps: Object.keys(apps), searchTool: !cfg.webSearch ? null : nativeSearch ? 'web_search' : 'webSearch' }) : null;
const system = decision && !hybrid ? DECISION_INSTRUCTIONS : llmSystem;
const context = createContext({ system });
const state = { keyboardUp: false, screen: () => screenInfo };
// One search, as a model request of its own in the task's record: its time and tokens are part of the task.
async function searchOnce(query) {
  const m = llmModel || model;
  const start = Date.now();
  const call = { step: null, start, provider: m.provider, requestModel: m.model, messages: [{ role: 'user', content: String(query) }], tools: [{ type: 'web_search' }] };
  try {
    const r = await m.search(query);
    recorder.modelCall({ ...call, end: Date.now(), result: r.result });
    return r;
  } catch (e) {
    recorder.modelCall({ ...call, end: Date.now(), error: e });
    throw e;
  }
}
const runTool = createToolRunner({ device, apps, screen: () => state.screen(), protocol, state, search: searchOnDemand ? searchOnce : null });

// ─── the record ───
const commit = commitOf(REPO);
const recorder = createRecorder({
  dir: cfg.traceDir,
  // Started by the server, this run is part of the task's trace (server/src/run-record.mjs).
  parent: parseTraceparent(process.env.TRACEPARENT),
  manifest: {
    task: cfg.task, run_id: cfg.runId, provider: cfg.provider, model: cfg.model,
    agent: { release: releaseOf(REPO), commit: commit.commit, dirty: commit.dirty },
    settings: {
      mode: hybrid ? 'hybrid' : (decision ? 'decision' : 'llm'), max_steps: cfg.maxSteps, askuser_timeout_s: cfg.askUserTimeoutSec, no_progress_abort: cfg.noProgressAbort, temperature: cfg.temperature, reasoning: cfg.effort ?? 'provider default', web_search: cfg.webSearch, web_search_mode: !llmSpec || !cfg.webSearch ? 'off' : searchOnDemand ? 'on-demand' : nativeSearch ? 'built-in' : 'brave', image_width: 768,
      // The decision APIs are previews whose formats may change: what was used is recorded.
      ...(decision ? { decision: { ...model.api, screenshot_sent: false, instructions_sha256: sha(DECISION_INSTRUCTIONS) } } : {}),
      ...(hybrid ? { hybrid: { chooser: hybrid.chooser, llm: hybrid.llm, escalation_threshold: cfg.escalationThreshold, escalation_mode: cfg.escalationMode, ...(sticky ? { sticky_max: STICKY_MAX } : {}), escalation: 'conclusion, free_text, irreversible (a tap that pays, orders, deletes or sends; an LLM tap that pays, orders or deletes is held until the user confirms), low_confidence (below the threshold), stuck (3 unchanged screens), final' } } : {}),
    },
    prompt_sha256: system ? sha(system) : null, tools_sha256: sha(JSON.stringify(toolDefs)),
    device: { address: device.address, simulator: cfg.simulator, screen: screenInfo, apps: Object.keys(apps).length, apps_source: appsSource, app_names: Object.keys(apps) },
    node: process.version,
  },
});
deviceCallSink = (c) => recorder.deviceCall(c);
for (const c of earlyDeviceCalls.splice(0)) recorder.deviceCall(c);

// A first-launch "Would Like to Send You Notifications" alert, answered Allow
// without spending a step, unless the task is about permissions. Kept as the
// product behaved before the restructure; whether an agent should grant this
// on its own is an open product decision.
let notificationsHandled = false;
/** @param {string} hierarchy  the element tree the look just read. @returns {Promise<boolean>} whether a prompt was answered */
async function autoAllowNotifications(step, hierarchy) {
  if (notificationsHandled || step > 4 || /notif|permission|\ballow\b|\bdeny\b|don.?t\s*allow/i.test(cfg.task)) return false;
  let root;
  try { root = JSON.parse(hierarchy); } catch { return false; }
  let alert = false; let allow = null;
  (function walk(n) {
    if (!n) return;
    if (/Would Like to Send You Notifications/i.test(n.label || n.title || '')) alert = true;
    if (!allow && (n.label === 'Allow' || n.title === 'Allow') && n.frame) allow = n;
    for (const c of n.children || []) walk(c);
  })(root?.axElement || root);
  if (!alert || !allow) return false;
  await device.tap(Math.round(allow.frame.X + allow.frame.Width / 2), Math.round(allow.frame.Y + allow.frame.Height / 2)).catch(() => {});
  notificationsHandled = true;
  log('[setup] a notifications permission prompt was answered Allow');
  recorder.note('A notifications permission prompt was answered Allow by the agent, without a model step.');
  await new Promise((r) => { setTimeout(r, 350); });   // the alert's dismissal, before the screen is read again
  return true;
}

// A stop from the server arrives as SIGTERM: keep the record.
let finished = false;
function finish(outcome) {
  if (finished) return;
  finished = true;
  recorder.finish(outcome);
  if (outcome.status === 'completed') emit('done', { summary: outcome.summary });
  else if (outcome.status === 'device_lost') emit('infra', { detail: outcome.reason });
  else if (outcome.status !== 'errored' && outcome.status !== 'stopped') emit('failed', { reason: outcome.reason });
  log(`[outcome] ${outcome.status}${outcome.summary || outcome.reason ? `: ${outcome.summary || outcome.reason}` : ''}`);
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { finish({ status: 'stopped', reason: `stopped (${sig})` }); process.exit(EXIT.stopped); });

const progress = createProgressMonitor({ abortAfter: cfg.noProgressAbort });
const outcome = decision
  ? await runDecisionLoop({
    task: cfg.task, maxSteps: cfg.maxSteps, decider: model, device, runTool, apps: Object.keys(apps), protocol, recorder, progress, state, autoAllowNotifications,
    llm: hybrid ? { model: llmModel, context, toolDefs, threshold: cfg.escalationThreshold, sticky } : null,
  })
  : await runLoop({
    task: cfg.task, maxSteps: cfg.maxSteps, model, device, runTool, toolDefs, context, protocol, recorder, state,
    stuck: createStuckDetector(), progress, autoAllowNotifications,
  });
finish(outcome);
process.exit(EXIT[outcome.status] ?? 1);
