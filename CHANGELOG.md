# Changelog

## Unreleased

- **The agent can open any app the phone has, by name.** A real phone used to get a fixed list of 58 app names, so an app outside it could not be opened by name at all: asked to do something in Best Buy (2026-12-21), the agent had no "open Best Buy" and never opened it. The server now reads the phone's own list of installed apps over the tunnel (no runner, nothing shown on the phone; 258 apps in 5.9 s on an iPhone 15 Pro) and hands it to the agent, joined with the apps Apple ships. Built-in names of apps the phone does not have are no longer offered. The list is kept in memory, per phone: the first task after a restart waits for it, later ones do not, and it is read again after each task once it is ten minutes old. `openApp` also accepts a name written differently ("BestBuy", "best buy"). **The names of your installed apps now reach the model provider and the task's record**, inside the agent's prompt; `PHONE_CONTROL_APP_LIST=0` keeps to the built-in names ([SECURITY.md](SECURITY.md)).
- **A task started from the phone no longer begins inside the chat that asked for it.** The agent's first look was at whatever app was in front, and for a task started from the Claude app on the phone that is the Claude app, showing a conversation about the task itself. In the same Best Buy run the agent spent fifteen steps tapping the chat's own controls. If the chat app (`CONNECTOR_RETURN_APP`) is in front when a task starts, the server now presses Home once and checks that it left, then clears the banner that leaving it drops down. Any other app in front is left alone, as before: the task may be about it.

- **The Stop button in the chat stops the phone in about 3 seconds.** When Stop is pressed, the Claude app tells the server it cancelled a call (`notifications/cancelled`) and keeps the connection open. The server logged that notice and did nothing with it, so only the 30-second silence rule applied: in the run that showed it (2026-12-21) the agent took six more steps over 25 seconds, until it was stopped on the phone. The notice now ends the status check that was waiting and stops the task 3 seconds later unless another status check arrives first. The trace shows the notice (`chat.cancelled`) and the stop.
- **A task stopped on the phone says so, at once, and the person is put back in the chat.** When both volume buttons end automation, the agent's next request to the phone is refused. It used to hand "Error: fetch failed" to the model, which kept trying and then wrote its own account of what had happened. Now the agent asks the phone once more and, if it is gone, ends without another model request; the server asks the supervisor why and ends the task as **stopped** with "Automation was stopped on the phone itself (both volume buttons were held), so the task ended at step N." The chat app is then brought to the front over the tunnel, which needs no runner (it was skipped before: the runner that did it was the thing that had just been stopped).

- **Every task leaves a full record on the server**, and `phonectl trace <run id>` shows it as one timeline (`phonectl runs` lists them). Kept per task in `<state dir>/runs/<run id>/`: what was asked, in full; each call from the chat; every step the server took, with when it started and how long it took; the supervisor's own account of starting automation; the agent's whole log; every model request and response, every tool call, every request to the phone and every screen. One trace id runs from the chat's call through the server to each of the agent's records (the agent is handed it as a W3C `traceparent`). Each step is written when it starts as well as when it ends, so a task that hangs or is killed shows where. A request to the phone that fails is recorded with its cause, not only "fetch failed". The trace ends with what went wrong in the task, what is missing from the record, a verdict on the record (complete only when nothing is missing and every stored file matches its hash) and what was not checked. **This is on by default and holds screenshots of the phone**; it stays on the server, is removed after 14 days or past 2 GB, and `PHONE_CONTROL_RUN_RECORDS=0` turns it off ([SECURITY.md](SECURITY.md), [docs/operations.md](docs/operations.md)). Before, the server kept the first 80 characters of a task and 400 of each agent line, and nothing of what the model saw or said unless `AGENT_TRACE_DIR` was set.
- **The phone agent is restructured** into modules with one job each (`agent/README.md`), and keeps only what runs on a real iPhone: the Maestro, simulator-shortcut, research-mode, local-model, action-guard, procedure, database-check, memory and history paths are gone (memory and history were shared by every user of a server).
- **Fixes found by running the agent on iOSWorld's apps:** the element list sent with every screenshot dropped time-picker wheels and text-field contents (they carry values, not labels) and any label containing "AM" or "PM", so models could not see an alarm's time and the no-progress stop aborted runs that were progressing; hideKeyboard reported success without checking; typeAndSubmit could report a message sent when it was not.
- **A step stops at its first failed action** and at taskComplete or taskFailed: before, an action queued after taskComplete still ran.
- **No Home press when a task starts**: it pulled the person out of the app they were in.
- **The conversation no longer grows with every step** (older screens drop their element lists), Claude requests read the conversation from the prompt cache, and OpenAI requests keep the model's reasoning across steps.
- **The server reads the agent's events as JSON** instead of scraping its output.
- **A full record of a run** (`--trace-dir`; on the server, `AGENT_TRACE_DIR`): every model request and response, every tool call and every screen, in OpenTelemetry GenAI field names. Assistant evals record each model and judge call's exact request and response too.
- **Connector evals:** a model can play the user from a written instruction (τ-bench's method), for conversations a fixed script cannot follow; `hitl-two-questions` uses it, with an order-based check (`answers_after_user`) instead of turn-pinned ones. Claude assistants now use prompt caching, as OpenAI's do on their own. `compare.mjs` sets runs side by side by pass rate, steps, time, cache use and cost. Test records store raw model exchanges compressed.
- **Phone-agent evals on iOSWorld** (`evals/phone-agent/`): the agent on iOSWorld's 26 apps and 133 tasks, scored by iOSWorld's own judge.

## 0.2.0 — 2026-10-15

- **Connector evals** (`evals/`): real Claude talks to the real server with a simulated phone; graded by code checks and a judge from another model family, over several trials. First baseline: Claude Opus 5.5 passed 42 of 42.
- **Fix:** after a start failed because the phone was locked, the status check said the phone was ready, so the assistant retried. The clean-up after a task no longer erases why a start failed. Found by the connector evals.
- **Security:** the server refuses requests addressed to any host but its own (DNS-rebinding protection, required by the MCP transport spec; found by the official conformance suite).
- The server no longer claims MCP protocol 2026-07-28, which it does not implement.
- **Versions:** the server reports its release, exact commit and a fingerprint of the tool list (to Claude and at `/healthz`).
- **CI:** MCP conformance suite, a committed snapshot of the tools Claude sees, the eval harness's self-test, and a macOS build of the runner.
- **Test records:** `npm run test:record` files every suite's output and eval evidence under `test-results/v<release>/`.

## 0.1.0

First release. One path: you ask Claude, your own server drives your un-tethered iPhone, and the answer comes back to the chat.

- MCP server with OAuth 2.1 sign-in (dynamic client registration, PKCE, single-use connect codes)
- Tools: `get_phone_status`, `run_phone_task`, `get_run_status`, `answer_question`, `stop_run`, `set_default_model`
- Task lifecycle that starts automation for a task and always ends it afterwards
- Per-task and per-person choice of the model that drives the phone
- Device supervisor: tunnel, session start and stop, lock and network state, warm reattach
- A phone that was never paired with the server is reported as such at once, instead of after minutes of retries
- `phonectl` for registering phones and creating connect codes
- Simulated phone and lifecycle suite; whole-path test; guided check for a real phone
- Build scripts for the on-phone runner and the patched go-ios
