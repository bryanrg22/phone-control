// phone-apps.test.mjs — the phone's app list as the server keeps it for the agent.
//
//   node server/test/phone-apps.test.mjs
//
// Reading the list from a phone (supervisor --list-apps) is tested against the
// simulated phone in device/test/lifecycle.test.mjs; a task using it end to
// end, in server/test/run-record.test.mjs.
import assert from 'node:assert/strict';
import { createPhoneApps, checkedApps } from '../src/phone-apps.mjs';

let passed = 0;
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); } catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); process.exitCode = 1; }
}
const PHONE = { address: '100.0.0.1', udid: 'UDID-A' };
const OTHER = { address: '100.0.0.2', udid: 'UDID-B' };
const LIST = { 'Best Buy': 'com.bestbuy.buyphone', Spotify: 'com.spotify.client' };
const MIN = 60 * 1000;

function fixture(answers) {
  let t = 0; let i = 0;
  const asked = [];
  const apps = createPhoneApps({
    now: () => t,
    listApps: async (d) => { asked.push(d.udid); const a = answers[Math.min(i++, answers.length - 1)]; return typeof a === 'function' ? a() : a; },
  });
  return { apps, asked, advance: (ms) => { t += ms; } };
}

console.log('what counts as a list:');
await ok('only { name: bundle id } pairs get through; a listing with none is no list', () => {
  assert.deepEqual(checkedApps({ 'Best Buy': 'com.bestbuy.buyphone', '': 'com.x.y', '  ': 'com.x.z', Bad: 'not a bundle; rm -rf', Num: 7, Long: 'a'.repeat(201) }), { 'Best Buy': 'com.bestbuy.buyphone' });
  for (const bad of [null, undefined, 'apps', 7, [], ['com.a.b'], {}, { A: null }]) assert.equal(checkedApps(bad), null, JSON.stringify(bad));
  assert.equal(Object.keys(checkedApps(Object.fromEntries(Array.from({ length: 50 }, (_, k) => [`App ${k}`, `com.x.app${k}`])), 20)).length, 20);
});

console.log('a task asking for the list:');
await ok('the first task asks the phone; the next ones use the list in hand and do not wait', async () => {
  const f = fixture([{ apps: LIST }]);
  const first = await f.apps.get(PHONE);
  assert.deepEqual([first.apps, first.from, first.count, first.ageMs], [LIST, 'phone', 2, 0]);
  f.advance(3 * 60 * MIN);
  const second = await f.apps.get(PHONE);
  assert.deepEqual([second.from, second.count, second.ageMs, f.asked.length], ['cache', 2, 3 * 60 * MIN, 1]);
});
await ok('each phone has its own list', async () => {
  const f = fixture([{ apps: LIST }, { apps: { Notion: 'notion.id' } }]);
  await f.apps.get(PHONE);
  const other = await f.apps.get(OTHER);
  assert.deepEqual([other.apps, other.from, f.asked], [{ Notion: 'notion.id' }, 'phone', ['UDID-A', 'UDID-B']]);
  assert.deepEqual((await f.apps.get(PHONE)).apps, LIST, 'one phone was handed another phone\'s apps');
});
await ok('a list more than a day old is not trusted: the phone is asked again', async () => {
  const f = fixture([{ apps: LIST }, { apps: { Notion: 'notion.id' } }]);
  await f.apps.get(PHONE);
  f.advance(24 * 60 * MIN + 1);
  const r = await f.apps.get(PHONE);
  assert.deepEqual([r.apps, r.from, f.asked.length], [{ Notion: 'notion.id' }, 'phone', 2]);
});
await ok('the phone cannot be read and there is no list: none, with the reason, and the next task asks again', async () => {
  const f = fixture([{ apps: null, error: 'no live tunnel to the phone' }, null, () => { throw new Error('spawn failed'); }, { apps: {} }, { apps: LIST }]);
  assert.deepEqual(await f.apps.get(PHONE), { apps: null, from: null, count: 0, ageMs: null, error: 'no live tunnel to the phone' });
  assert.equal((await f.apps.get(PHONE)).error, 'the phone could not be asked');
  assert.equal((await f.apps.get(PHONE)).error, 'spawn failed');
  assert.equal((await f.apps.get(PHONE)).error, 'the phone listed no apps');
  assert.equal((await f.apps.get(PHONE)).from, 'phone');
  assert.equal(f.asked.length, 5);
});
await ok('the phone cannot be read but an old list exists: the old list, marked as such', async () => {
  const f = fixture([{ apps: LIST }, { apps: null, error: 'ConnectionTerminatedError' }]);
  await f.apps.get(PHONE);
  f.advance(30 * 60 * MIN);
  const r = await f.apps.get(PHONE);
  assert.deepEqual([r.apps, r.from, r.error, r.ageMs], [LIST, 'old cache', 'ConnectionTerminatedError', 30 * 60 * MIN]);
});

console.log('reading it again after a task:');
await ok('a fresh list is left alone; one older than ten minutes is read again', async () => {
  const f = fixture([{ apps: LIST }, { apps: { ...LIST, Notion: 'notion.id' } }]);
  await f.apps.get(PHONE);
  f.advance(9 * MIN);
  assert.equal(await f.apps.refresh(PHONE), false);
  assert.equal(f.asked.length, 1);
  f.advance(2 * MIN);
  assert.equal(await f.apps.refresh(PHONE), true);
  assert.deepEqual([(await f.apps.get(PHONE)).count, f.asked.length], [3, 2]);
});
await ok('a refresh that fails keeps the list in hand', async () => {
  const f = fixture([{ apps: LIST }, { apps: null, error: 'x' }]);
  await f.apps.get(PHONE);
  f.advance(11 * MIN);
  assert.equal(await f.apps.refresh(PHONE), false);
  assert.deepEqual([(await f.apps.get(PHONE)).apps, (await f.apps.get(PHONE)).from], [LIST, 'cache']);
});
await ok('a task that starts while the list is being read waits for that read, not a second one', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = fixture([{ apps: LIST }, async () => { await gate; return { apps: { Notion: 'notion.id' } }; }]);
  await f.apps.get(PHONE);
  f.advance(11 * MIN);
  const refreshing = f.apps.refresh(PHONE);
  const task = f.apps.get(PHONE);
  release();
  assert.deepEqual([(await task).apps, (await task).from, await refreshing, f.asked.length], [{ Notion: 'notion.id' }, 'phone', true, 2]);
});
await ok('no phone: no list, and nothing is asked', async () => {
  const f = fixture([{ apps: LIST }]);
  assert.equal((await f.apps.get(null)).apps, null);
  assert.equal(await f.apps.refresh({}), false);
  assert.equal(f.asked.length, 0);
});

console.log(process.exitCode ? `\n❌ FAILED: ${passed} passed` : `\n✅ ALL PASS: ${passed} passed`);
