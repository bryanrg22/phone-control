// apps.mjs — reading the phone's list of installed apps.
//
// `pymobiledevice3 apps list` answers with one entry per bundle id, each the
// app's Info.plist plus what the phone knows about it. All that is wanted is
// the name a person knows the app by and the id that opens it.

/**
 * @param {Record<string, { CFBundleDisplayName?: string, CFBundleName?: string }>} listing
 * @returns {Record<string, string>} { display name: bundle id }. Two apps with
 *   one name: the first by bundle id keeps it, so the answer does not depend on
 *   the order the phone listed them in.
 */
export function appNames(listing) {
  const apps = {};
  for (const id of Object.keys(listing || {}).sort()) {
    const a = listing[id] || {};
    const name = String(a.CFBundleDisplayName || a.CFBundleName || '').trim();
    if (name && /^[A-Za-z0-9.-]{3,200}$/.test(id) && !(name in apps)) apps[name] = id;
  }
  return apps;
}
