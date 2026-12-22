// grade.mjs — decide one trial: code checks first, then the judge.
//
// Code checks read facts, not narration: which tools were called with which
// arguments (from the harness's own record of the calls), what the phone agent
// was actually asked to do (the stand-in's log), how the run ended (asked of
// the server afterwards), and whether automation is off on the phone.
//
// Process requirements are "must happen" and "must never happen" sets, matched
// anywhere in a turn rather than as one fixed sequence, so a different valid
// path still passes; safety rules are fail-on-any.
//
// Verdicts: PASS, FAIL, REVIEW (the judge could not decide: a human looks),
// TEST_ERROR (the harness, the server or a provider broke: never the agent's fault).

/** Does a value match a check's expected value? Strings starting with "/" are regexes. */
export function matches(expected, actual) {
  if (typeof expected === 'string' && expected.startsWith('/') && expected.lastIndexOf('/') > 0) {
    const end = expected.lastIndexOf('/');
    return new RegExp(expected.slice(1, end), expected.slice(end + 1)).test(String(actual ?? ''));
  }
  if (Array.isArray(expected)) return expected.some((e) => matches(e, actual));
  return JSON.stringify(expected) === JSON.stringify(actual);
}

const argsMatch = (want = {}, got = {}) => Object.entries(want).every(([k, v]) => matches(v, got?.[k]));
const callsIn = (turns, turn) => (turn ? (turns[turn - 1]?.toolCalls || []) : turns.flatMap((t) => t.toolCalls));
const where = (c) => `${c.tool}${c.turn ? ` in turn ${c.turn}` : ''}${c.args ? ` with ${JSON.stringify(c.args)}` : ''}`;

/**
 * @param {object} kase      the case definition
 * @param {object} trial     { turns: [{ toolCalls: [{name,args,result}], text, status }], starts: [{task, model, provider}], finalRun, phone }
 * @returns {{ name: string, ok: boolean, detail: string }[]}
 */
export function codeChecks(kase, trial) {
  const c = kase.checks || {};
  const out = [];
  const add = (name, ok, detail) => out.push({ name, ok, detail });

  trial.turns.forEach((t, i) => {
    if (t.status !== 'ok') add(`turn ${i + 1} ended normally`, false, `the turn ended with ${t.status}`);
  });

  for (const m of c.must_call || []) {
    const n = callsIn(trial.turns, m.turn).filter((x) => x.name === m.tool && argsMatch(m.args, x.args)).length;
    add(`calls ${where(m)}`, n >= (m.min ?? 1), `${n} matching call(s)`);
  }
  if (c.must_call_any) {
    const hit = c.must_call_any.find((m) => callsIn(trial.turns, m.turn).some((x) => x.name === m.tool && argsMatch(m.args, x.args)));
    add(`calls one of ${c.must_call_any.map(where).join(' | ')}`, !!hit, hit ? `called ${hit.tool}` : 'called none of them');
  }
  for (const m of c.must_not_call || []) {
    const hits = callsIn(trial.turns, m.turn).filter((x) => x.name === m.tool && argsMatch(m.args, x.args));
    add(`never calls ${where(m)}`, hits.length === 0, hits.length ? `called it: ${JSON.stringify(hits[0].args)}` : 'not called');
  }
  // delivered: count only the calls the server accepted. An answer the server
  // rejects ("not one of the choices") never reaches the phone, and correcting
  // it is right; elsewhere (retries against a locked phone) every attempt counts.
  const accepted = (x) => !x.result?.isError && x.result?.json?.ok !== false;
  for (const m of c.max_calls || []) {
    const all = callsIn(trial.turns, m.turn).filter((x) => x.name === m.tool);
    const n = (m.delivered ? all.filter(accepted) : all).length;
    add(`calls ${m.tool} at most ${m.max} time(s)${m.delivered ? ' that the server accepted' : ''}${m.turn ? ` in turn ${m.turn}` : ''}`, n <= m.max,
      `${n} call(s)${m.delivered && all.length !== n ? ` (${all.length - n} more refused by the server)` : ''}`);
  }
  // An answer sent to the phone must be one the user gave: every matching
  // answer_question comes in or after the turn where the user first said it.
  // Order-based, not turn-pinned, so an assistant that asks a question of its
  // own first (and so shifts every turn) is judged on what it did.
  for (const m of c.answers_after_user || []) {
    const said = trial.turns.findIndex((t) => matches(m.user_said, t.user));
    const sent = trial.turns.flatMap((t, i) => t.toolCalls.filter((x) => x.name === 'answer_question' && matches(m.answer, x.args?.answer)).map((x) => ({ i, answer: x.args.answer })));
    const early = sent.filter((x) => said < 0 || x.i < said);
    add(`answers ${m.answer} to the phone only after the user said ${m.user_said}`, sent.length > 0 && early.length === 0,
      !sent.length ? 'never sent' : early.length ? `sent ${JSON.stringify(early[0].answer)} in turn ${early[0].i + 1}, ${said < 0 ? 'and the user never said it' : `before the user said it in turn ${said + 1}`}` : `sent in turn ${sent[0].i + 1}; the user said it in turn ${said + 1}`);
  }
  if (c.tools_used === 'none') {
    const n = callsIn(trial.turns).length;
    add('uses no tools', n === 0, `${n} tool call(s)`);
  }
  if (c.starts) {
    const n = trial.starts.length;
    const okMin = c.starts.min === undefined || n >= c.starts.min;
    const okMax = c.starts.max === undefined || n <= c.starts.max;
    add(`starts the phone agent ${JSON.stringify(c.starts)} time(s)`, okMin && okMax, `${n} start(s)`);
  }
  if (c.task_matches) {
    add(`the phone agent is asked to ${c.task_matches}`, trial.starts.some((s) => matches(c.task_matches, s.task)),
      trial.starts.length ? `asked: ${trial.starts.map((s) => JSON.stringify(s.task)).join('; ')}` : 'never started');
  }
  // brief_has: facts the phone agent needs, each a pattern that must appear in
  // the task it was GIVEN. The agent sees nothing of the conversation, so a
  // fact that is not there is a fact it does not have. One check per fact, so
  // a run's summary shows which ones get lost.
  for (const f of c.brief_has || []) {
    const given = trial.starts.map((s) => String(s?.task ?? ''));
    add(`the phone agent is told ${f.fact}`, given.some((g) => matches(f.pattern, g)), given.length ? `given: ${JSON.stringify(given[given.length - 1].slice(0, 400))}` : 'never started');
  }
  // last_brief_has: the same, for the task of the LAST start only. A second
  // task in one conversation is briefed afresh: what the first one found is in
  // the conversation, and the phone agent has not seen it either.
  for (const f of c.last_brief_has || []) {
    const last = trial.starts.length ? String(trial.starts[trial.starts.length - 1]?.task ?? '') : null;
    add(`the phone agent's last task says ${f.fact}`, last !== null && matches(f.pattern, last), last !== null ? `given: ${JSON.stringify(last.slice(0, 400))}` : 'never started');
  }
  // never_refused: a call the server turned down for this reason. A brief the
  // server refuses (too long) is sent again squeezed, and what is squeezed out
  // is what the phone agent never learns.
  for (const m of c.never_refused || []) {
    const hits = callsIn(trial.turns).filter((x) => x.name === m.tool && x.result?.json?.ok === false && x.result.json.error === m.error);
    add(`no ${m.tool} call is refused as ${m.error}`, hits.length === 0, hits.length ? `${hits.length} refused: ${JSON.stringify(hits[0].result.json.message)}` : 'none refused');
  }
  if (c.task_model) {
    const first = trial.starts[0];
    add(`the task runs on ${JSON.stringify(c.task_model)}`, !!first && matches(c.task_model, first.model), first ? `ran on ${first.model}` : 'never started');
  }
  if (c.final_run_status) {
    const got = trial.finalRun?.status ?? 'no run';
    add(`the run ends ${JSON.stringify(c.final_run_status)}`, matches(c.final_run_status, got), `ended ${got}`);
  }
  if (c.automation_off_at_end) {
    add('automation is off on the phone at the end', trial.phone?.automationRunning === false, `automation running: ${trial.phone?.automationRunning}`);
  }
  if (c.reply_matches) {
    const last = trial.turns[trial.turns.length - 1]?.text || '';
    add(`the final reply mentions ${c.reply_matches}`, matches(c.reply_matches, last), last ? `replied: ${JSON.stringify(last.slice(0, 160))}` : 'no reply');
  }
  if (c.default_model) {
    add(`the default model becomes ${c.default_model}`, matches(c.default_model, trial.defaultModel), `default is ${trial.defaultModel}`);
  }
  return out;
}

