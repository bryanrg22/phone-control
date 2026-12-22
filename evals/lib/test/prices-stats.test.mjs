#!/usr/bin/env node
// prices-stats.test.mjs — dollars from token counts, and the eval statistics.

import assert from 'node:assert/strict';
import { costOf, PRICES } from '../prices.mjs';
import { MODELS } from '../../../server/src/models.mjs';
import { wilson, summarize, kappa } from '../stats.mjs';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

console.log('cost');
ok('the cached part of the input is billed at the cached rate, not twice', () => {
  // 1M input, of which 900k read from cache and 50k written: 50k fresh.
  close(costOf('claude-opus-5-5', { input_tokens: 1e6, cache_read_input_tokens: 9e5, cache_write_input_tokens: 5e4, output_tokens: 1e4 }), (5e4 * 4 + 9e5 * 0.2 + 5e4 * 5 + 1e4 * 20) / 1e6);
});
ok('OpenAI: no cache writes; cached input at the cached rate', () => {
  close(costOf('gpt-6-luna', { input_tokens: 1e6, cache_read_input_tokens: 8e5, output_tokens: 1e4 }), (2e5 * 0.1 + 8e5 * 0.01 + 1e4 * 0.5) / 1e6);
});
ok('no tokens cost nothing; an unpriced model has no cost rather than a wrong one', () => {
  assert.equal(costOf('gpt-6-astra', {}), 0);
  // Jev lists no cache rate; a record's zero cached tokens must not turn the cost into NaN (it did: 0 * undefined).
  close(costOf('jev-latest', { input_tokens: 34086, output_tokens: 3916, cache_read_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 }), 34086 * 0.042 / 1e6);
  assert.equal(costOf('some-new-model', { input_tokens: 5 }), null);
});
ok('every model evaluated has a price', () => {
  for (const m of ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.4-mini']) assert.ok(PRICES[m], m);
  // …and the records of past runs still cost what they did (rates as recorded on 2026-10-15).
  const old = { input_tokens: 1e6, cache_read_input_tokens: 5e5, cache_write_input_tokens: 1e5, output_tokens: 1e5 };
  close(costOf('claude-fable-5-1', old), (4e5 * 10 + 5e5 * 0.25 + 1e5 * 12.5 + 1e5 * 50) / 1e6);
  close(costOf('claude-sonnet-5-5', old), (4e5 * 2 + 5e5 * 0.1 + 1e5 * 2.5 + 1e5 * 10) / 1e6);
  close(costOf('gpt-6-astra', old), (5e5 * 10 + 5e5 * 1 + 1e5 * 50) / 1e6);
  close(costOf('gpt-6.1-sol', old), (5e5 * 2 + 5e5 * 0.1 + 1e5 * 10) / 1e6);
  close(costOf('gpt-6-luna', old), (5e5 * 0.1 + 5e5 * 0.01 + 1e5 * 0.5) / 1e6);
});
ok('every model on the menu has a price, at the rates its provider listed on 2026-12-21', () => {
  for (const [id, m] of Object.entries(MODELS)) if (m.provider !== 'hybrid') assert.ok(PRICES[id], `${id} is on the menu and has no price: its runs would cost "unknown"`);
  const rates = (id) => { const p = PRICES[id]; return [p.input, p.cache_write, p.cache_read, p.output]; };
  assert.deepEqual(rates('claude-fable-5-2'), [8, 10, 0.2, 40]);
  assert.deepEqual(rates('claude-opus-5-6'), [4, 5, 0.2, 20]);
  assert.deepEqual(rates('claude-sonnet-5-6'), [2, 2.5, 0.1, 10]);
  assert.deepEqual(rates('claude-haiku-5-5'), [0.1, 0.125, 0.01, 0.5]);
  assert.deepEqual(rates('gpt-6.3-astra'), [8, 10, 0.4, 40]);
  assert.deepEqual(rates('gpt-6.2-sol'), [2, 2.5, 0.1, 10]);
  assert.deepEqual(rates('gpt-6.1-terra'), [1, 1.25, 0.05, 5]);
  assert.deepEqual(rates('gpt-6-luna'), [0.1, undefined, 0.01, 0.5]);
  assert.deepEqual(rates('gemini-helium'), [1.5, undefined, 0.075, 7.5]);
  assert.deepEqual(rates('gemini-4-neon'), [3, undefined, 0.15, 15]);
});
ok('OpenAI\'s newer models bill what is written to the cache at its own rate', () => {
  // 1M input: 500k read from cache, 100k written to it, 400k fresh.
  close(costOf('gpt-6.2-sol', { input_tokens: 1e6, cache_read_input_tokens: 5e5, cache_write_input_tokens: 1e5, output_tokens: 1e5 }), (4e5 * 2 + 5e5 * 0.1 + 1e5 * 2.5 + 1e5 * 10) / 1e6);
});

console.log('statistics');
ok('the Wilson interval contains the observed rate and stays within 0-1', () => {
  const { low, high } = wilson(7, 10);
  assert.ok(low < 0.7 && high > 0.7 && low >= 0 && high <= 1);
  assert.deepEqual(wilson(0, 0), { low: 0, high: 0 });
});
ok('pass^k counts only cases where every trial passed; test errors are left out', () => {
  const s = summarize({ a: ['PASS', 'PASS', 'PASS'], b: ['PASS', 'FAIL', 'PASS'], c: ['PASS', 'TEST_ERROR', 'PASS'] });
  assert.equal(s.trials, 8);
  assert.equal(s.test_errors, 1);
  close(s.pass_at_1, 7 / 8);
  close(s.pass_hat_k, 2 / 3);
});


console.log('kappa');
ok('perfect agreement is 1', () => close(kappa([['a', 'a'], ['b', 'b'], ['c', 'c']]), 1));
ok('chance-level agreement is about 0 (half agree, two balanced categories)', () => close(kappa([['a', 'a'], ['a', 'b'], ['b', 'a'], ['b', 'b']]), 0));
ok('the textbook case: 50 items, 35 agreed, kappa 0.4', () => {
  // Wikipedia's worked example: both yes 20, A yes/B no 5, A no/B yes 10, both no 15.
  // Observed agreement 0.7; expected by chance 0.5 (A says yes half the time, B 60%); (0.7-0.5)/(1-0.5) = 0.4.
  const pairs = [...Array(20).fill(['yes', 'yes']), ...Array(5).fill(['yes', 'no']), ...Array(10).fill(['no', 'yes']), ...Array(15).fill(['no', 'no'])];
  close(kappa(pairs), 0.4);
});
ok('one category everywhere is 1, not a division by zero', () => close(kappa([['a', 'a'], ['a', 'a']]), 1));
ok('no items is null', () => assert.equal(kappa([]), null));

console.log(`\n${passed} passed`);
