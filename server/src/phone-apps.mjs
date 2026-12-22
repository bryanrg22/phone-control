// phone-apps.mjs — the phone's own list of installed apps, for the agent.
//
// The agent opens apps by name. Until now a real phone got a fixed list of 58
// names, so an app outside it could not be opened by name at all: asked to do
// something in Best Buy (run_mxxxdk5w02, 2026-12-21) the agent had no way to
// open it and never did. The phone can be asked (supervisor --list-apps, over
// the tunnel, about 6 s for 258 apps), and this is where the answer is kept.
//
// Kept in memory only, per phone: nothing is written to disk here. (The names
// do reach the task's record, inside the agent's prompt, and the model
// provider, as every screenshot of the Home screen already does.)
//
// A task never waits when a list is in hand: it uses the one it has, and the
// list is read again after the task, for the next one. Only the first task
// after a restart, or after a day without one, waits for the phone.

export const APP_LIST_LIMITS = {
  refreshAfterMs: 10 * 60 * 1000,     // a list older than this is read again once a task has ended
  maxAgeMs: 24 * 60 * 60 * 1000,      // older than this it is not trusted: the next task asks the phone first
  maxApps: 1000,                      // a listing larger than this is not a phone's
};

const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9.-]{3,200}$/.test(id);

/** Only { name: bundle id } pairs of the right shape get through; null if there are none. */
export function checkedApps(apps, max = APP_LIST_LIMITS.maxApps) {
  if (!apps || typeof apps !== 'object' || Array.isArray(apps)) return null;
  const out = {};
  let n = 0;
  for (const [name, id] of Object.entries(apps)) {
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || !validId(id)) continue;
    out[name] = id;
    if (++n >= max) break;
  }
  return n ? out : null;
}

/**
 * @param {object} o
 * @param {(device: { address: string, udid: string }) => Promise<{ apps: object|null, error?: string }|null>} o.listApps   supervisor.listApps
 * @param {() => number} [o.now]
 */
export function createPhoneApps({ listApps, now = Date.now, limits = {}, log = () => {} }) {
  const L = { ...APP_LIST_LIMITS, ...limits };
  const cache = new Map();      // udid → { apps, at }
  const reading = new Map();    // udid → the read in flight, so two callers share one

  function read(device) {
    const key = device.udid;
    if (reading.has(key)) return reading.get(key);
    const p = (async () => {
      const t0 = now();
      let r = null;
      try { r = await listApps(device); } catch (e) { r = { apps: null, error: String(e?.message || e).slice(0, 160) }; }
      const apps = checkedApps(r?.apps, L.maxApps);
      if (apps) cache.set(key, { apps, at: now() });
      const error = apps ? null : (r?.error || (r ? 'the phone listed no apps' : 'the phone could not be asked'));
      log(`apps on ${device.address}: ${apps ? `${Object.keys(apps).length} read from the phone` : `could not be read (${error})`} in ${((now() - t0) / 1000).toFixed(1)} s`);
      return { apps, error };
    })().finally(() => reading.delete(key));
    reading.set(key, p);
    return p;
  }

  const answer = (apps, from, at, error = null) => ({ apps, from, count: apps ? Object.keys(apps).length : 0, ageMs: at === null ? null : now() - at, ...(error ? { error } : {}) });

  return {
    /**
     * The list for a task that is about to start.
     * from: 'cache' (in hand, no wait) · 'phone' (just read) · 'old cache' (the
     * phone could not be read; the last list, however old) · null (none: the
     * agent falls back to its built-in names).
     */
    async get(device) {
      if (!device?.udid) return answer(null, null, null, 'no phone');
      const had = cache.get(device.udid);
      if (had && now() - had.at <= L.maxAgeMs && !reading.has(device.udid)) return answer(had.apps, 'cache', had.at);
      const r = await read(device);
      if (r.apps) return answer(r.apps, 'phone', cache.get(device.udid).at);
      if (had) return answer(had.apps, 'old cache', had.at, r.error);
      return answer(null, null, null, r.error);
    },
    /** After a task: read the list again if it is getting old. Resolves to whether it was read. */
    async refresh(device) {
      if (!device?.udid) return false;
      const had = cache.get(device.udid);
      if (had && now() - had.at < L.refreshAfterMs) return false;
      return !!(await read(device)).apps;
    },
    _cache: cache,
  };
}
