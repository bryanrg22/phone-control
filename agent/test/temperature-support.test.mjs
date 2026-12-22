// Unit tests for models.mjs::supportsTemperature — the rule cli-args.mjs uses to
// refuse a --temperature the model would reject.
//
// The OpenAI branch is pinned to a LIVE probe (2026-07-17, model gpt-5.5):
//   temperature: 0 → HTTP 400 invalid_request_error / unsupported_value / param
//     "temperature" — "Only the default (1) value is supported."
//   temperature: 1 → accepted (served model id gpt-5.5-2026-04-23).
// and again on 2026-12-21 with gpt-6.3-astra, gpt-6.2-sol, gpt-6.1-terra and
// gpt-6-luna: 400 at 0, accepted at 1.
// The Anthropic branch is pinned to a LIVE probe too (2026-12-21, through
// agent/providers/anthropic.mjs, API version 2023-06-01): claude-opus-5-6,
// claude-sonnet-5-6, claude-fable-5-2 and claude-haiku-5-5 each answered
//   temperature: 0 → HTTP 400 invalid_request_error "`temperature` is deprecated for this model."
//   temperature: 1 → accepted.
// Earlier Claude models and Gemini are per their API docs (not probed live).
import { supportsTemperature, DEFAULT_MODELS } from '../models.mjs';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

console.log('OpenAI reasoning family (fixed temperature — VERIFIED live on gpt-5.5):');
check('pinned openai model rejects 0', supportsTemperature('openai', DEFAULT_MODELS.openai, 0) === false);
check('gpt-5.5 rejects 0', supportsTemperature('openai', 'gpt-5.5', 0) === false);
check('gpt-5.5 rejects 0.7', supportsTemperature('openai', 'gpt-5.5', 0.7) === false);
check('gpt-5.5 accepts the explicit default 1', supportsTemperature('openai', 'gpt-5.5', 1) === true);
check('gpt-5.6-terra rejects 0 (same gpt-5 family rule)', supportsTemperature('openai', 'gpt-5.6-terra', 0) === false);
check('gpt-5.6-terra accepts the explicit default 1', supportsTemperature('openai', 'gpt-5.6-terra', 1) === true);
check('o3-family rejects 0', supportsTemperature('openai', 'o3-mini', 0) === false);
check('o1 rejects 0', supportsTemperature('openai', 'o1', 0) === false);
check('gpt-6-luna rejects 0 (GPT-6 models are reasoning models)', supportsTemperature('openai', 'gpt-6-luna', 0) === false);
check('gpt-6.1-sol accepts the explicit default 1', supportsTemperature('openai', 'gpt-6.1-sol', 1) === true);
for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']) {
  check(`${id} rejects 0 and accepts 1 (VERIFIED live 2026-12-21)`, supportsTemperature('openai', id, 0) === false && supportsTemperature('openai', id, 1) === true);
}
check('gpt-4o (non-reasoning) accepts 0', supportsTemperature('openai', 'gpt-4o', 0) === true);

console.log('Claude 4.7 and later (fixed temperature — VERIFIED live on the four current models):');
check('pinned anthropic model rejects 0', supportsTemperature('anthropic', DEFAULT_MODELS.anthropic, 0) === false);
for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-haiku-5-5']) {
  check(`${id} rejects 0 and 0.7, accepts the explicit default 1`, supportsTemperature('anthropic', id, 0) === false && supportsTemperature('anthropic', id, 0.7) === false && supportsTemperature('anthropic', id, 1) === true);
}
console.log('Claude, the same rule by version (per API docs — SUSPECTED, no live probe):');
for (const id of ['claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-opus-4-7']) check(`${id} (4.7 or later) rejects 0`, supportsTemperature('anthropic', id, 0) === false);
for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-20250514', 'claude-3-5-sonnet-20241022']) check(`${id} (before 4.7) accepts 0`, supportsTemperature('anthropic', id, 0) === true);
check('the Claude rule does not leak to another provider', supportsTemperature('gemini', 'claude-opus-5-6', 0) === true);

console.log('Gemini (per API docs — SUSPECTED, no live probe):');
check('gemini pinned model accepts 0', supportsTemperature('gemini', DEFAULT_MODELS.gemini, 0) === true);

console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
