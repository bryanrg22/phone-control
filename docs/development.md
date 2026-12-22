# Development

```bash
npm ci
npm run lint
npm test                   # seconds; includes the tool-definition snapshot
npm run test:lifecycle     # ~4 minutes
npm run test:e2e           # ~1 minute
npm run test:conformance   # the official MCP conformance suite, ~1 minute
```

Node 22 or newer. No phone, model key or network is needed for any of these.

## What Claude sees: the tool snapshot

`server/test/__snapshots__/tools.json` is the tool list exactly as an assistant receives it. Claude's apps do not pass a server's `instructions` to the model ([anthropics/claude-ai-mcp#93](https://github.com/anthropics/claude-ai-mcp/issues/93)), so these names, descriptions, schemas and annotations are all the guidance Claude gets, and a wording change is a behaviour change. `server/test/tool-snapshots.test.mjs` fails on any difference; when the change is intended:

```bash
npm run snapshots:update     # then commit the snapshot with the change
```

The same test enforces what clients rely on: descriptions within 2,048 characters (clients cut longer ones off silently), closed input schemas, and an explicit `readOnlyHint` / `destructiveHint` / `openWorldHint` on every tool. Claude asks the user before calling a destructive tool, so `run_phone_task` must stay marked destructive.

## MCP conformance

`npm run test:conformance` starts the real server, signs in as an assistant would, and runs [@modelcontextprotocol/conformance](https://github.com/modelcontextprotocol/conformance) against it. Scenarios for features this server does not offer (resources, prompts, sampling, the suite's own sample tools) are listed with their reasons in `e2e/conformance-expected-failures.yml`; the run fails if anything else fails, or if a listed scenario starts passing.

## Versions and test records

The release is `version` in `package.json`; bump it, and add a `CHANGELOG.md` entry, for any change a user or an assistant could notice. The running server reports three things about itself, at `/healthz` and to the assistant (MCP `serverInfo` and `get_phone_status`):

| | Changes when | Comes from |
| --- | --- | --- |
| `release` | a version is cut | `package.json` |
| `commit` | any commit; `+dirty` if the files differ from it | `git`, or `server/src/commit.txt` in a copy made with `git archive` (stamped by `export-subst` in `.gitattributes`) |
| `tools` | the tool list as an assistant sees it changes: a name, a description, a schema, an annotation | a hash of exactly what `tools/list` returns |

`tools` is the one to watch: it is the whole of what Claude is told, so when it changes, earlier eval results no longer describe the server.

`npm run test:record` runs every suite and files the evidence under `test-results/v<release>/<date>_<commit>/`: each suite's full output, the tool list, what changed since the previous record (commits, and whether `tools` changed), and the complete evidence of any eval runs passed with `--evals <run folder>`, each labelled with the commit it ran on. It refuses to overwrite a record, marks one made from uncommitted files as `_dirty`, removes sign-in tokens and local paths from the output, and stops if a token is left anywhere in the record. Commit the record, then deploy the commit it names, so what was tested is what runs. `test-results/README.md` lists every record.

## The three kinds of test

| Command | What runs for real | What is faked |
| --- | --- | --- |
| `npm test` | One module at a time: sign-in, tools, HTTP surface, task lifecycle, phone-state wording, `phonectl`, and the agent's pure parts | Everything around the module, by injection |
| `npm run test:lifecycle` | `device/supervisor.mjs`, run as separate commands exactly as the server runs it | The phone, and the three programs the supervisor shells out to |
| `npm run test:e2e` | `server/src/server.mjs` started as a process, signing in over HTTP, calling tools over MCP, the supervisor underneath | The phone, and the agent (a stand-in that talks to the runner but calls no model) |

Each test file is a plain script: `node server/test/tools.test.mjs` runs one and prints every assertion.

`server/test/rig/whole-task.mjs` sits between the first and the third: one task through the real run store, tool API, task runner, agent launcher and the real agent process, with the phone and the model API scripted. `server/test/run-record.test.mjs` uses it to check what a task leaves on disk, then damages a good record on purpose, one way at a time, and requires the reader to name each fault.

## Finding out what a task did

Do not reason from the journal alone. Every task writes a full record ([operations.md](operations.md), "What happened in a task"), and `phonectl trace <run id>` shows it as one timeline: the chat's calls, the server's steps with their durations, each model request with what it chose, each tool call with its result, each screen, and every failed request to the phone with its cause. A change that adds a step to a task adds it to the record (`rec.span(...)` in `server/src/task-runner.mjs`), so the next failure there is explainable too.

## The simulated phone

`device/test/sim/phone.mjs` is a model of an iPhone as the server experiences it: which ports answer, when, and what happens to a tunnel or a session when the phone changes state. Every behaviour in it was first measured on a real phone; the file's header lists each one and what it was measured from. It covers:

- Wi-Fi and cellular (the tunnel port accepts or refuses), and a phone that does not answer at all
- VPN drops shorter and longer than the tunnel's patience
- lock and unlock, restart, power-off
- the developer disk image and the passcode prompt after a restart
- the runner's HTTP API as far as the server uses it, including a screen that reports being locked

It does **not** model latency or packet loss, Tailscale itself, the pairing handshake's cryptography, or a wrong passcode.

The supervisor's external programs are replaced through the seams it already has (`GO_IOS`, `TUNNEL_PY`, `TUNNEL_PYTHON`, and a fake `ip` and `tailscale` first on `PATH`). Simulated phones have UDIDs starting with `SIM`, and the supervisor's process patterns include the UDID, so running the suite on a machine that is also serving a real phone cannot touch the real session.

**Linux gives full coverage.** Two phones need two loopback addresses, and an unreachable phone needs connections that time out; macOS offers neither on loopback. On macOS those scenarios are reported as skipped, not passed.

### Checking that a test can fail

A scenario that cannot fail proves nothing. `SIM_DEVICE_DIR` points the lifecycle suite at another copy of `device/`, so you can break a behaviour on purpose in a copy and confirm the scenario guarding it goes red:

```bash
cp -R device /tmp/device-broken        # then edit /tmp/device-broken/supervisor.mjs
SIM_DEVICE_DIR=/tmp/device-broken npm run test:lifecycle
```

## A real phone

`e2e/live-check.mjs` is the same list of situations for a real phone, with a person doing the physical part. Run it on the server. `--yes` runs it unattended, which is only meaningful against the simulator.

## Conventions

- **No work at import time.** Every module can be imported by a test without starting anything. Programs check `process.argv[1]` before running `main()`.
- **Dependencies are passed in.** `createTaskRunner({ store, devices, supervisor, startAgent, … })` and its siblings take what they need as arguments, which is what lets the task lifecycle be tested without a phone.
- **The server has no npm dependencies.** `server/` and `device/` use only Node's standard library. `agent/` needs `sharp` and `dotenv`.
- **stdout is data.** The supervisor prints exactly one JSON value, or one `RUNNER_URL=` line, on stdout. Everything for people goes to stderr.
- **Messages for the person are written where the cause is known.** `server/src/preflight.mjs` and `server/src/task-runner.mjs` produce the sentences Claude relays; a new failure mode gets its own sentence rather than a generic one.

## Making a change

- **A test that fails without it.** For behaviour of the phone-facing code, add a scenario to `device/test/lifecycle.test.mjs`; if the simulated phone cannot express the situation, extend `device/test/sim/phone.mjs`.
- **Simulated behaviour comes from measurement.** A rule added to the simulated phone says in the file what was observed on a real phone, and when.
- **Say what was verified and how.** "Ran on an iPhone 15 Pro, iOS 27, on cellular" is useful; if something could not be tried on a real phone, say so.
- **A change to how the agent behaves is measured** on iOSWorld before and after (`evals/phone-agent/`), and the run filed under `evals/baselines/`.
- **One logical change per commit**, with a message that says what changed and why. ESLint decides formatting (`npm run lint:fix`); comments explain why, not what.

## Adding a model

Add a line to `MODELS` in `server/src/models.mjs` with its provider. Mark it `verified` only after it has driven a real phone through a task. The provider's API key goes in `keys.env`. Add its price to `evals/lib/prices.mjs`, and check that the provider accepts what the agent sends: `node scripts/check-models.mjs <id>` makes one small paid request with an image and a tool, through the agent's own adapter, and sends the tool's result back.

The menu holds one model per family. When a newer one replaces a model, move the old line to `SUPERSEDED` in the same file, pointing at its replacement, rather than deleting it: people have the old id stored as their default, and it must keep working. Keep its price in `prices.mjs`, so that old records still price. The tests in `server/test/task-runner.test.mjs` list every id the menu has held. A hybrid entry also names the agent's model spec (`agentModel`), its extra flags (`agentArgs`) and every provider whose key it needs (`keys`); see `hybrid-decisions` and `hybrid-jev`.

## Building the runner and go-ios

```bash
runner/build.sh --simulator      # compile check, no signing
scripts/build-go-ios.sh          # needs Go
```

See [install-phone.md](install-phone.md) and [install-server.md](install-server.md).

## Layout

See [structure.md](structure.md) for why the repository is laid out the way it is.
