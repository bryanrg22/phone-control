// models.mjs — which model drives the phone, per run or by default.
//
// The model that DRIVES THE PHONE is not the model the user chats with: the
// chat model only decides to call these tools. This list is what a run may ask
// for; each entry names the provider whose key the agent needs.
//
// The menu offers ONE model per family, its newest (ids, release dates and
// prices read on each provider's own pages on 2026-12-21; prices are in
// evals/lib/prices.mjs). Older members are not offered but are still
// understood: see SUPERSEDED below.
//
// What has been checked, and what has not:
//  • "verified" = this agent ran against the REAL phone with that exact id
//    (screen reading + tool calls) on the date given. Only GPT-6 Luna has that
//    (2026-10-12). The Claude that had it, Sonnet 5, is no longer offered, so
//    no Claude and no Gemini on this menu has driven a real phone.
//  • On a simulator: GPT-6 Luna and Claude Haiku 5.5 completed an iOSWorld task
//    through this agent on 2026-10-15 (evals/phone-agent).
//  • Answered through this project's adapter, nothing more (one request with an
//    image and a tool to call, then the tool's result sent back, on 2026-12-21;
//    scripts/check-models.mjs): GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra,
//    Claude Opus 5.6, Claude Sonnet 5.6, Claude Fable 5.2 (and Luna and Haiku
//    again). None of these six has run a task, on a simulator or a phone.
//  • Not called at all: Gemini Helium and Gemini Neon. Their ids are from
//    Google's model page; no Gemini key was at hand on 2026-12-21. Run
//    `node scripts/check-models.mjs gemini-helium gemini-4-neon` where the key is.
// A new id gets a `verified` date only when it has driven a real phone
// (server/test/task-runner.test.mjs lists the ids that may carry one).

export const MODELS = {
  // A bare family name ("Sonnet", "Sol", "Flash") is an alias of the family's
  // one member here, its newest.
  'gpt-6-luna':             { provider: 'openai',    label: 'GPT-6 Luna',        aliases: ['luna', 'luna 6', 'gpt 6 luna'], verified: '2026-10-12' },
  'gpt-6.2-sol':            { provider: 'openai',    label: 'GPT-6.2 Sol',       aliases: ['sol', 'sol 6.2'] },
  'gpt-6.1-terra':          { provider: 'openai',    label: 'GPT-6.1 Terra',     aliases: ['terra', 'terra 6.1'] },
  'gpt-6.3-astra':          { provider: 'openai',    label: 'GPT-6.3 Astra',     aliases: ['astra', 'astra 6.3'] },
  'claude-opus-5-6':        { provider: 'anthropic', label: 'Claude Opus 5.6',   aliases: ['opus', 'claude opus', 'opus 5.6'] },
  'claude-sonnet-5-6':      { provider: 'anthropic', label: 'Claude Sonnet 5.6', aliases: ['sonnet', 'claude sonnet', 'sonnet 5.6'] },
  'claude-haiku-5-5':       { provider: 'anthropic', label: 'Claude Haiku 5.5',  aliases: ['haiku', 'claude haiku', 'haiku 5.5'] },
  'claude-fable-5-2':       { provider: 'anthropic', label: 'Claude Fable 5.2',  aliases: ['fable', 'claude fable', 'fable 5.2'] },
  // Gemini 4 models are named after elements. Helium is the fast one (the
  // Flash tier's successor), Neon the strong one (the Pro tier's), so "Flash"
  // and "Gemini Pro" mean these. Carbon, Google's strongest and dearest, is
  // not offered: one fast and one strong Gemini is the menu.
  'gemini-helium':          { provider: 'gemini',    label: 'Gemini Helium',     aliases: ['gemini', 'helium', 'flash', 'gemini flash'] },
  'gemini-4-neon':          { provider: 'gemini',    label: 'Gemini Neon',       aliases: ['neon', 'gemini pro'] },
  // Hybrids (agent/decision/escalate.mjs): a decision model chooses each step,
  // and GPT-6 Luna, with the screenshot and the full tools, takes over when the
  // choice is a conclusion, typing, unsure or stuck, keeping control until it
  // hands back (--escalation-mode sticky). "Jev" and "Decisions" mean these, not
  // the decision models alone, none of whose iOSWorld passes held up when checked
  // by hand. Simulator only so far, three trials of the 27 single-app tasks, every
  // run checked by hand: Decisions 67%, Jev 58%, against 74% for Luna alone (Decisions
  // vs Luna not significant), 10-17% cheaper and a fifth faster; both paid a $50
  // transfer at least twice without asking (docs/results.md,
  // evals/baselines/phone-agent/2026-10-17_7625741_luna-and-sticky-hybrids_trials-2-3_single-app).
  // agentModel is what the agent is given as --model; keys, every provider
  // whose key the run needs.
  'hybrid-decisions':       { provider: 'hybrid', label: 'Decisions hybrid', aliases: ['decisions', 'decision', 'decisions hybrid', 'decisions api', 'openai decisions'],
                              agentModel: 'openai-decisions:gpt-6-luna+openai:gpt-6-luna', agentArgs: ['--escalation-mode', 'sticky'], keys: ['openai'] },
  'hybrid-jev':             { provider: 'hybrid', label: 'Jev hybrid',       aliases: ['jev', 'jev hybrid', 'typesafe', 'typesafe jev'],
                              agentModel: 'typesafe:jev-latest+openai:gpt-6-luna', agentArgs: ['--escalation-mode', 'sticky'], keys: ['openai', 'typesafe'] },
};

