#!/usr/bin/env node
// openai-assistant.test.mjs — what the OpenAI assistant sends and how it counts
// tokens, against a stand-in client (no API calls).

import assert from 'node:assert/strict';
import { createOpenAIAssistant } from '../assistants/openai.mjs';
import { createClaudeAssistant } from '../assistants/claude.mjs';
import { costOf } from '../../lib/prices.mjs';

let passed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}

// Answers with one tool call, then with text. The usage objects have the shape
// gpt-6.2-sol returned on 2026-12-21 (numbers changed): input_tokens INCLUDES
// the part read from the cache and the part written to it.
function fakeClient() {
  const requests = [];
  const replies = [
    { model: 'gpt-6.2-sol', status: 'completed', output: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'x' }, { type: 'function_call', call_id: 'c1', name: 'get_phone_status', arguments: '{}' }],
      usage: { input_tokens: 1540, input_tokens_details: { cache_write_tokens: 1500, cache_write_tokens_details: { ttl_12h_tokens: 0, ttl_30m_tokens: 1500 }, cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 12 } } },
    { model: 'gpt-6.2-sol', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ready.' }] }],
      usage: { input_tokens: 1630, input_tokens_details: { cache_write_tokens: 60, cached_tokens: 1540 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 } } },
  ];
  return { requests, responses: { create: async (r) => { requests.push(structuredClone(r)); return replies.shift(); } } };
}

const client = fakeClient();
const events = [];
const assistant = createOpenAIAssistant({ model: 'gpt-6.2-sol', client });
const turn = await assistant.runTurn({
  userText: 'Is my phone ready?',
  tools: [{ name: 'get_phone_status', description: 'status', inputSchema: { type: 'object', properties: {} } }],
  callTool: async () => ({ text: '{"ready":true}', isError: false, json: { ready: true } }),
  emit: (e) => events.push(e),
});
const calls = events.filter((e) => e.type === 'model_call');

console.log('the calls it makes:');
await ok('the turn ends with the model\'s text after one tool call', () => {
  assert.deepEqual(turn, { text: 'Ready.', status: 'ok' });
  assert.equal(client.requests.length, 2);
});
await ok('nothing is stored at OpenAI; reasoning comes back encrypted and is sent again with the tool result', () => {
  for (const r of client.requests) {
    assert.equal(r.store, false);
    assert.deepEqual(r.include, ['reasoning.encrypted_content']);
    assert.deepEqual(r.reasoning, { effort: 'high' });
  }
  assert.deepEqual(client.requests[1].input.map((i) => i.type || i.role), ['user', 'reasoning', 'function_call', 'function_call_output']);
});

console.log('token counts (OpenTelemetry GenAI convention):');
await ok('tokens written to the cache are recorded, not counted as none', () => {
  assert.deepEqual(calls[0].usage, { input_tokens: 1540, output_tokens: 20, cache_read_input_tokens: 0, cache_write_input_tokens: 1500, reasoning_tokens: 12 });
  assert.deepEqual(calls[1].usage, { input_tokens: 1630, output_tokens: 5, cache_read_input_tokens: 1540, cache_write_input_tokens: 60, reasoning_tokens: 0 });
});
await ok('each part is billed at its own rate', () => {
  // GPT-6.2 Sol: input 2, cache write 2.5, cache read 0.1, output 10 per MTok
  const expected = (30 * 2 + 60 * 2.5 + 1540 * 0.1 + 5 * 10) / 1e6;
  assert.ok(Math.abs(costOf('gpt-6.2-sol', calls[1].usage) - expected) < 1e-12);
});
await ok('a reply that reports no cache writes records zero', async () => {
  const one = { requests: [], responses: { create: async () => ({ model: 'gpt-6-luna', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 1, input_tokens_details: { cached_tokens: 4 } } }) } };
  const seen = [];
  await createOpenAIAssistant({ model: 'gpt-6-luna', client: one }).runTurn({ userText: 'hi', tools: [], callTool: async () => ({}), emit: (e) => seen.push(e) });
  assert.deepEqual(seen.find((e) => e.type === 'model_call').usage, { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4, cache_write_input_tokens: 0, reasoning_tokens: 0 });
});

console.log('the model under test:');
await ok('with no model named, each family\'s current one is tested', () => {
  assert.equal(createOpenAIAssistant({ client: {} }).model, 'gpt-6.3-astra');
  assert.equal(createClaudeAssistant({ client: {} }).model, 'claude-opus-5-6');
});

console.log(`\n${passed} passed`);
