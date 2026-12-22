// task-runner.mjs — one phone task, from "start" to a clean phone.
//
//   1. start automation on the phone        (the banner appears HERE, not before)
//   2. refuse if the phone is locked
//   3. run the agent with the chosen model
//   4. watch it: is the runner still there? is the phone still unlocked?
//   5. ALWAYS put automation down again      (the banner leaves with the task)
//
// The rule this file exists to keep: the "Automation Running" banner dims the
// screen, so it may be up only while an agent is actually driving the phone. Every exit below — finished, failed, stopped by
// the user, stopped on the phone, connection lost, this code throwing — ends in
// the same `finally`, which suspends.
//
// What a run can die of, and how each was observed on the real phone:
//   never starts      phone unreachable / on cellular with nothing warm / waiting
//                     on a passcode nobody enters
//   locked            runner stays up while locked, so the agent would tap at a
//                     lock screen — caught by reading the screen itself
//   stopped on phone  both volume buttons: the host's anchor exits at once
//   connection lost   power-off, flat battery: nothing answers
// Each becomes a sentence in the run's summary, not a generic failure.
//
// Everything is injected, so the whole state machine is tested without a phone.

import { NO_RECORD } from './run-record.mjs';

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

export const TASK_LIMITS = {
  startTimeoutMs: 5 * 60 * 1000,     // a cold start after a restart + a passcode can take minutes
  startPollMs: 3000,
  watchEveryMs: 10000,
  misses: 2,                         // consecutive bad readings before acting: one blip is not a verdict
  // "Is the chat still following this task?" The chat checks status back to
  // back, and each check waits on the server until the task needs the chat, so
  // the only silence is the time the chat's model takes to ask again. Measured
  // 2026-12-21/22: 2.2 s at the median and 3.8 s at most over 78 gaps in real
  // tasks; and over 5,376 gaps of eight chat models through their APIs, 1.5 s
  // at the median, 10.7 s at the 99.9th percentile and 13.9 s at most (10.9 s
  // for a Claude model). None was silent for 15 s. The one longer silence on
  // record was not a model thinking: a desktop session did other work for 21 s
  // between two checks (run_mxy7itu104). A chat that does that finds its task
  // ended and is told why.
  // The phone has been still since holdAfterMs, so this number decides only how
  // long "Automation Running" stays on a phone that nobody is driving. It was
  // 60 s until a Stop pressed between two checks let an Instagram task run on
  // for 35 s and finish (run_mvcvrrv701, 2026-10-17), then 30 s until the same
  // kind of press left automation up for 35 s (run_mxybyd6d01, 2026-12-22).
  // The count starts when the last check stopped waiting, and never runs while
  // one is waiting: a waiting check IS the chat following the task.
  abandonMs: 20 * 1000,
  // A status check that was CUT OFF mid-wait (the Stop button) and not followed
  // by another one is a much stronger sign, so it gets a much shorter leash.
  dropGraceMs: 15 * 1000,
  // The chat SAID it cancelled a call (notifications/cancelled): that is the
  // Stop button, and the Claude app sends it without closing the connection,
  // so dropGraceMs never saw it. In the run that showed this (run_mxxxdk5w02,
  // 2026-12-21) the notice arrived, was ignored, and the agent took six more
  // steps over 25 s until the person stopped it on the phone. The grace is for
  // a chat that cancels one call and at once makes another: a healthy chat's
  // next status check follows the last within about 3 s (1.2-2.5 s measured).
  cancelGraceMs: 3 * 1000,
  // Long before the task is ENDED for silence, the phone is kept STILL. The
  // agent is asked to hold when no status check has been waiting for this long,
  // and at once when Stop was pressed in the chat; the next check that arrives
  // lets it carry on. A hold costs a healthy task nothing: the silence between
  // two checks is 1.1-1.4 s in the Claude app, 0.9 s at the median and 1.9 s at
  // most over 254 measured with Claude Opus 5.6 through the API, and 2.2-3.8 s
  // in a desktop session (all 2026-12-21/22). And it is safe where ending is
  // not: a chat that did something else for 21 s between two checks
  // (run_mxy7itu104) would only have found the phone waiting for it.
  holdAfterMs: 5 * 1000,
  clientCheckMs: 1000,
  lostRecheckMs: 1500,
};

