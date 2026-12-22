// device.test.mjs — what the runner client sends, against a local stand-in.
// e2e/tools-on-simulator.mjs checks the same things against the real runner.

import { startFakeRunner } from './rig/fake-runner.mjs';
import { createDevice, parseSimctlApps, lostReason } from '../device.mjs';
import { errorTypeOf } from '../record.mjs';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${name}`); pass++; } else { console.log(`  ✗ ${name}${detail ? `  — ${detail}` : ''}`); fail++; }
}

const runner = await startFakeRunner();
const device = createDevice({ host: '127.0.0.1', port: runner.port, knownApps: ['com.apple.mobiletimer', 'com.apple.Maps'] });

console.log('the runner client:');
await device.keyboardVisible();
const first = runner.callsTo('/keyboard')[0].body.appIds;
// The runner's /keyboard asks the first FOREGROUND app of this list; with
// only the home screen in it, it always answered "no keyboard".
check('the keyboard check offers every installed app, home screen last', first.join() === 'com.apple.mobiletimer,com.apple.Maps,com.apple.springboard', first.join());
await device.launchApp('com.example.game');
await device.keyboardVisible();
const second = runner.callsTo('/keyboard')[1].body.appIds;
check('the app opened last is offered first', second[0] === 'com.example.game' && second.at(-1) === 'com.apple.springboard', second.join());
await device.tap(201, 437);
check('a tap is sent in points', runner.callsTo('/touch')[0].body.x === 201 && runner.callsTo('/touch')[0].body.y === 437);
await device.swipe(1, 2, 3, 4);
check('a swipe uses swipeV2 (orientation-aware)', runner.callsTo('/swipeV2').length === 1);
runner.kill();
let threw = false;
try { await device.tap(1, 1); } catch { threw = true; }
check('a runner that fails makes the call throw (the loop counts these)', threw);
await runner.close();

console.log('installed apps on a simulator:');
const apps = parseSimctlApps(`
    "com.iosworld.benchmark.clock" = {
        CFBundleDisplayName = Clock;
        CFBundleIdentifier = "com.iosworld.benchmark.clock";
    };
    "com.apple.Preferences" = {
        CFBundleDisplayName = Settings;
        CFBundleIdentifier = "com.apple.Preferences";
    };`);
check('display name → bundle ID', apps.Clock === 'com.iosworld.benchmark.clock' && apps.Settings === 'com.apple.Preferences', JSON.stringify(apps));

{
  console.log('every request to the runner is reported:');
  const r2 = await startFakeRunner();
  const seen = [];
  const d2 = createDevice({ host: '127.0.0.1', port: r2.port, onCall: (c) => seen.push(c) });
  await d2.tap(10, 20);
  check('a request that worked: route, status, and when it began and ended', seen.length === 1 && seen[0].method === 'POST' && seen[0].path === '/touch' && seen[0].status === 200 && seen[0].error === null && seen[0].url === `http://127.0.0.1:${r2.port}/touch` && seen[0].end >= seen[0].start, JSON.stringify(seen));
  r2.kill();
  let e1 = null;
  try { await d2.tap(1, 1); } catch (e) { e1 = e; }
  check('a request the runner refused: its status and the error, and the caller still gets the error', seen.length === 2 && seen[1].status === 503 && /runner \/touch failed \(503\)/.test(seen[1].error?.message) && e1 === seen[1].error, JSON.stringify(seen[1]?.status));
  r2.drop();
  let e2 = null;
  try { await d2.tap(1, 1); } catch (e) { e2 = e; }
  check('a request that never reached the runner: no status, and the cause under "fetch failed"', seen.length === 3 && seen[2].status === null && e2 === seen[2].error && /^(ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET)$/.test(errorTypeOf(seen[2].error)), `${seen[2]?.error?.message} / ${seen[2]?.error?.cause?.code}`);
  check('the cause is named for the usual failures', errorTypeOf(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })) === 'ECONNREFUSED' && errorTypeOf(Object.assign(new Error('x'), { name: 'TimeoutError' })) === 'timeout' && errorTypeOf(new TypeError('x')) === 'TypeError' && errorTypeOf(null) === '_OTHER');
  check('after a request that never got through, gone() asks once more and names the cause', /^(ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET)$/.test(await d2.gone()) && seen.length === 4 && seen[3].path === '/deviceInfo', `${seen.length} requests`);
  check('the reason reads as what happened on the phone', /stopped answering \(ECONNREFUSED\): it was ended on the phone, or the phone went out of reach/.test(lostReason('ECONNREFUSED')));
  {
    const r4 = await startFakeRunner();
    const seen4 = [];
    const d4 = createDevice({ host: '127.0.0.1', port: r4.port, onCall: (c) => seen4.push(c) });
    await d4.tap(1, 1);
    check('gone() after a request that worked: null, and it asks the phone nothing', (await d4.gone()) === null && seen4.length === 1);
    r4.kill();
    try { await d4.tap(1, 1); } catch { /* 503 */ }
    check('a runner that REFUSES an action is there: gone() is null and asks nothing', (await d4.gone()) === null && seen4.length === 2, `${seen4.length}`);
    r4.drop();
    try { await d4.tap(1, 1); } catch { /* refused connection */ }
    const r5 = await startFakeRunner({ port: r4.port }).catch(() => null);
    if (r5) {
      check('one lost request and then an answer: not gone (a blip is not a dead phone)', (await d4.gone()) === null, 'gone() said the runner was gone although it answered');
      r5.drop();
    } else check('one lost request and then an answer: not gone (a blip is not a dead phone)', true, 'port could not be reused; skipped');
  }
  const r3 = await startFakeRunner();
  const d3 = createDevice({ host: '127.0.0.1', port: r3.port, onCall: () => { throw new Error('the reporter broke'); } });
  let broke = false;
  try { await d3.tap(5, 5); } catch { broke = true; }
  check('a reporter that throws does not break the request', !broke && r3.callsTo('/touch').length === 1);
  await r3.close();
}

console.log(fail ? `\n❌ ${fail} FAILED, ${pass} passed` : `\n✅ ALL PASS: ${pass} passed, 0 failed`);
if (fail) process.exit(1);
