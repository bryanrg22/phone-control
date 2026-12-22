// device.mjs — the agent's only way to touch the phone: the XCTest runner's HTTP API.
//
// The runner (runner/, a modified copy of Maestro's) runs on the iPhone and
// listens on port 22087. The same routes work on a simulator, which is how the
// iOSWorld evals measure what a phone runs. Every call has a 30 s timeout; a
// failed call throws, and the loop counts consecutive failures to tell a dead
// connection (exit 43) from a bad action.
//
// Coordinates sent to the runner are in points (402×874 on an iPhone 17 Pro).
// The runner returns the foreground app's element tree whatever app list is
// sent, and maps points for the current orientation.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

// A request that failed this way never reached the runner: nothing is
// listening at that address any more (the session was ended on the phone, the
// runner died), or the phone is off the network. A timeout is NOT in the list:
// a busy phone answers late and then carries on.
const CONNECTION_GONE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'EPIPE', 'UND_ERR_SOCKET']);
/** The network-level code of a failed request, or null. */
export const connectionCode = (e) => e?.cause?.code || e?.code || null;
/** What the agent reports when the runner is gone. */
export const lostReason = (code) => `automation on the phone stopped answering (${code}): it was ended on the phone, or the phone went out of reach`;

/**
 * @param {object} o
 * @param {string} o.host        the runner's address: the phone over the tunnel, or 127.0.0.1 for a simulator
 * @param {number} o.port
 * @param {string[]} [o.knownApps]  bundle IDs of the installed apps (see keyboardVisible)
 * @param {(call: object) => void} [o.onCall]  told of every request once it is over: { method, path, url, host, port, start, end, status, error }
 */
// What an action answers when it was not sent because the task was held. The error carries code 'HELD':
// it is not a failure of the phone, and must not be counted as one.
export const HELD_MESSAGE = 'Not done: the task was paused because nobody was following it in the chat, and the screen may have changed since. Look at the screen again before acting.';
const HOLD_POLL_MS = 100;
// The server ends a task nobody follows within 30 s. A hold far longer than that means the server itself is gone
// (it was restarted, and its agents are not ended with it): the agent then ends, and does not wait for ever.
export const HOLD_MAX_MS = 10 * 60 * 1000;
export const HOLD_ABANDONED = 'the task was paused because nobody was following it, and nobody came back';

