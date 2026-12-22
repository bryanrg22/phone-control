#!/usr/bin/env node
// check-models.mjs — does each model on the menu answer through this project's own adapter?
//
//   node scripts/check-models.mjs                       every menu model whose provider key is set
//   node scripts/check-models.mjs gemini-helium         only these (menu ids or names)
//   node scripts/check-models.mjs openai:gpt-6.2-sol    an id that is not on the menu, as provider:id
//   node scripts/check-models.mjs --effort high         with a reasoning effort (default: the provider's)
//   node scripts/check-models.mjs --json                the rows as JSON
//
// THIS SPENDS MONEY: two small requests per model. It is how a new model id is
// checked before it goes on the menu (server/src/models.mjs), and it needs
// OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY in the environment (or a
// .env file); a model whose key is missing is listed as skipped. Keys are
// never printed.
//
// Each model gets what the agent sends on a phone step (agent/providers/): a
// system prompt, a screenshot-sized image, the provider's web search where the
// agent offers it, and one tool it is told to call. Then the tool's result is
// sent back, as the agent's loop does, which is where a provider refuses a
// conversation whose reasoning was not returned the way it wants. A row says:
// accepted or refused, the model id the provider reported, whether a tool call
// came back and whether it read the image, and whether the second request was
// accepted. Exit 0 = every model checked was accepted and called the tool,
// 1 = some were not, or a model named on the command line was skipped for its
// key, or none could be checked; 2 = bad arguments.

import 'dotenv/config';
import { deflateSync } from 'node:zlib';
import { MODELS, resolveModel } from '../server/src/models.mjs';
import { createModel, KEY_ENV, LLM_PROVIDERS } from '../agent/providers/index.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i === -1) return null; const v = args[i + 1]; args.splice(i, 2); return v ?? ''; };
const effort = flag('--effort');
const json = args.includes('--json');
const wanted = args.filter((a) => !a.startsWith('--'));
if (args.includes('--help')) { console.log('usage: check-models.mjs [model …] [--effort low|medium|high|max] [--json]   (see the top of the file)'); process.exit(0); }

/** A solid red PNG, built here so the check needs no file and no image library. */
function redPng(size = 64) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 2;   // 8 bits per channel, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [255, 0, 0]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

const TOOL = {
  name: 'reportColor',
  description: 'Report the colour that fills the image.',
  parameters: { type: 'object', properties: { color: { type: 'string', enum: ['red', 'green', 'blue', 'yellow', 'black', 'white'] } }, required: ['color'], additionalProperties: false },
};
const SYSTEM = 'You are being checked. Look at the image and call the reportColor tool with the colour that fills it. Do not answer in text and do not search the web.';

/** What to check: the menu, or the ids and names given. */
function targets() {
  if (!wanted.length) return Object.entries(MODELS).filter(([, m]) => LLM_PROVIDERS.includes(m.provider)).map(([id, m]) => ({ id, provider: m.provider }));
  return wanted.map((w) => {
    const [provider, ...rest] = w.split(':');
    if (rest.length && LLM_PROVIDERS.includes(provider)) return { id: rest.join(':'), provider };
    const m = resolveModel(w);
    if (!m) { console.error(`"${w}" is not on the menu; name an id that is not as provider:id (${LLM_PROVIDERS.join(', ')}).`); process.exit(2); }
    if (!LLM_PROVIDERS.includes(m.provider)) { console.error(`${m.id} is a hybrid; check the model it hands steps to (${m.agentModel}).`); process.exit(2); }
    // The menu answers an older name with the current model; to check the old id itself, name it as provider:id.
    if (m.retired) process.stderr.write(`${m.retired.id} is no longer on the menu: checking ${m.id}, which runs in its place\n`);
    return { id: m.id, provider: m.provider };
  });
}

/** A provider's error text, short, with anything that could be a key removed. */
function reason(e, key) {
  let text = String(e?.message || e).replace(/\s+/g, ' ');
  if (key) text = text.split(key).join('[key]');
  return text.replace(/\b(sk|key|AIza)[-_A-Za-z0-9*.]{8,}/g, '[key]').slice(0, 220);
}

async function check({ id, provider }) {
  const key = process.env[KEY_ENV[provider]];
  const row = { model: id, provider, effort: effort || 'provider default' };
  if (!key) return { ...row, result: 'skipped', detail: `${KEY_ENV[provider]} is not set` };
  // Web search as the agent offers it: the provider's own for Anthropic and OpenAI, none for Gemini.
  const model = createModel({ provider, model: id, apiKey: key, effort: effort || null, nativeWebSearch: provider !== 'gemini' });
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${redPng().toString('base64')}` } }, { type: 'text', text: 'What colour fills this image?' }] },
  ];
  let first;
  try { first = await model.complete({ messages, tools: [TOOL] }); } catch (e) {
    return { ...row, result: 'refused', status: e.status ?? null, detail: reason(e, key) };
  }
  const call = first.message.tool_calls?.[0] || null;
  let color = null;
  try { color = call ? JSON.parse(call.function.arguments || '{}').color ?? null : null; } catch { /* arguments that are not JSON: reported as no colour */ }
  Object.assign(row, {
    result: 'accepted', reported_model: first.responseModel, finish: first.finishReasons.join(','),
    tool_call: call ? call.function.name : null, read_image: color === 'red',
    usage: first.usage,
  });
  if (!call) return { ...row, detail: `no tool call; it said: ${String(first.message.content || '').slice(0, 120)}` };
  // The loop's next request: the reply as the adapter returned it, then the tool's result.
  messages.push(first.message, { role: 'tool', tool_call_id: call.id, name: call.function.name, content: 'Recorded.' });
  try {
    const second = await model.complete({ messages, tools: [TOOL] });
    row.second_request = 'accepted';
    row.second_finish = second.finishReasons.join(',');
  } catch (e) {
    row.second_request = 'refused';
    row.detail = `second request: ${e.status ?? ''} ${reason(e, key)}`;
  }
  return row;
}

const list = targets();
if (!list.length) { console.error('nothing to check'); process.exit(2); }
const rows = [];
for (const t of list) {
  if (!json) process.stderr.write(`checking ${t.id} …\n`);
  rows.push(await check(t));
}

if (json) console.log(JSON.stringify(rows, null, 2));
else {
  const cols = [['model', (r) => r.model], ['result', (r) => r.result], ['reported as', (r) => r.reported_model ?? '-'], ['tool call', (r) => (r.result === 'accepted' ? (r.tool_call ? 'yes' : 'NO') : '-')],
    ['read the image', (r) => (r.tool_call ? (r.read_image ? 'yes' : 'NO') : '-')], ['tool result sent back', (r) => r.second_request ?? '-'], ['note', (r) => r.detail ?? '']];
  const table = [cols.map(([h]) => h), ...rows.map((r) => cols.map(([, f]) => String(f(r))))];
  const width = cols.map((_, i) => Math.max(...table.map((line) => line[i].length)));
  for (const line of table) console.log(line.map((c, i) => c.padEnd(width[i])).join('  ').trimEnd());
  console.log(`\nreasoning effort: ${effort || 'the provider\'s default'} · ${new Date().toISOString()}`);
}
const checked = rows.filter((r) => r.result !== 'skipped');
const good = checked.length > 0 && checked.every((r) => r.result === 'accepted' && r.tool_call && r.second_request === 'accepted');
// With no model named, a missing key only narrows the check; a model that was asked for and not checked is a failure.
process.exit(good && !(wanted.length && checked.length < rows.length) ? 0 : 1);
