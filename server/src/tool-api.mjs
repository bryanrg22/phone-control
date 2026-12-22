// tool-api.mjs — the tools an LLM calls, independent of how they are framed.
//
// One core, three framings: MCP (Claude custom connector / ChatGPT plugin),
// REST (OpenAPI — Siri Shortcuts, Action Button, a desktop GPT Action), and
// direct import (tests). Nothing here knows about HTTP.
//
// The shape is forced by two platform facts:
//
//   • a tool call cannot block for the length of a phone task
//         → run_phone_task returns a handle immediately; the model polls.
//   • MCP elicitation is unsupported in Claude.ai (claude-ai-mcp#153 open)
//         → the server cannot ask the user anything. A question comes back as
//           DATA on get_run_status, the model asks it in the chat, and the
//           answer returns through answer_question.
//
// The tool DESCRIPTIONS are load-bearing: they are the only place the model
// learns that protocol. They are written for a model that will read them once,
// mid-conversation, and must not need a manual.
//
// Annotations (title + readOnlyHint/destructiveHint) are required by BOTH
// directories, so they are part of the definition, not decoration.

import { resolveModel, retiredNote, modelChoices, missingProviderKey, MODELS } from './models.mjs';

// When the menu held several models of a family (GPT-6.1 Sol, GPT-6 Sol,
// GPT-5.6 Sol), assistants without the first sentence asked "which Sol?"
// instead of acting on "from now on use Sol" (connector evals, 2026-10-15:
// Claude Fable 5.1 and Sonnet 5.5 asked; GPT-6 Luna picked the older GPT-6 Sol).
// The menu now offers one model per family, and the sentence stays: people
// still say the bare name. The second sentence is for a version remembered
// from an older menu (models.mjs, SUPERSEDED): it is accepted, so the assistant
// should pass it, not refuse it for not being among the choices. It names no
// older model, so none is advertised. (A version this server never offered is
// still answered with unknown_model and the list, as any unknown name is.)
const BARE_NAMES = 'A family name on its own ("Sol", "Sonnet", "Opus") means the newest model of that family: pass the name as the user said it, and do not ask which one. '
  + 'If the user names an older version of a model listed here, pass that as they said it too: a version this server used to offer runs on the listed model in its place, and the result says so. '
  + '"Jev" and "Decisions" are hybrids: a fast decision model chooses most steps and GPT-6 Luna takes the hard ones.';

// A task is a brief for an agent that sees nothing of the chat. It was capped
// at 500 characters with "say the goal in one sentence": Claude Opus 5.6 writes
// a complete brief of 600-800 for a request with a few details, had it refused,
// and sent it again three seconds later squeezed under the limit (measured,
// evals/connector brief-* cases, 2026-12-21: 9 of 9 first calls refused in the
// appointment case). 4,000 holds any real brief; past it, something is being
// pasted in whole.
export const MAX_TASK_CHARS = 4000;
// How much of a task is repeated back in a status answer: the chat wrote it and
// checks status many times a task.
export const TASK_ECHO_CHARS = 200;
export const echoTask = (task) => { const t = String(task ?? ''); return t.length > TASK_ECHO_CHARS ? `${t.slice(0, TASK_ECHO_CHARS - 1).trimEnd()}…` : t; };
export const DEFAULT_MAX_STEPS = 25;
export const HARD_MAX_STEPS = 40;

// get_run_status WAITS on the server for progress, so the model should call it
// again straight away rather than sleeping in between — sleeping is what made
// the assistant's own activity indicator read "Bash", and a gap in these calls
// is how the server notices a chat has stopped following its task.
const POLL_HINT = 'Call get_run_status again right away — it waits by itself until there is news, so do not pause or sleep in between.';
// How long a status check waits when nothing needs the chat. Long enough that a
// call is nearly always waiting (20 s of every ~22: the chat takes 1.2-3.8 s to
// ask again), short enough for clients that give up on a slow call (60 s is the
// usual limit) and for progress to reach the chat a few times a minute.
export const STATUS_WAIT_MS = 20000;