export function createDevice({ host, port, knownApps = [], onCall = null, holdFile = null, onHold = null, holdMaxMs = HOLD_MAX_MS }) {
  const base = `http://${host}:${port}`;

  // Hold: while nobody is listening in the chat (Stop was pressed there, or it
  // went quiet) the server asks the agent to keep the phone still, by placing a
  // file. Looking at the phone is still allowed; acting on it is not. Checking
  // costs one stat() per action, so a task nobody holds is not slowed at all.
  const isHeld = () => { if (!holdFile) return false; try { return existsSync(holdFile); } catch { return false; } };
  async function waitWhileHeld() {
    if (!isHeld()) return 0;
    const start = Date.now();
    try { onHold?.('held', 0); } catch { /* a log line must not break a hold */ }
    while (isHeld()) {
      if (Date.now() - start >= holdMaxMs) {
        try { onHold?.('abandoned', Date.now() - start); } catch { /* as above */ }
        throw Object.assign(new Error(HOLD_ABANDONED), { code: 'HOLD_ABANDONED' });
      }
      await new Promise((r) => { setTimeout(r, HOLD_POLL_MS); });
    }
    const ms = Date.now() - start;
    try { onHold?.('released', ms); } catch { /* as above */ }
    return ms;
  }
  /** An action on the phone. Held: it waits, and then is NOT sent, because the screen it was chosen for may be gone. */
  async function act(path, body) {
    if (isHeld()) { await waitWhileHeld(); throw Object.assign(new Error(HELD_MESSAGE), { code: 'HELD' }); }
    return call('POST', path, body);
  }

  let lastFailure = null;   // the error of the newest request, or null if it was answered

  async function call(method, path, body = null, timeoutMs = 30000) {
    const opts = { method, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== null) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
    const start = Date.now();
    let status = null;
    let error = null;
    try {
      const resp = await fetch(`${base}${path}`, opts);
      status = resp.status;
      lastFailure = null;   // any answer at all, even a refusal, means the runner is there
      if (!resp.ok) throw new Error(`runner ${path} failed (${resp.status}): ${(await resp.text().catch(() => '')).slice(0, 150)}`);
      return resp;
    } catch (e) {
      error = e;
      if (status === null) lastFailure = e;
      throw e;
    } finally {
      // The time to the response's headers; a body read afterwards is not in it.
      if (onCall) { try { onCall({ method, path, url: `${base}${path}`, host, port, start, end: Date.now(), status, error }); } catch { /* a record must not break a call */ } }
    }
  }
  // Most routes ignore the app list (they read the foreground app themselves)
  // but their request schema requires one.
  const APP_IDS = ['com.apple.springboard'];
  // /keyboard does not: it asks the FIRST app of the list that is in the
  // foreground for its keyboard, and falls back to the home screen. Sent only
  // the home screen's ID it always answered "no keyboard" (caught by
  // e2e/tools-on-simulator.mjs, 2026-10-15). So: the app opened last, then
  // every installed app, then the home screen.
  let lastLaunched = null;
  const foregroundCandidates = () => [...new Set([lastLaunched, ...knownApps, 'com.apple.springboard'].filter(Boolean))];

  const device = {
    address: `${host}:${port}`,
    /** At the top of a step: wait here while the task is held. Returns how long it waited, in ms. */
    waitWhileHeld,
    /**
     * After a request failed: is the runner itself gone? Asks once more, briefly,
     * and only if the newest request never got through. Returns the network
     * code (e.g. "ECONNREFUSED") or null. One refused action is not a dead
     * phone; two refused connections in a row are. Without this the model was
     * handed "Error: fetch failed" and kept trying: in run_mxxxdk5w02
     * (2026-12-21) it took two more steps and then wrote its own account of
     * what had happened.
     */
    async gone() {
      if (!CONNECTION_GONE.has(connectionCode(lastFailure))) return null;
      try { await call('GET', '/deviceInfo', null, 3000); return null; } catch (e) {
        const code = connectionCode(e);
        return CONNECTION_GONE.has(code) ? code : null;
      }
    },
    /** { widthPoints, heightPoints, widthPixels, heightPixels }, orientation-aware. */
    async info() { return (await call('GET', '/deviceInfo')).json(); },
    /** The full-resolution screenshot, as PNG bytes. */
    async screenshot() { return Buffer.from(await (await call('GET', '/screenshot')).arrayBuffer()); },
    /** The foreground app's element tree, as the runner's JSON text. */
    async hierarchy() { return (await call('POST', '/viewHierarchy', { appIds: APP_IDS, excludeKeyboardElements: false })).text(); },
    async keyboardVisible() { return (await (await call('POST', '/keyboard', { appIds: foregroundCandidates() })).json().catch(() => ({}))).isKeyboardVisible === true; },
    async launchApp(bundleId) { await act('/launchApp', { bundleId }); lastLaunched = bundleId; },
    async tap(x, y, duration = 0.1) { await act('/touch', { x, y, duration }); },
    async type(text) { await act('/inputText', { text, appIds: APP_IDS }); },
    async eraseText(chars) { await act('/eraseText', { charactersToErase: chars, appIds: APP_IDS }); },
    /** A keyboard key: enter, return, delete, tab, space, escape. */
    async pressKey(key) { await act('/pressKey', { key }); },
    /** A hardware button: home, lock. */
    async pressButton(button) { await act('/pressButton', { button }); },
    // swipeV2 applies the orientation mapping that /touch and /drag apply; v1 does not.
    async swipe(sx, sy, ex, ey, duration = 0.3) { await act('/swipeV2', { startX: sx, startY: sy, endX: ex, endY: ey, duration }); },
    /**
     * Two screenshots taken back to back are identical: nothing moves (Maestro's isScreenStatic).
     * ignoreTop: the fraction at the top of the screen left out of the comparison; only a runner
     * that lists "staticIgnoreTop" among its features (info().features) knows it, others compare the whole screen.
     */
    async screenStatic(ignoreTop = 0) { return (await (await call('GET', ignoreTop > 0 ? `/isScreenStatic?ignoreTop=${ignoreTop}` : '/isScreenStatic')).json()).isScreenStatic === true; },
    /**
     * One finger along a path: points [{ x, y, at }] in points and seconds; it goes down at the first,
     * is at each later one at its time, and lifts at liftAt. Only a runner that lists "touchPath" has the route.
     */
    async touchPath(points, liftAt) { await act('/touchPath', { points, liftAt }); },
    async drag(sx, sy, ex, ey, holdDuration = 0.5, dragDuration = 1.0) { await act('/drag', { startX: sx, startY: sy, endX: ex, endY: ey, holdDuration, dragDuration }); },

    /**
     * A point above the keyboard that no control covers, or null. Tapping
     * there dismisses a keyboard in many apps without pressing anything.
     */
    async emptySpotAboveKeyboard() {
      let root; try { root = JSON.parse(await device.hierarchy()); } catch { return null; }
      const { widthPoints: W = 393, heightPoints: H = 852 } = await device.info().catch(() => ({}));
      const PRESSABLE = new Set([9, 75, 40, 42, 49, 43, 44, 12, 21, 27]);   // button, cell, switch, link, text field, image, icon, checkbox, nav bar, table row
      const frames = [];
      (function walk(n) {
        if (!n) return;
        const f = n.frame;
        if (f && f.Width > 0 && f.Height > 0 && f.Width < W * 0.95 && PRESSABLE.has(n.elementType)) frames.push(f);
        for (const c of n.children || []) walk(c);
      })(root.axElement || root);
      for (let frac = 0.30; frac <= 0.55; frac += 0.05) {
        const x = 8, y = frac * H;
        if (!frames.some((f) => x >= f.X - 6 && x <= f.X + f.Width + 6 && y >= f.Y - 6 && y <= f.Y + f.Height + 6)) return { x, y: Math.round(y) };
      }
      return null;
    },
  };
  return device;
}