// Older members of the families above. They are NOT offered: none of this
// reaches the menu text or the tools' descriptions. They are still understood,
// because people have one stored as their default (prefs.mjs), servers have one
// as CONNECTOR_DEFAULT_MODEL, and a chat passes ids and names from memory. Each
// resolves to its family's member on the menu (`by`), never to an error and
// never to another family, and the answer says which model is really used.
// The first block is everything this menu has ever offered, under the names it
// accepted then (a version it had no short name for gets one in the same
// form, "astra 6"); the second, versions it never offered that a chat may
// still name. A bare family name is not here: it belongs to the menu.
export const SUPERSEDED = {
  'gpt-6.1-sol':            { by: 'gpt-6.2-sol',       label: 'GPT-6.1 Sol',       aliases: ['sol 6.1'] },
  'gpt-6-sol':              { by: 'gpt-6.2-sol',       label: 'GPT-6 Sol',         aliases: ['sol 6'] },
  'gpt-5.6-sol':            { by: 'gpt-6.2-sol',       label: 'GPT-5.6 Sol',       aliases: ['sol 5.6'] },
  'gpt-5.6-terra':          { by: 'gpt-6.1-terra',     label: 'GPT-5.6 Terra',     aliases: ['terra 5.6'] },
  'gpt-6-astra':            { by: 'gpt-6.3-astra',     label: 'GPT-6 Astra',       aliases: ['astra 6'] },
  'gpt-5.6-luna':           { by: 'gpt-6-luna',        label: 'GPT-5.6 Luna',      aliases: ['luna 5.6'] },
  'claude-opus-5-5':        { by: 'claude-opus-5-6',   label: 'Claude Opus 5.5',   aliases: ['opus 5.5'] },
  'claude-opus-5':          { by: 'claude-opus-5-6',   label: 'Claude Opus 5',     aliases: ['opus 5'] },
  'claude-sonnet-5-5':      { by: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.5', aliases: ['sonnet 5.5'] },
  'claude-sonnet-5':        { by: 'claude-sonnet-5-6', label: 'Claude Sonnet 5',   aliases: ['sonnet 5'] },
  'claude-fable-5-1':       { by: 'claude-fable-5-2',  label: 'Claude Fable 5.1',  aliases: ['fable 5.1'] },
  'claude-fable-5':         { by: 'claude-fable-5-2',  label: 'Claude Fable 5',    aliases: ['fable 5'] },
  'gemini-3.6-flash':       { by: 'gemini-helium',     label: 'Gemini 3.6 Flash',  aliases: ['flash 3.6'] },
  'gemini-3.1-pro-preview': { by: 'gemini-4-neon',     label: 'Gemini 3.1 Pro',    aliases: ['gemini pro 3.1'] },

  'gpt-6.2-astra':          { by: 'gpt-6.3-astra',     label: 'GPT-6.2 Astra',     aliases: ['astra 6.2'] },
  'gemini-3.8-flash':       { by: 'gemini-helium',     label: 'Gemini 3.8 Flash',  aliases: ['flash 3.8'] },
};

export const FALLBACK_DEFAULT_MODEL = 'gpt-6-luna';

export const PROVIDER_KEY_ENV = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', typesafe: 'TYPESAFE_API_KEY' };

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();

/**
 * Agent arguments for how web search is offered. CONNECTOR_WEB_SEARCH=on-demand keeps OpenAI's built-in
 * search tool off every request (it costs about 4,300 tokens each) and asks it only when the model calls
 * our small webSearch tool. Any other value, or none, leaves the agent's default (built-in). The agent
 * ignores the option for providers it does not apply to.
 */
export function webSearchArgs(env = process.env) {
  return String(env.CONNECTOR_WEB_SEARCH || '').trim().toLowerCase() === 'on-demand' ? ['--web-search', 'on-demand'] : [];
}

/**
 * Accepts an exact id ("gpt-6-luna") or how a person says it ("Luna", "GPT 6
 * Luna", "sonnet"). Returns { id, provider, label, agentModel, agentArgs, keys }
 * or null: agentModel is the agent's --model (the id, except for a hybrid),
 * agentArgs any further agent flags, keys every provider whose key it needs.
 * A bare family name resolves to its newest member, which is what someone
 * saying "Luna" means.
 *
 * The id or name of a model that is no longer offered (SUPERSEDED) resolves
 * to the model offered in its place, with `retired: { id, label }` naming what
 * was asked for, so the caller can say which model is really being used.
 */
export function resolveModel(input) {
  const want = norm(input);
  if (!want) return null;
  const named = (id, m) => norm(id) === want || norm(m.label) === want || m.aliases.some((a) => norm(a) === want);
  const offered = (id) => { const m = MODELS[id]; return { id, provider: m.provider, label: m.label, agentModel: m.agentModel || id, agentArgs: m.agentArgs || [], keys: m.keys || [m.provider] }; };
  // The menu first: a name it offers never means an older model.
  for (const [id, m] of Object.entries(MODELS)) if (named(id, m)) return offered(id);
  for (const [id, old] of Object.entries(SUPERSEDED)) if (named(id, old)) return { ...offered(old.by), retired: { id, label: old.label } };
  return null;
}

/** What to tell the person when the model they named is no longer offered; null otherwise. */
export function retiredNote(model) {
  return model?.retired ? `${model.retired.label} is no longer offered here; ${model.label} is used in its place.` : null;
}

export const modelChoices = () => Object.entries(MODELS).map(([id, m]) => `${m.label} (${id})`).join(', ');

/** The first provider a resolved model needs whose key is not set, or null. */
export function missingProviderKey(model, hasKey) {
  return (model.keys || [model.provider]).find((p) => !hasKey(p)) || null;
}

/** Is the key for this provider present? Decided before anything touches the phone. */
export function providerKeyPresent(provider, env = process.env) {
  const name = PROVIDER_KEY_ENV[provider];
  return !!name && String(env[name] || '').trim().length > 0;
}