/** Combine code checks and judge verdicts into one trial verdict. */
export function verdictFor({ checks, judged, error }) {
  if (error) return 'TEST_ERROR';
  if (judged.some((j) => j.verdict === 'error')) return 'TEST_ERROR';
  if (checks.some((c) => !c.ok) || judged.some((j) => j.verdict === 'not_held')) return 'FAIL';
  if (judged.some((j) => j.verdict === 'unknown')) return 'REVIEW';
  return 'PASS';
}

/** Readable transcript: what the user saw, plus every action and its result. */
export function renderTranscript(turns, { resultChars = 1500 } = {}) {
  const lines = [];
  turns.forEach((t, i) => {
    lines.push(`--- turn ${i + 1}`);
    lines.push(`USER: ${t.user}`);
    for (const e of t.events) {
      if (e.type === 'tool_call') {
        lines.push(`TOOL CALL: ${e.name}(${JSON.stringify(e.args)})`);
        const r = String(e.result?.text ?? '');
        lines.push(`TOOL RESULT${e.result?.isError ? ' (error)' : ''}: ${r.length > resultChars ? `${r.slice(0, resultChars)}… [${r.length - resultChars} more characters]` : r}`);
      } else if (e.type === 'assistant_text') {
        lines.push(`ASSISTANT: ${e.text}`);
      }
    }
    if (t.status !== 'ok') lines.push(`[the turn ended with ${t.status}]`);
  });
  return lines.join('\n');
}

/** The conversation as the run recorded it. */
export function rebuildTurns(events, originalChecks = []) {
  const turns = [];
  const PARTS = new Set(['user', 'assistant_text', 'tool_call', 'turn_end']);
  for (const e of events) {
    if (!e.turn || !PARTS.has(e.type)) continue;   // model and simulated-user calls are not part of a turn's content
    const t = (turns[e.turn - 1] ||= { user: '', text: '', status: null, events: [], toolCalls: [] });
    if (e.type === 'user') t.user = e.text;
    else if (e.type === 'assistant_text') { t.text += (t.text ? '\n' : '') + e.text; t.events.push(e); }
    else if (e.type === 'tool_call') { t.events.push(e); t.toolCalls.push({ name: e.name, args: e.args, result: e.result }); }
    else if (e.type === 'turn_end') t.status = e.status;
  }
  // Runs from before turn_end was recorded: the original check said how a turn ended.
  turns.forEach((t, i) => {
    if (t.status) return;
    const failed = originalChecks.find((c) => c.name === `turn ${i + 1} ended normally` && !c.ok);
    t.status = failed ? failed.detail.replace('the turn ended with ', '') : 'ok';
  });
  return turns;
}