export function createTaskRunner({
  store, devices, supervisor, startAgent,
  log = () => {}, sleep = sleepMs, now = Date.now, limits = {},
  returnApp = null,                  // bundle id to bring forward when a task ends, e.g. the Claude app
  records = null,                    // run-record.mjs: each step below is written to the task's record
  phoneApps = null,                  // phone-apps.mjs: the phone's own app list, handed to the agent
}) {
  if (!store || !devices || !supervisor || typeof startAgent !== 'function') {
    throw new Error('createTaskRunner requires { store, devices, supervisor, startAgent }');
  }
  const L = { ...TASK_LIMITS, ...limits };
  const terminal = (run) => ['completed', 'failed', 'stopped'].includes(store._raw(run.id)?.status);
  const fail = (run, summary, error) => store.finish(run.id, { success: false, summary, error: error || null });
  const recordOf = (run) => records?.of(run.id) || NO_RECORD;

  /**
   * Has the chat that asked for this gone away? Null while it is still there.
   * A task waiting on the USER'S answer is exempt: silence is what waiting
   * looks like, and that state has its own time limit.
   */
  function abandoned(run) {
    const r = store._raw(run.id);
    if (!r || r.status === 'awaiting_answer') return null;
    const t = now();
    // A status check that is waiting right now means a chat is listening, whatever was cancelled.
    if (r.clientCancelledAt && !r.checksInFlight && t - r.clientCancelledAt >= L.cancelGraceMs) return 'The task was stopped because Stop was pressed in the chat.';
    if (r.clientDroppedAt && t - r.clientDroppedAt >= L.dropGraceMs) return 'The task was stopped because the chat was stopped.';
    if (!r.checksInFlight && t - Math.max(r.lastPolledAt || 0, r.lastCheckEndedAt || 0) >= L.abandonMs) return 'The task was stopped because the chat stopped following it.';
    return null;
  }

  /** Should the phone be kept still right now? The reason, or null. */
  function quiet(run) {
    const r = store._raw(run.id);
    if (!r || r.status === 'awaiting_answer' || r.checksInFlight) return null;
    if (r.clientCancelledAt) return 'Stop was pressed in the chat';
    const since = now() - Math.max(r.lastPolledAt || 0, r.lastCheckEndedAt || 0);
    return since >= L.holdAfterMs ? `the chat has not checked on the task for ${Math.round(since / 1000)} s` : null;
  }

  /** Runs for the whole task: keeps the phone still while nobody is listening, and ends the task when nobody comes back. */
  async function watchClient(run, getProc) {
    let holding = false;
    while (!terminal(run)) {
      await sleep(L.clientCheckMs);
      if (terminal(run)) return;
      const raw = store._raw(run.id);
      if (holding && raw && !raw.held) {            // a status check arrived and let the agent go (the store does that at once)
        holding = false;
        recordOf(run).event('released', { held_ms: raw.releasedAt - raw.heldAt });
        log(`run ${run.id}: a status check arrived after ${((raw.releasedAt - raw.heldAt) / 1000).toFixed(1)} s: the agent carries on`);
      }
      const still = quiet(run);
      if (still && !holding && store.hold?.(run.id, true)) {
        holding = true;
        recordOf(run).event('held', { why: still, agent_running: !!getProc() });
        log(`run ${run.id}: keeping the phone still: ${still}`);
      }
      const why = abandoned(run);
      if (why) {
        log(`run ${run.id}: ${why}`);
        const r = store._raw(run.id);
        recordOf(run).event('abandoned', { why, ms_since_last_status_check: r ? now() - Math.max(r.lastPolledAt || 0, r.lastCheckEndedAt || 0) : null, status_check_cut_off: !!r?.clientDroppedAt, chat_cancelled: !!r?.clientCancelledAt, ms_since_chat_cancelled: r?.clientCancelledAt ? now() - r.clientCancelledAt : null, agent_running: !!getProc() });
        store.finish(run.id, { success: false, summary: why, error: 'abandoned by client', status: 'stopped' });
        const proc = getProc();
        if (proc) { try { proc.kill('SIGTERM'); } catch { /* already gone */ } }
        return;
      }
    }
  }

  /** Phase 1: get the runner up, narrating what the phone needs meanwhile. */
  async function bringUp(run, uid, rec = NO_RECORD, span = null) {
    const deadline = now() + L.startTimeoutMs;
    // The bring-up's own account (the supervisor's stderr) goes into the task's record.
    const opts = rec.on ? { start: true, logFile: rec.file('bringup.log') } : { start: true };
    for (;;) {
      if (terminal(run)) return null;                       // the user said stop while we were starting
      const s = await devices.status(uid, opts);
      rec.event('bring_up.reading', { ready: !!s.ready, state: s.state, message: s.message, detail: s.detail }, span ? { parent: span.id } : {});
      if (s.ready) return s;
      if (s.state !== 'waking' && s.state !== 'waiting_on_phone') {
        fail(run, s.message, `could not start: ${s.state}`);
        return null;
      }
      store.note(run.id, s.message);
      if (now() >= deadline) {
        fail(run, 'Automation did not start on your phone in time. Check that it is unlocked and try again.', 'start timed out');
        return null;
      }
      await sleep(L.startPollMs);
    }
  }

  /**
   * The runner on the phone is gone mid-task. Why, in words for the person, and
   * how the run ends. Stopped on the phone is the person's own doing: the run
   * is "stopped", not "failed".
   */
  function lossOf(st, run, { agentReported = false } = {}) {
    const r = store._raw(run.id);
    const at = r?.step ? ` at step ${r.step}` : '';
    if (st?.lastSession?.endedOnDevice) return { status: 'stopped', summary: `Automation was stopped on the phone itself (both volume buttons were held), so the task ended${at}.`, error: 'stopped on the phone' };
    if (st?.phoneNet === 'unreachable') return { status: 'failed', summary: 'The connection to your phone was lost during the task. It may have lost signal, been switched off, or run out of battery.', error: 'runner lost mid-run' };
    // Only the agent saw it: its requests stopped getting through, and by the
    // time the server looked the phone was answering again (or could not be
    // asked). What the agent saw is still what happened: the connection went.
    if (agentReported && st?.runnerHealthy) return { status: 'failed', summary: `The connection to your phone was lost for a moment during the task, so the task ended${at}. The phone is answering again now.`, error: 'connection lost mid-run' };
    if (agentReported && !st) return { status: 'failed', summary: `The connection to your phone was lost during the task, so the task ended${at}.`, error: 'connection lost mid-run' };
    return { status: 'failed', summary: 'Automation stopped unexpectedly on the phone, so the task ended.', error: 'runner lost mid-run' };
  }

  /** The agent reported that the phone stopped answering: ask the supervisor why, and end the run with that. */
  async function endLost(run, device, rec) {
    let st = await rec.span('why_lost', {}, () => supervisor.inspect(device)).catch(() => null);
    // The supervisor's log of the session can trail the agent's failed request by a moment.
    if (st && !st.runnerHealthy && !st.lastSession?.endedOnDevice && st.phoneNet !== 'unreachable') {
      await sleep(L.lostRecheckMs);
      st = (await rec.span('why_lost', { again: true }, () => supervisor.inspect(device)).catch(() => null)) || st;
    }
    const loss = lossOf(st, run, { agentReported: true });
    log(`run ${run.id}: the agent lost the phone (${store._raw(run.id)?.deviceLost?.detail || 'no detail'}); ${loss.error}`);
    store.finish(run.id, { success: false, summary: loss.summary, error: loss.error, status: loss.status });
  }

  /** Phase 4: is the phone still in a state the agent can work with? */
  async function watch(run, device, proc, rec = NO_RECORD) {
    let down = 0; let locked = 0;
    while (!terminal(run)) {
      await sleep(L.watchEveryMs);
      if (terminal(run)) return;
      const st = await supervisor.inspect(device);
      rec.event('watch.runner', st ? { runner_healthy: !!st.runnerHealthy, phone_net: st.phoneNet ?? null, ended_on_device: !!st.lastSession?.endedOnDevice } : { reading: null });
      if (st && !st.runnerHealthy) {
        down += 1;
        if (down >= L.misses) {
          const loss = lossOf(st, run);
          log(`run ${run.id}: runner gone mid-task (${st.phoneNet}, endedOnDevice=${!!st.lastSession?.endedOnDevice})`);
          store.finish(run.id, { success: false, summary: loss.summary, error: loss.error, status: loss.status });
          try { proc.kill('SIGTERM'); } catch { /* already gone */ }
          return;
        }
        continue;
      }
      if (st) down = 0;
      const screen = await supervisor.screenState(device);
      rec.event('watch.screen', screen ? { locked: screen.locked ?? null } : { reading: null });
      if (screen && screen.locked === true) {
        locked += 1;
        if (locked >= L.misses) {
          log(`run ${run.id}: phone locked mid-task`);
          fail(run, 'Your phone was locked during the task, so I stopped. Unlock it and ask me again.', 'locked mid-run');
          try { proc.kill('SIGTERM'); } catch { /* already gone */ }
          return;
        }
      } else if (screen && screen.locked === false) {
        locked = 0;
      }
    }
  }

  async function runTask({ run, uid, model }) {
    let device = null;
    let proc = null;
    let runnerWasUp = false;
    // From the first moment: if the chat goes quiet, the task ends — whether it
    // is still starting automation or already driving the phone.
    const client = watchClient(run, () => proc);
    const rec = recordOf(run);
    try {
      store.note(run.id, 'Starting automation on your phone…');
      device = await rec.span('bring_up', {}, (span) => bringUp(run, uid, rec, span), {
        result: (d) => (d ? { address: d.address, udid: d.udid } : { status: 'ERROR', error: 'automation did not come up' }),
      });
      if (!device) return;
      runnerWasUp = true;

      const screen = await rec.span('screen_state', {}, () => supervisor.screenState(device));
      if (screen && screen.locked === true) {
        fail(run, 'Your phone is locked. Unlock it and ask me again.', 'locked at start');
        return;
      }
      if (terminal(run)) return;

      // Clear the top of the screen BEFORE the agent looks at it: the Claude
      // app's own "Claude's reply" banner sits there, over the back buttons,
      // until someone swipes it away. A fixed gesture, not the agent's call.
      // And leave the chat that asked for the task, if it is the app in front:
      // its screen is a conversation about this very task, and an agent that
      // starts there takes it for the job (supervisor --prepare-screen).
      const prep = await rec.span('prepare_screen', returnApp ? { leave_app: returnApp } : {}, () => supervisor.prepareScreen?.(device, { leaveApp: returnApp }), {
        result: (p) => (p?.leave?.inFront && p.leave.left === false
          ? { status: 'ERROR', error: `${p.leave.app} was in front and could not be left: the agent starts on the chat's own screen`, result: p }
          : { result: p ?? null }),
      });
      if (prep?.bannerFound) log(`run ${run.id}: banner "${prep.text}" over the screen — ${prep.cleared ? 'swiped away' : 'could NOT be cleared'} (${prep.swipes} swipe(s))`);
      if (prep?.leave?.inFront) log(`run ${run.id}: ${prep.leave.app} was in front — ${prep.leave.left ? 'left it for the Home screen' : 'could NOT leave it'}${prep.leave.presses > 1 ? ` (${prep.leave.presses} Home presses)` : ''}`);
      if (terminal(run)) return;

      // The apps this phone really has, so the agent can open any of them by name.
      let apps = null;
      if (phoneApps) {
        const listed = await rec.span('list_apps', {}, () => phoneApps.get(device), {
          result: (r) => ({ ...(r.apps ? {} : { status: 'ERROR', error: `the phone's apps could not be read (${r.error || 'no answer'}): the agent has only its built-in names` }), result: { from: r.from, count: r.count, age_ms: r.ageMs, ...(r.error ? { error: r.error } : {}) } }),
        });
        apps = listed.apps;
        if (terminal(run)) return;
      }

      store.note(run.id, `Working on your phone with ${model.label}…`);
      ({ proc } = startAgent({ run, device, model, record: rec, apps }));
      const ended = new Promise((resolve) => { proc.once('close', resolve); proc.once('error', resolve); });
      await Promise.race([ended, watch(run, device, proc, rec), client]);
      await Promise.race([ended, sleep(5000)]);             // let a killed agent actually exit
      if (!terminal(run) && store._raw(run.id)?.deviceLost) await endLost(run, device, rec);
    } catch (e) {
      log(`run ${run.id}: task runner error: ${e?.message || e}`);
      rec.event('task_runner.error', { message: String(e?.message || e), stack: String(e?.stack || '').slice(0, 4000) });
      fail(run, 'Something went wrong on the server while running the task.', String(e?.message || e).slice(0, 200));
    } finally {
      // Leave the user where their answer is — unless the task was meant to
      // leave them somewhere, or the runner is not there to do it.
      const meta = store._raw(run.id)?.meta || {};
      if (returnApp && runnerWasUp && meta.whenDone !== 'stay') {
        try {
          const back = await rec.span('return_to_app', { app: returnApp }, () => supervisor.launchApp?.(device, returnApp), {
            result: (b) => (b ? { status: b.launched ? 'OK' : 'ERROR', result: b, error: b.launched ? null : 'the app could not be brought forward' } : { result: null }),
          });
          if (back) log(`run ${run.id}: returned to ${returnApp} (${back.launched ? `front: ${back.foreground}` : 'could not'})`);
        } catch { /* returning is a courtesy; it must never block the cleanup below */ }
      }
      // The one promise this file makes: the phone is left clean.
      const where = device || (await devices.resolve?.(uid)) || null;
      if (where?.address) {
        // A bring-up still in flight would finish AFTER this cleanup and put the
        // banner back with no task to own it. Stop it first.
        try { if (await rec.span('cancel_bring_up', {}, () => supervisor.cancelArm?.(where))) log(`run ${run.id}: cancelled a bring-up that was still in flight`); } catch { /* nothing in flight */ }
        try { await rec.span('suspend', {}, () => supervisor.suspend(where)); log(`run ${run.id}: automation put down`); } catch (e) { log(`run ${run.id}: SUSPEND FAILED — banner may be showing: ${e?.message || e}`); }
      }
      if (!terminal(run)) fail(run, 'The task ended without a result.', 'no terminal state');
      rec.close();
      // For the next task, which then does not wait: read the app list again if it is getting old.
      if (phoneApps && device?.address && runnerWasUp) phoneApps.refresh(device).catch(() => {});
    }
  }

  // One task at a time per person, INCLUDING the clean-up after it. A run is
  // finished (and a new one may be started) the moment the agent reports its
  // outcome, while its clean-up (back to the Claude app, automation put down)
  // still runs; a new run starting then collided with it and failed at once
  // (found by the connector evals, 2026-10-15: a retry 1.5 s after a failure).
  const lanes = new Map();   // uid → the promise of the latest run's whole lifecycle

  return {
    /** Starts the lifecycle (after the previous one for this person ends) and returns at once. */
    start(ctx) {
      const before = lanes.get(ctx.uid);
      if (before) store.note(ctx.run.id, 'Finishing the previous task on your phone…');
      // A task stopped while it waited its turn never runs; its record is closed here.
      const done = (before || Promise.resolve()).then(() => (terminal(ctx.run) ? recordOf(ctx.run).close() : runTask(ctx)));
      done.catch((e) => log(`run ${ctx.run.id}: unhandled: ${e?.message || e}`));
      const lane = done.catch(() => {}).finally(() => { if (lanes.get(ctx.uid) === lane) lanes.delete(ctx.uid); });
      lanes.set(ctx.uid, lane);
      return done;
    },
  };
}