export const TOOL_DEFINITIONS = [
  {
    name: 'get_phone_status',
    title: 'Check whether the user\'s iPhone is connected',
    description:
      'Reports whether this user has a linked iPhone and whether it is reachable right now. '
      + 'Call this first if a phone task fails to start, or when the user asks "is my phone connected?". '
      + 'Tell the user what its message says, in your own words — it names the actual reason and what they need to do. '
      + 'It only LOOKS: it never starts automation on the phone. state "standby" means a task can start right away and nothing is running on the phone, which is the normal resting state. '
      + 'If state is waking or waiting_on_phone, call it again after a few seconds until it changes.',
    annotations: { title: 'Check phone status', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'run_phone_task',
    title: 'Do something on the user\'s iPhone',
    description:
      'Performs a task on the user\'s own iPhone by actually driving the screen — opening apps, tapping, typing, scrolling. '
      + 'Use it when the user asks for something to be DONE on their phone ("open LinkedIn and finish that game", "reply to Sam in Messages").\n'
      + 'This starts the task and returns immediately with a run_id; it does NOT wait for the task to finish. '
      + `After calling it you MUST follow up with get_run_status until the run reaches a final state. ${POLL_HINT}\n`
      + 'If the run comes back with a question, ask the user that question in the chat, in your own words, and send their reply with answer_question.\n'
      + 'Only one task can run at a time. Give the whole job in one call rather than issuing steps one at a time.\n'
      + 'The task goes to a separate agent that works on the phone. It has NOT seen this conversation, so whatever it needs to know must be in `task`. '
      + 'When it needs a decision it asks a question, which you pass to the user.',
    annotations: { title: 'Run a task on the iPhone', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string', maxLength: MAX_TASK_CHARS,
          description: 'What the user asked for, in plain language, as they would say it, together with everything from the conversation the phone agent needs to do it: '
            + 'names, dates and times, addresses, amounts, which account or item, what the user prefers, anything they said not to do, and what they want to know at the end. '
            + 'The agent has not seen the conversation, so leave nothing for it to guess. But it is the user\'s request: do not narrow it, and do not add limits, checks or steps the user did not ask for. '
            + 'Say the outcome, not tap by tap: the agent finds its own way through the apps. '
            + 'A simple request stays one sentence ("Open LinkedIn and finish today\'s puzzle", "Book a table for two at Nopa tonight"); one with details becomes a short paragraph, for example: '
            + '"In the Best Buy app, move my Geek Squad appointment (laptop screen repair, Culver City store, currently Thursday at 2 PM) to Saturday, any time between 9 AM and noon. '
            + 'If no such time is free, leave the appointment as it is: do not cancel it. Do not buy anything. Tell me the new day and time and the confirmation number." '
            + `Up to ${MAX_TASK_CHARS} characters.`,
        },
        max_steps: { type: 'integer', minimum: 1, maximum: HARD_MAX_STEPS, description: `Optional cap on agent steps (default ${DEFAULT_MAX_STEPS}).` },
        when_done: {
          type: 'string', enum: ['return', 'stay'],
          description: 'Optional. Where to leave the phone when the task ends. "return" (default) brings the Claude app back to the front so the user sees your reply. '
            + 'Use "stay" only when the point of the task is to leave the user somewhere — "open Maps and start directions", "open the camera".',
        },
        model: {
          type: 'string',
          description: 'Optional. Which AI model drives the phone for THIS task only. Pass it only when the user names one ("use Luna", "do it with Sonnet"); otherwise omit it and the user\'s default is used. '
            + `${BARE_NAMES} Choices: ${Object.entries(MODELS).map(([id, m]) => `${m.label} = ${id}`).join('; ')}.`,
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_run_status',
    title: 'Check how the phone task is going',
    description:
      'Returns the progress of a run: what it is doing, whether it finished, and — importantly — whether it is waiting on the user. '
      + 'It answers as soon as the task finishes or needs the user, and otherwise after about 20 seconds with the progress so far, so keep calling it back-to-back with no pause in between; if you stop calling it, the task on the phone is stopped.\n'
      + 'status values: starting / running / awaiting_answer / completed / failed / stopped.\n'
      + 'If status is awaiting_answer, the response carries a question (and options, if the answer is a fixed choice). '
      + 'Put that question to the user in the chat and then call answer_question. Do not answer it yourself and do not guess.\n'
      + `If status is starting or running, report the progress briefly and keep going. ${POLL_HINT}\n`
      + 'When status is completed or failed, tell the user the summary — that is the answer they asked for.',
    annotations: { title: 'Check task progress', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string', description: 'Omit to check the most recent run.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'answer_question',
    title: 'Send the user\'s answer back to the running task',
    description:
      'Delivers the user\'s reply to a question the phone task asked, and the task resumes. '
      + 'Only call this with something the USER actually said in this conversation. '
      + 'If the question offered a fixed set of options, pass one of them.',
    annotations: { title: 'Answer the task\'s question', readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        answer: { type: 'string', description: 'The user\'s answer, as they gave it.' },
        run_id: { type: 'string', description: 'Omit to answer the most recent run.' },
      },
      required: ['answer'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_run',
    title: 'Stop the running phone task',
    description:
      'Stops the task on the phone. Call this the moment the user says stop, cancel, or anything equivalent — before answering anything else.',
    annotations: { title: 'Stop the task', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string', description: 'Omit to stop the most recent run.' } },
      additionalProperties: false,
    },
  },
];

/** The abort reason of a call the chat cancelled by name (as against a connection that went away). */
export const CANCELLED = 'cancelled-by-chat';

// Present only when the connector keeps per-user preferences.
export const PREFERENCE_TOOL_DEFINITIONS = [
  {
    name: 'set_default_model',
    title: 'Change which AI model drives the phone by default',
    description:
      'Changes the model that drives the user\'s phone for all FUTURE tasks. Call it when the user says "from now on use …" or "switch to …". '
      + 'For a one-off ("use Sol for this one") pass model to run_phone_task instead and leave the default alone. '
      + `${BARE_NAMES} Choices: ${Object.entries(MODELS).map(([id, m]) => `${m.label} = ${id}`).join('; ')}.`,
    annotations: { title: 'Change the default model', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string', description: 'The model to use from now on.' } },
      required: ['model'],
      additionalProperties: false,
    },
  },
];

/** The instruction block a client can surface as server instructions. */
export const SERVER_INSTRUCTIONS =
  'These tools control the user\'s own iPhone. Starting a task is asynchronous: run_phone_task returns a run_id, '
  + 'then you poll get_run_status until it is completed or failed, relaying progress briefly. '
  + 'If a run is awaiting_answer, ask the user its question in the chat and pass their reply to answer_question — '
  + 'never invent the answer. Stop immediately with stop_run if the user asks you to stop. '
  + 'The user can also stop any run on the phone itself by holding both volume buttons.';

function clampSteps(n) {
  const v = Number.isFinite(n) ? Math.floor(n) : DEFAULT_MAX_STEPS;
  return Math.max(1, Math.min(HARD_MAX_STEPS, v));
}

/**
 * @param {object} deps
 * @param {object} deps.store    run registry (src/runs.mjs)
 * @param {object} deps.devices  device resolver (src/device-resolver.mjs)
 * @param {(ctx) => Promise<void>|void} deps.startRun  launches the agent for a created run
 * @param {(msg: string) => void} [deps.log]
 */
export function createToolApi({
  store, devices, startRun, log = () => {},
  versionInfo = null,
  // Per-user default model (src/prefs.mjs) and "is this provider's key
  // set up?". Without `prefs` there is no model choice and the agent's own
  // default is used, exactly as before.
  prefs = null,
  hasProviderKey = null,
  // run-record.mjs: every call about a task is written to that task's record.
  records = null,
  statusWaitMs = STATUS_WAIT_MS,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!store || !devices || typeof startRun !== 'function') {
    throw new Error('createToolApi requires { store, devices, startRun }');
  }

  /** Resolve an explicit run_id, else the caller's most recent run. */
  function pick(uid, runId) {
    if (runId) return store.get(runId, uid);
    const active = store.activeFor(uid);
    if (active) return active;
    return store.list(uid, 1)[0] || null;
  }

  // The default as the status answer reports it: always the model that will
  // really run, with a note when what the user had chosen is no longer offered.
  const defaultModelFields = (m) => {
    const note = retiredNote(m);
    return { default_model: m.id, ...(note ? { default_model_note: `The user's default model ${note}` } : {}) };
  };

  const handlers = {
    async get_phone_status(_args, { uid }) {
      // Read-only, as its annotation promises: this never starts automation.
      const s = await devices.status(uid);
      return {
        ok: true,
        linked: s.state !== 'not_enrolled',
        // `ready` = a task can be started now. `automation_running` = the
        // runner is up on the phone at this moment (the banner is showing).
        ready: s.ready || s.startable === true,
        automation_running: s.ready === true,
        state: s.state,
        message: s.message,
        ...(prefs ? defaultModelFields(prefs.resolvedFor(uid)) : {}),
        // Which code answered. Lets "is this the latest version?" be read off
        // the tool result instead of taken on trust (src/version.mjs).
        ...(versionInfo ? { server: versionInfo() } : {}),
      };
    },

    async run_phone_task(args, { uid, email }) {
      const task = String(args?.task ?? '').trim();
      if (!task) return { ok: false, error: 'missing_task', message: 'Tell me what to do on the phone.' };
      if (task.length > MAX_TASK_CHARS) {
        return {
          ok: false, error: 'task_too_long',
          message: `That task is ${task.length} characters; the limit is ${MAX_TASK_CHARS}. Keep what the phone agent needs to know (the goal, the facts, what not to do, what to report) and leave out step-by-step instructions and anything pasted in whole.`,
        };
      }

      // Decide the model BEFORE touching the phone: a typo or a missing key
      // must not flash the automation banner and then fail.
      // A model that is no longer offered, named here or stored as the user's
      // default, is not an error: the one offered in its place runs, and the
      // answer says so (models.mjs, SUPERSEDED).
      let model = null;
      if (prefs) {
        model = args?.model ? resolveModel(args.model) : prefs.resolvedFor(uid);
        if (!model) {
          return { ok: false, error: 'unknown_model', message: `I do not know a model called "${String(args?.model).slice(0, 60)}". The choices are: ${modelChoices()}.` };
        }
        const missing = hasProviderKey ? missingProviderKey(model, hasProviderKey) : null;
        if (missing) {
          return { ok: false, error: 'model_unavailable', message: `${model.label} cannot be used yet: there is no ${missing} API key set up on the server. Pick another model, or ask the owner to add the key.` };
        }
      }

      // Looking only — the task runner is what starts automation, so the banner
      // appears when the task begins and not a moment earlier.
      const device = await devices.status(uid);
      // retryable: the last start failed for a reason the owner can fix, they have
      // been told, and this is them asking again.
      if (!device.ready && !device.startable && !device.retryable) {
        return { ok: false, error: device.state, ready: false, message: device.message };
      }

      let run;
      try {
        run = store.create({
          uid, task,
          maxSteps: clampSteps(args?.max_steps),
          deviceAddress: device.address,
          meta: { email: email || '', ...(model ? { model: model.id } : {}), whenDone: args?.when_done === 'stay' ? 'stay' : 'return' },
        });
      } catch (e) {
        if (e.code === 'RUN_IN_PROGRESS') {
          return {
            ok: false, error: 'busy', run: e.run,
            message: 'A task is already running on this phone. Check it with get_run_status, or stop it first with stop_run.',
          };
        }
        throw e;
      }

      try {
        await startRun({ run, device, uid, model });
      } catch (e) {
        store.finish(run.id, { success: false, summary: 'The task could not be started.', error: e.message });
        log(`run ${run.id} failed to start: ${e.message}`);
        records?.of(run.id).close();
        return { ok: false, error: 'start_failed', run_id: run.id, message: 'I could not start the task on the phone.' };
      }

      log(`run ${run.id} started for ${email || uid}: ${task.slice(0, 80)}`);
      // `model` is always the one really driving the phone. When the one asked
      // for is no longer offered: said outright if the user named it just now,
      // in passing if it is their stored default (it comes with every task
      // until they choose a new default).
      const note = retiredNote(model);
      const named = !!args?.model;
      return {
        ok: true,
        run_id: run.id,
        status: 'starting',
        ...(model ? { model: model.id } : {}),
        ...(note ? { replaced_model: model.retired.id, model_note: named ? note : `The user's default model ${note}` } : {}),
        message: `Started on the phone${model ? ` with ${model.label}` : ''}: "${echoTask(task)}". `
          + `${note ? (named ? `Tell the user: ${note} ` : `(Their default model ${note}) `) : ''}${POLL_HINT}`,
      };
    },

    async get_run_status(args, { uid, signal }) {
      let r = pick(uid, args?.run_id);
      if (!r) return { ok: false, error: 'no_such_run', message: 'There is no run to report on.' };

      // WAIT for something to change (a new step, a question, the end) instead
      // of answering the same thing over and over. The chat is "listening" for
      // as long as these calls keep arriving; one cut off mid-wait is noted.
      const raw = () => store._raw(r.run_id);
      // Two ways a check ends early: the chat said it cancelled the call
      // (notifications/cancelled: the Stop button), or the connection went away.
      const cancelled = () => {
        if (signal?.reason === CANCELLED) store.clientCancelled?.(r.run_id); else store.clientDropped?.(r.run_id);
        return { ok: false, error: 'cancelled', message: 'The status check was cancelled.' };
      };
      store.polled?.(r.run_id);
      const seen = { rev: raw()?.rev, status: raw()?.status };
      const waitable = (s) => s === 'starting' || s === 'running';
      // What ends the wait before its time is something the chat must ACT on or
      // pass to the person: the task finished, it needs an answer, it began to
      // drive the phone, or (while starting) it has a new message such as
      // "unlock your phone". A new step of a running task does not end it. The
      // reason is the Stop button: the app can only tell us Stop was pressed
      // while one of these calls is waiting (notifications/cancelled names a
      // request). When every step ended the wait, a call was waiting for 47-80%
      // of a task (twelve real tasks, 2026-12-21/22), and a press in between was
      // only ever seen as silence (run_mxybyd6d01: automation stayed up for 35 s).
      const news = () => {
        const c = raw();
        return !c || c.status !== seen.status || (c.status === 'starting' && c.rev !== seen.rev);
      };
      const deadline = now() + statusWaitMs;
      store.checkBegan?.(r.run_id);
      try {
        while (statusWaitMs > 0 && waitable(raw()?.status) && !news() && now() < deadline) {
          if (signal?.aborted) return cancelled();
          await sleep(250);
        }
      } finally { store.checkEnded?.(r.run_id); }
      if (signal?.aborted) return cancelled();
      store.polled?.(r.run_id);
      r = store.get(r.run_id, uid) || r;
      const out = { ok: true, ...r };
      if (r.status === 'awaiting_answer') {
        out.message = `The task needs an answer from the user: ${r.question}`;
        out.next_step = 'Ask the user this question in the chat, then call answer_question with their reply.';
      } else if (r.status === 'starting') {
        // Nothing is driving the phone yet: say what it is waiting for.
        out.message = r.last_action || 'Starting.';
        out.next_step = POLL_HINT;
      } else if (r.status === 'running') {
        out.message = r.last_action ? `In progress — ${r.last_action} (step ${r.step}).` : 'In progress.';
        out.next_step = POLL_HINT;
      } else {
        out.message = r.summary || (r.success ? 'The task finished.' : 'The task did not finish.');
        out.next_step = 'Tell the user this result.';
      }
      return out;
    },

    async answer_question(args, { uid }) {
      const answer = String(args?.answer ?? '').trim();
      if (!answer) return { ok: false, error: 'missing_answer', message: 'I need the user\'s answer to pass on.' };
      const r = pick(uid, args?.run_id);
      if (!r) return { ok: false, error: 'no_such_run', message: 'There is no run waiting for an answer.' };

      const res = store.answer(r.run_id, uid, answer);
      if (!res.ok) {
        if (res.reason === 'not_an_option') {
          return {
            ok: false, error: 'not_an_option', options: res.options,
            // The match stays strict (the phone never gets a guess). But when the
            // user's words plainly mean one option ("Nopa on Divisadero" for
            // "Nopa (Divisadero St)"), asking again would be pointless: the
            // assistant should send that option as written. (Connector evals,
            // 2026-10-16: models did exactly this, against the old advice.)
            message: `That is not one of the choices as written. The options are: ${res.options.join(', ')}. If the user's answer clearly means one of them, send that option exactly as written; if it does not, ask the user to pick one.`,
          };
        }
        if (res.reason === 'not_waiting') {
          return { ok: false, error: 'not_waiting', status: res.status, message: 'That task is not waiting for an answer right now.' };
        }
        return { ok: false, error: res.reason, message: 'I could not deliver that answer.' };
      }
      return { ok: true, run_id: r.run_id, answer: res.answer, status: res.run.status, message: `Sent "${res.answer}" to the phone. ${POLL_HINT}` };
    },

    ...(prefs ? {
      async set_default_model(args, { uid }) {
        const m = resolveModel(args?.model);
        if (!m) return { ok: false, error: 'unknown_model', message: `I do not know a model called "${String(args?.model ?? '').slice(0, 60)}". The choices are: ${modelChoices()}.` };
        const missing = hasProviderKey ? missingProviderKey(m, hasProviderKey) : null;
        if (missing) {
          return { ok: false, error: 'model_unavailable', message: `${m.label} cannot be used yet: there is no ${missing} API key set up on the server.` };
        }
        // What is stored is the model on the menu, never the retired name.
        prefs.setModel(uid, m.id);
        const note = retiredNote(m);
        return {
          ok: true, default_model: m.id,
          ...(note ? { replaced_model: m.retired.id, model_note: note } : {}),
          message: `From now on I will use ${m.label} on your phone.${note ? ` Tell the user: ${note}` : ''}`,
        };
      },
    } : {}),

    async stop_run(args, { uid }) {
      const r = pick(uid, args?.run_id);
      if (!r) return { ok: false, error: 'no_such_run', message: 'There is nothing running to stop.' };
      const res = store.stop(r.run_id, uid);
      if (!res.ok) return { ok: false, error: res.reason, message: 'I could not stop that run.' };
      return {
        ok: true, run_id: r.run_id, status: res.run.status,
        message: res.alreadyFinished ? 'That task had already finished.' : 'Stopped the task on the phone.',
      };
    },
  };

  return {
    definitions: [
      ...TOOL_DEFINITIONS,
      ...(prefs ? PREFERENCE_TOOL_DEFINITIONS : []),
    ],
    instructions: SERVER_INSTRUCTIONS,
    /**
     * The chat sent notifications/cancelled: it gave up on a call, which is
     * what pressing Stop does. If this person has a task going, note it; the
     * task runner stops the task unless a new status check arrives first.
     * @returns {string|null} the run it was noted on
     */
    chatCancelled(caller, { requestId = null, reason = null, matched = null } = {}) {
      if (!caller?.uid) return null;
      const active = store.activeFor?.(caller.uid) || null;   // the public view: { run_id, status, step, … }
      const runId = active?.run_id || null;
      log(`chat cancelled a call (request ${requestId ?? '?'}${reason ? `, reason "${reason}"` : ''}; ${matched ? `${matched} was waiting` : 'nothing was waiting'})${runId ? `, while ${runId} is ${active.status}` : ', no task going'}`);
      if (!runId) return null;
      store.clientCancelled?.(runId);
      try { records?.of(runId).event('chat.cancelled', { request_id: requestId, reason, call_in_flight: matched, run_status: active.status, step: active.step }); } catch { /* a record must never break a call */ }
      return runId;
    },
    has: (name) => Object.prototype.hasOwnProperty.call(handlers, name),
    /**
     * @param {string} name
     * @param {object} args
     * @param {{uid: string, email?: string}} caller  ALWAYS server-derived from
     *        the credential — never from the model's arguments. A tool must not
     *        be able to name a user.
     */
    async call(name, args, caller) {
      if (!caller?.uid) throw new Error('call requires an authenticated caller');
      if (!this.has(name)) {
        return { ok: false, error: 'unknown_tool', message: `No such tool: ${name}` };
      }
      if (!records) return handlers[name](args || {}, caller);
      const start = now();
      let result = null;
      let error = null;
      try {
        result = await handlers[name](args || {}, caller);
        return result;
      } catch (e) {
        error = e;
        throw e;
      } finally {
        // Filed under the task it was about: the one it named, started, or was told is in the way.
        // Only the caller's own task: a run id is an argument, and anyone can type someone else's.
        const named = result?.run_id || args?.run_id || result?.run?.run_id || null;
        const runId = named && store._raw(named)?.uid === caller.uid ? named : null;
        if (runId) { try { records.toolCall({ runId, name, args: args || {}, caller, start, end: now(), result, error: error ? (error.stack || error.message) : null }); } catch { /* a record must never break a call */ } }
        // A task the server refused has no run to be filed under, and was in no record at
        // all: on 2026-12-21 a task was sent twice three seconds apart and nothing showed why.
        else if (name === 'run_phone_task' && (error || result?.ok === false)) {
          const code = error ? 'error' : result.error;
          log(`run_phone_task refused: ${code} (task of ${String(args?.task ?? '').trim().length} characters)`);
          try { records.refused?.({ name, args: args || {}, caller, start, end: now(), result, error: error ? (error.stack || error.message) : null }); } catch { /* a record must never break a call */ }
        }
      }
    },
  };
}