// ─── Which apps are installed ────────────────────────────────────────────────

/** Apps every iPhone has, plus common ones: used when the phone cannot be asked. */
export const KNOWN_APPS = {
  Safari: 'com.apple.mobilesafari', Maps: 'com.apple.Maps', Messages: 'com.apple.MobileSMS',
  Calendar: 'com.apple.mobilecal', Photos: 'com.apple.mobileslideshow', Camera: 'com.apple.camera',
  Settings: 'com.apple.Preferences', Notes: 'com.apple.mobilenotes', Reminders: 'com.apple.reminders',
  Contacts: 'com.apple.MobileAddressBook', Phone: 'com.apple.mobilephone', Mail: 'com.apple.mobilemail',
  Weather: 'com.apple.weather', Clock: 'com.apple.mobiletimer', Files: 'com.apple.DocumentsApp',
  News: 'com.apple.news', Health: 'com.apple.Health', Wallet: 'com.apple.Passbook',
  Shortcuts: 'com.apple.shortcuts', Music: 'com.apple.Music', Podcasts: 'com.apple.podcasts',
  'App Store': 'com.apple.AppStore', Calculator: 'com.apple.calculator', Compass: 'com.apple.compass',
  'Voice Memos': 'com.apple.VoiceMemos', Measure: 'com.apple.measure', TV: 'com.apple.tv',
  Passwords: 'com.apple.Passwords', Clips: 'com.apple.clips',
  Spotify: 'com.spotify.client', Instagram: 'com.burbn.instagram', Snapchat: 'com.toyopagroup.picaboo',
  TikTok: 'com.zhiliaoapp.musically', YouTube: 'com.google.ios.youtube', Gmail: 'com.google.Gmail',
  WhatsApp: 'net.whatsapp.WhatsApp', Telegram: 'ph.telegra.Telegraph', Discord: 'com.hammerandchisel.discord',
  Uber: 'com.ubercab.UberClient', Starbucks: 'com.starbucks.mystarbucks', Amazon: 'com.amazon.Amazon',
  Twitter: 'com.atebits.Tweetie2', Reddit: 'com.reddit.Reddit', Netflix: 'com.netflix.Netflix',
  Notion: 'notion.id', Slack: 'com.tinyspeck.chatlyio', ChatGPT: 'com.openai.chat',
  LinkedIn: 'com.linkedin.LinkedIn', GitHub: 'com.github.stormbreaker.prod', Zoom: 'us.zoom.videomeetings',
  Outlook: 'com.microsoft.Office.Outlook', 'Google Calendar': 'com.google.calendar',
  'Nike Run Club': 'com.nike.nrc', Robinhood: 'com.robinhood.release.Robinhood',
  GroupMe: 'com.groupme.iphone', Expedia: 'com.expedia.app',
  SNKRS: 'com.nike.snkrs', Supreme: 'com.supremenewyork.supreme',
};

