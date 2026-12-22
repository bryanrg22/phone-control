// prefs.mjs — per-user settings the connector remembers between chats.
// Today that is one thing: the user's default phone-driving model, so "from now
// on use Sol" outlives the conversation it was said in.
//
// Same storage philosophy as the rest of the repo: one small JSON file, atomic
// rename, mode 0600, no dependencies.

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolveModel, FALLBACK_DEFAULT_MODEL } from './models.mjs';

export function createPrefs({ path, defaultModel = FALLBACK_DEFAULT_MODEL } = {}) {
  // The server's default may itself name a model that is no longer offered
  // (an env file written months ago): it becomes that family's current model,
  // not the fallback, which would be another family.
  const asked = resolveModel(defaultModel);
  const base = asked?.id || FALLBACK_DEFAULT_MODEL;
  const serverDefaultNote = defaultModel && !asked ? `"${defaultModel}" is not a model this server knows; the default is ${base}`
    : asked?.retired ? `${asked.retired.id} is no longer offered; the default is ${base}, the model offered in its place` : null;
  const load = () => {
    if (!path || !existsSync(path)) return {};
    try { const j = JSON.parse(readFileSync(path, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
  };
  const save = (db) => {
    if (!path) return;
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  };
  /**
   * The user's default as resolveModel returns it. What was stored is read as
   * a person would have said it: an id that is no longer offered is the model
   * offered in its place (and carries `retired`, so the answer can say so);
   * one this server has never known falls back to the server's default. The
   * file is not rewritten on reading: the stored id stays what was chosen.
   */
  const resolvedFor = (uid) => resolveModel(load()[uid]?.model) || resolveModel(base);
  return {
    serverDefault: base,
    /** Why the server's default is not the one it was given, for the log; null when it is. */
    serverDefaultNote,
    resolvedFor,
    /** The id of the model that drives this user's phone by default. */
    modelFor: (uid) => resolvedFor(uid).id,
    setModel(uid, id) {
      const m = resolveModel(id);
      if (!m) throw new Error(`unknown model: ${id}`);
      const db = load();
      db[uid] = { ...(db[uid] || {}), model: m.id };
      save(db);
      return m;
    },
  };
}
