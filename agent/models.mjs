// models.mjs — the default model per provider, and which models take a temperature.
//
// The server always names the model (server/src/models.mjs), so these defaults
// only matter when the agent is run by hand. Pinned, not "latest": a new model
// changes cost and behaviour, so it is adopted by testing it, then changing a line.
// The Anthropic and Gemini lines moved to the menu's current ids on 2026-12-21
// WITHOUT that test: what each has and has not been through is said beside it.

export const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-5-6',   // answered scripts/check-models.mjs through this adapter, 2026-12-21; has not run a task (its predecessor, Sonnet 5.5, ran the iOSWorld smoke task, 2026-10-15)
  openai: 'gpt-6-luna',             // the server's default; ran the iOSWorld smoke task end to end, 2026-10-15
  gemini: 'gemini-helium',          // the id on Google's model page, 2026-12-21; never called by this project (no key where the check ran)
  // Decision models (agent/decision/): a choice among the actions on screen, not a conversation.
  'openai-decisions': 'gpt-6-luna',   // the only model of the Decisions API (public beta); a real call answered on 2026-10-16
  typesafe: 'jev-latest',             // = jev-1.13.0 (stable, text); jev-preview = 1.14.0 adds images and box
  hybrid: 'openai-decisions:gpt-6-luna+openai:gpt-6-luna',   // the chooser and the LLM it escalates to (agent/decision/escalate.mjs)
};

export function defaultModelFor(provider) {
  return DEFAULT_MODELS[provider] ?? DEFAULT_MODELS.anthropic;
}

// OpenAI's reasoning models reject any temperature but the default 1 (verified
// on gpt-5.5, 2026-07-17: 400 "Only the default (1) value is supported."). The
// GPT-6 family are reasoning models too (2026-12-21: gpt-6.3-astra, gpt-6.2-sol,
// gpt-6.1-terra and gpt-6-luna each answered 400 at 0 and 200 at 1).
const OPENAI_FIXED_TEMPERATURE = /^(gpt-[5-9]|o\d)/i;

// So does Claude from 4.7 on, at the API version the adapter sends (2023-06-01):
// "returns a 400 error … when set to a non-default value on Claude 4.7 and later
// models" (platform.claude.com/docs/en/about-claude/model-deprecations). Verified
// 2026-12-21 on claude-opus-5-6, claude-sonnet-5-6, claude-fable-5-2 and
// claude-haiku-5-5: 400 "`temperature` is deprecated for this model." at 0,
// accepted at 1. Earlier Claude models (Sonnet 4.6, Haiku 4.5) take any value.
function claudeFixedTemperature(model) {
  const m = /^claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/i.exec(String(model));
  if (!m) return false;
  const major = Number(m[1]); const minor = Number(m[2] || 0);
  return major > 4 || (major === 4 && minor >= 7);
}

export function supportsTemperature(provider, model, value) {
  if (provider === 'openai' && OPENAI_FIXED_TEMPERATURE.test(String(model))) return Number(value) === 1;
  if (provider === 'anthropic' && claudeFixedTemperature(model)) return Number(value) === 1;
  return true;
}