/** `xcrun simctl listapps <udid>` output → { display name: bundle ID }. */
export function parseSimctlApps(text) {
  const apps = {};
  let name = '';
  for (const line of String(text).split('\n')) {
    const nm = line.match(/CFBundleDisplayName\s*=\s*"?([^";]+)"?/);
    const id = line.match(/CFBundleIdentifier\s*=\s*"?([^";]+)"?/);
    if (nm) name = nm[1].trim();
    if (id && name) {
      const bid = id[1].trim();
      if (!bid.includes('Preview') && name !== 'Watch' && name !== 'Web') apps[name] = bid;
      name = '';
    }
  }
  return apps;
}

const BUNDLE_ID = /^[A-Za-z0-9.-]{3,200}$/;
export const MAX_PHONE_APPS = 600;
/** How a name is compared: "Best Buy", "BestBuy" and "best buy" are one app. */
export const appKey = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * An app's display name, made safe to put in a prompt: one line, no markup, no
 * comma (the names are listed comma-separated), at most 60 characters. A name
 * is whatever the app's developer wrote, so it is treated as data.
 */
export function cleanAppName(name) {
  // eslint-disable-next-line no-control-regex
  return String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029<>`]/g, ' ').replace(/,/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
}

/**
 * The phone's own list ({ display name: bundle id }, the apps the person
 * installed) joined with the apps Apple ships, which are the same on every
 * phone and are not in that list. The built-in names of third-party apps are
 * dropped: with the phone's list in hand, an app not in it is not installed.
 * Two apps whose names compare equal: Apple's, else the first by bundle id.
 */
export function mergePhoneApps(phoneApps, known = KNOWN_APPS) {
  const apps = {};
  const keys = new Set();
  const ids = new Set();
  const add = (name, id) => { apps[name] = id; keys.add(appKey(name)); ids.add(id); };
  for (const [name, id] of Object.entries(known)) if (id.startsWith('com.apple.')) add(name, id);
  const listed = Object.entries(phoneApps || {})
    .filter(([, id]) => typeof id === 'string' && BUNDLE_ID.test(id))
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  let taken = 0;
  for (const [raw, id] of listed) {
    const name = cleanAppName(raw);
    if (!name || !appKey(name) || keys.has(appKey(name)) || ids.has(id)) continue;
    if (taken >= MAX_PHONE_APPS) break;
    add(name, id); taken += 1;
  }
  return { apps, fromPhone: taken };
}

/**
 * The apps the agent may open by name. A simulator is asked directly. A real
 * phone cannot be asked from here (it takes the tunnel, which the server
 * holds): the server asks it and hands the list over (phoneApps). Without one
 * the agent has only KNOWN_APPS, and an app outside it cannot be opened by name.
 * @returns {Promise<{ apps: Record<string,string>, source: string, fromPhone: boolean }>}
 */
export async function installedApps({ simulatorUdid = null, phoneApps = null } = {}) {
  if (simulatorUdid) {
    const { stdout } = await execFileP('xcrun', ['simctl', 'listapps', simulatorUdid], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
    return { apps: parseSimctlApps(stdout), source: 'simctl', fromPhone: false };
  }
  if (phoneApps && typeof phoneApps === 'object' && !Array.isArray(phoneApps)) {
    const { apps, fromPhone } = mergePhoneApps(phoneApps);
    if (fromPhone > 0) return { apps, source: `the phone's own list: ${fromPhone} installed, plus Apple's`, fromPhone: true };
  }
  return { apps: { ...KNOWN_APPS }, source: 'built-in list', fromPhone: false };
}

/**
 * Which apps to name when asking the runner about the keyboard. The runner
 * checks them one at a time until it finds the one in front, so the whole of a
 * phone's list (hundreds) would cost a check per app on every step: the apps
 * the task names, then Apple's, never more than the 58 the built-in list had.
 */
export function keyboardCandidates(apps, task = '', max = 58) {
  const text = ` ${String(task).toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  const named = []; const apple = []; const rest = [];
  for (const [name, id] of Object.entries(apps)) {
    const words = name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (words && text.includes(` ${words} `)) named.push(id);
    else if (id.startsWith('com.apple.')) apple.push(id);
    else rest.push(id);
  }
  return [...new Set([...named, ...apple, ...rest])].slice(0, max);
}
