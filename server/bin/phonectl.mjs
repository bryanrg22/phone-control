#!/usr/bin/env node
// phonectl — the operator's tool. Run it on the server, as the user that owns
// the files in /etc/phone-control.
//
//   phonectl device add --email you@example.com --address 100.64.0.12 --udid 00008130-… [--name "Your iPhone"]
//   phonectl device list
//   phonectl device remove --email you@example.com
//   phonectl link-code --email you@example.com     a connect code: single use, 10 minutes
//   phonectl revoke --email you@example.com        disconnect every assistant that person linked
//   phonectl runs [--limit N] [--dir D]            the tasks on record, newest first
//   phonectl trace <run id> [--all] [--payloads] [--no-verify] [--json] [--dir D]
//                                                  everything that happened in one task, in order,
//                                                  and whether its record is whole (src/run-trace.mjs).
//                                                  Exit: 0 complete · 1 incomplete or still running ·
//                                                  2 no such run · 3 damaged.
//                                                  --dir D: read records from folder D (a copy
//                                                  taken off the server) instead of the server's own
//
// This is the ONLY way phones and connect codes come into being. It is not a
// new trust path: whoever can run it can already read the files it writes.

import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RUN_ID } from '../src/run-record.mjs';
import { listRuns, readRun, renderRun, renderList, exitCodeOf } from '../src/run-trace.mjs';
import { loadStore, saveStore, createLinkCode, revokeAllForUid, pruneExpired } from '../src/auth.mjs';
import { loadDevices, saveDevices, upsertDevice, removeDevice, findDeviceByEmail } from '../src/devices.mjs';

/** Flags that never take a value, so `trace --all run_x` reads run_x as the run and not as --all's value. */
const SWITCHES = new Set(['all', 'payloads', 'no-verify', 'json']);

export function parseArgs(argv) {
  const positional = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { flags[a.slice(2)] = !SWITCHES.has(a.slice(2)) && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; } else positional.push(a);
  }
  return { positional, flags };
}

/** Where the server keeps task records: the same rule as server.mjs, plus the standard install's folder. */
export function runsDirOf(env = process.env) {
  if (env.PHONE_CONTROL_RUNS_DIR) return env.PHONE_CONTROL_RUNS_DIR;
  if (env.PHONE_CONTROL_STATE_DIR) return join(env.PHONE_CONTROL_STATE_DIR, 'runs');
  const installed = '/var/lib/phone-control/runs';
  return existsSync(installed) ? installed : join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'var', 'runs');
}

/** Runs one command; returns the lines to print. Throws with a message to show. */
export function run(argv, { devicesPath, storePath, runsDir = runsDirOf(), now = Date.now } = {}) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional.join(' ');
  const need = (name) => { if (typeof flags[name] !== 'string' || !flags[name]) throw new Error(`--${name} is required`); return flags[name]; };

  // Reading only. `lines.exitCode` carries the verdict to the shell.
  if (flags.dir !== undefined) {
    if (typeof flags.dir !== 'string') throw new Error('--dir needs a folder');
    runsDir = flags.dir;
  }
  if (positional[0] === 'runs' && positional.length === 1) {
    const limit = flags.limit === undefined ? 20 : Number(flags.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit must be a whole number of at least 1');
    const rows = listRuns(runsDir);
    return flags.json ? [JSON.stringify(rows.slice(0, limit), null, 2)] : [...renderList(rows, { limit }), '', `Records: ${runsDir}`];
  }
  if (positional[0] === 'trace') {
    const id = positional[1];
    if (positional.length !== 2) throw new Error('usage: phonectl trace <run id> [--all] [--payloads] [--no-verify] [--json] [--dir D]   (phonectl runs lists the ids)');
    // The id becomes a folder name: only a run id's characters, so nothing outside the records can be named.
    if (!RUN_ID.test(id)) throw new Error(`"${id}" is not a run id`);
    const report = readRun(join(runsDir, id), { verify: !flags['no-verify'], now: now() });
    const lines = !report.found ? [`No record of ${id} in ${runsDir}. phonectl runs lists what is there.`]
      : flags.json ? [JSON.stringify({ ...report, entries: report.entries.map(({ seq: _s, ...e }) => e) }, null, 2)]
        : renderRun(report, { all: !!flags.all, payloads: !!flags.payloads });
    lines.exitCode = exitCodeOf(report);
    return lines;
  }

  if (cmd === 'device add') {
    const db = loadDevices(devicesPath);
    const d = upsertDevice(db, { email: need('email'), address: need('address'), udid: need('udid'), name: typeof flags.name === 'string' ? flags.name : '' });
    saveDevices(db, devicesPath);
    return [`Registered ${d.email}: phone at ${d.address} (UDID ${d.udid}).`, `Next: phonectl link-code --email ${d.email}`];
  }
  if (cmd === 'device list') {
    const { devices } = loadDevices(devicesPath);
    if (!devices.length) return ['No phones registered. Add one with: phonectl device add --email … --address … --udid …'];
    return devices.map((d) => `${d.email}  ${d.address}  ${d.udid}${d.name ? `  "${d.name}"` : ''}`);
  }
  if (cmd === 'device remove') {
    const db = loadDevices(devicesPath);
    const email = need('email');
    const who = findDeviceByEmail(db, email);
    const n = removeDevice(db, email);
    if (!n) throw new Error(`no phone is registered for ${email}`);
    saveDevices(db, devicesPath);
    // A removed phone must not leave live assistant credentials behind.
    const store = loadStore(storePath);
    const revoked = revokeAllForUid(store, who.uid, now());
    saveStore(store, storePath);
    return [`Removed ${email}; ${revoked} assistant connection(s) revoked.`];
  }
  if (cmd === 'link-code') {
    const email = need('email');
    const who = findDeviceByEmail(loadDevices(devicesPath), email);
    if (!who) throw new Error(`no phone is registered for ${email} — add it first with: phonectl device add`);
    const store = loadStore(storePath);
    const { code, expiresAt } = createLinkCode(store, { uid: who.uid, email: who.email, now: now() });
    pruneExpired(store, now());
    saveStore(store, storePath);
    return [`Connect code: ${code}`, `Expires:      ${expiresAt} (single use)`, 'Enter it on the consent page that opens when the connector is added to the assistant.'];
  }
  if (cmd === 'revoke') {
    const email = need('email');
    const who = findDeviceByEmail(loadDevices(devicesPath), email);
    if (!who) throw new Error(`no phone is registered for ${email}`);
    const store = loadStore(storePath);
    const n = revokeAllForUid(store, who.uid, now());
    saveStore(store, storePath);
    return [`Revoked ${n} assistant connection(s) for ${email}.`];
  }
  throw new Error('usage: phonectl (device add|list|remove | link-code | revoke) [--email …] [--address …] [--udid …] [--name …]\n       phonectl runs [--limit N] [--dir D] | trace <run id> [--all] [--payloads] [--no-verify] [--json] [--dir D]');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const lines = run(process.argv.slice(2), {
      devicesPath: process.env.CONNECTOR_DEVICES || undefined,
      storePath: process.env.CONNECTOR_STORE || undefined,
    });
    for (const line of lines) console.log(line);
    if (lines.exitCode) process.exitCode = lines.exitCode;
  } catch (e) {
    console.error(`phonectl: ${e.message}`);
    process.exit(1);
  }
}
