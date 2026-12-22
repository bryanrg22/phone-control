# Operations

## What the server says about the phone

`get_phone_status` (and the start of every task) reports one of these. Each was produced on a real phone before it got its own message.

| State | What it means | What to do |
| --- | --- | --- |
| `standby` | Reachable, nothing running on it. The normal resting state | Nothing. A task can start |
| `ready` | Automation is running (a task is in progress) | — |
| `waking` | A start is in progress | Wait a few seconds |
| `waiting_on_phone` | The start is stuck on something only you can do | Unlock the phone; enter the passcode if it asks to allow automation |
| `needs_wifi` | On cellular with no warm connection | Join Wi-Fi once. After a task has started, cellular works again |
| `unreachable` | Nothing answers: switched off, out of battery, or restarted and not yet unlocked | Unlock it once and check Tailscale is on |
| `needs_attention` | The last start failed for a reason you can fix | Follow the message: usually unlock and try again |
| `needs_setup` | The phone is registered but was never paired with the server | Finish [install-phone.md](install-phone.md), step 4 |
| `not_enrolled` | No phone is registered for this person | `phonectl device add` |

### A phone that is not set up

Tasks always run on the **registered** phone, not on whichever device the chat is open on. Asking from an iPad, a computer, or a second phone signed in to the same Claude account drives the registered phone, wherever it is.

What happens when setup is incomplete, and how sure that is:

| Missing | What the chat is told | Basis |
| --- | --- | --- |
| Not registered | The connector cannot be added at all: a connect code exists only for a registered phone | Tested |
| Never paired with the server | `needs_setup`, immediately; a task is refused without touching the phone | Tested against the simulated phone |
| Paired once, but the phone no longer accepts the server | The task fails within seconds: the phone would not accept the server's connection | Tested against the simulated phone |
| Tailscale not installed, or off | `unreachable`: nothing answers at the phone's address | Measured for a phone that was switched off or not yet unlocked after a restart. A phone without the VPN should look the same to the server, but that exact case was not measured |
| Runner not installed, or its signing expired | The start fails after the session attempts run out (a few minutes) with a general "automation would not start" message. It does not say the runner is missing | From reading the code. **Not measured on a real phone** |
| Developer Mode off | Unknown. If the phone refuses the tunnel port as it does on cellular, the chat would be told the phone needs Wi-Fi, which would be wrong | **Not measured** |

The last two need a real phone to pin down, so they do not yet have their own messages.

## Behaviour worth knowing

- **Starting needs Wi-Fi; continuing does not.** iOS accepts a new tunnel only on Wi-Fi. An existing tunnel keeps working on cellular.
- **A warm tunnel does not survive the phone sleeping for long.** In testing it lasted between ten minutes and two hours. The next task rebuilds it, which takes a few seconds on Wi-Fi and is refused on cellular.
- **A locked phone cannot start a task**, and locking the phone during a task ends the task. The session itself survives locking, so the server reads the screen to notice.
- **After a restart** the phone is unreachable until it is unlocked once, and the first start asks for the passcode.
- **Switching the phone off** during a task is noticed because the runner stops answering; the server then cleans up its own side.
- **One task at a time per phone.**
- **The Stop button in the chat**: the app sends `notifications/cancelled` for the call it gave up on. The server ends that call if it is still waiting and stops the task 3 seconds later, unless another status check arrives first (a chat that cancels one call and at once makes another keeps its task). In the server log: `chat cancelled a call (request N, …)`; in the task's trace: `STOP: the chat cancelled a call`.
- **Before the agent's first look**, the server clears another app's banner from the top of the screen and, if the chat app that asked for the task (`CONNECTOR_RETURN_APP`, the Claude app by default) is the app in front, presses Home and checks that the app is no longer in front. A press that did not take is repeated, up to three in all (it has happened: `run_mxybyd6d01`, cause not known). A task started from the phone would otherwise begin on the chat's own screen. Any other app in front is left as it is. In the trace: `prepare_screen  com.anthropic.claude was in front: left it for the Home screen`, with `(it took 2 Home presses)` when one was not enough; if three were not, the step is listed under PROBLEMS.
- **The agent is given the phone's own list of installed apps**, read over the tunnel (`supervisor.mjs --list-apps`; about 6 s for 258 apps). The first task after a restart waits for it; after that the list in hand is used and it is read again after a task once it is ten minutes old, so an app installed just now can be opened by name from the second task on. If the phone cannot be read the task runs on a built-in list and the trace says so (`list_apps` under "what went wrong"). `PHONE_CONTROL_APP_LIST=0` turns it off.
- **A status check waits until the task needs the chat**: it answers when the task finishes, asks a question, begins to drive the phone, or (before that) has a new message for the person such as "unlock your phone"; otherwise after 20 seconds (`STATUS_WAIT_MS`), with the newest step. A new step does not end the wait. This is for the Stop button, which the app can only announce while a check is waiting: when every step ended the wait, one was waiting for 47-80% of a task; now it is about 20 seconds of every 22.
- **If the chat stops asking** about a running task for 20 seconds (`abandonMs`, `CONNECTOR_ABANDON_SECONDS`; 15 if a check's connection was cut off mid-wait), the server ends the task. The count starts when the last check stopped waiting and never runs while one is waiting. This is the fallback for a Stop pressed between two checks and for an app that goes away without saying so. The number comes from measurement: between a tool's answer and the chat's next call, eight chat models took 1.5 s at the median and 13.9 s at most over 5,376 calls, and real tasks 2.2 s at the median and 3.8 s at most over 78.
- **Which program is calling** is in the log and the record: the handshake line names the client and what it says it can do (`initialize (protocol …, client <name> <version>, can: …)`), and each call in a task's `server.jsonl` carries its JSON-RPC request id, the caller's `user_agent` and whether it asked for progress.
- **Long before that, the phone is kept still.** When no status check has been waiting for 5 seconds (`holdAfterMs`), or at once when Stop was pressed with no check waiting, the server asks the agent to hold by placing the file `agent-hold` in the task's private folder. The agent looks for it before every action and at the top of every step: held, it sends the phone nothing and asks the model nothing. The next status check removes the file and the agent carries on from a fresh look at the screen. An action that was held is not sent afterwards (the screen it was chosen for may be gone); the model is told so and looks again. In the trace: `HELD the phone is kept still` with the reason, then `RELEASED the agent carries on` with how long it lasted; in the agent's log, lines starting `[hold]`. An agent held for 10 minutes ends by itself: the server ends an unfollowed task within 20 seconds, so a hold that long means the server was restarted under it.
- **Both volume buttons on the phone** stop it at once. The agent notices on its next request to the phone and ends without asking the model again; the task ends as `stopped`, the chat app is brought back to the front over the tunnel, and the chat's next status check says where it stopped.
- **Every agent step goes to the journal**: `journalctl -u phone-control | grep 'run <run id> |'` shows what each step chose, by which model, and what happened, with a timestamp per line. Text only, never a screenshot; it does include what the agent read on screen and typed. `CONNECTOR_AGENT_LOG=0` in `phone-control.env` turns it off.

## Day to day

```bash
systemctl status phone-control
journalctl -u phone-control -f                      # what the server is doing
ls /var/lib/phone-control/logs/                     # server.log, tunnel and session logs
phonectl runs                                       # the tasks on record, newest first
phonectl trace <run id>                             # everything that happened in one
curl -s http://127.0.0.1:8788/healthz
```

See what the server sees, by hand (read-only):

```bash
cd /opt/phone-control
set -a; . /etc/phone-control/phone-control.env; set +a
node device/supervisor.mjs --status       --address <address> --udid <UDID>
node device/supervisor.mjs --screen-state --address <address> --udid <UDID>   # only while automation is running
```

Start and stop automation by hand:

```bash
node device/supervisor.mjs --once    --address <address> --udid <UDID>
node device/supervisor.mjs --suspend --address <address> --udid <UDID>
```

Checking reachability: use `nc -vz <address> 49152` (open on Wi-Fi, refused on cellular) and `tailscale status`. Do not use `ping`; iOS does not answer it over a VPN, so it reports total loss on a healthy connection.

## What happened in a task

Every task leaves a folder in `/var/lib/phone-control/runs/<run id>/`, written as the task runs:

| File | Contents |
| --- | --- |
| `run.json` | What was asked, in full; by whom; the model; the release, commit and fingerprints of the code that ran it; how it stands and how it ended |
| `server.jsonl` | Every step the server took, in order, each with when it started and how long it took: each call from the chat (every status check included), starting automation with each reading of the phone, the screen check, the agent's start and exit, the watch readings, why a task was stopped, returning to the app, putting automation down |
| `bringup.log` | The supervisor's own account of starting automation for this task |
| `agent.log` | Every line the agent wrote, whole, with a timestamp |
| `agent/` | The agent's record ([agent/README.md](../agent/README.md)): every model request and response, every tool call, every request to the phone, every screen |

```bash
phonectl runs                       # run id, when, status, steps, how long, model, task
phonectl trace <run id>             # one timeline of the whole task, then what went wrong and what is missing
phonectl trace <run id> --all       # every record: each request to the phone and each watch reading too
phonectl trace <run id> --payloads  # arguments and answers at length
phonectl trace <run id> --json      # the same, for a program
```

A trace ends with two lists and a verdict, and they answer different questions. **Problems** are what went wrong in the task: a request to the phone that failed and why, a tool error, a chat that stopped checking. **Gaps** are what is wrong with the record itself: a step that started and never ended (the server or the agent died there), a stored file that is missing or no longer matches its hash, a line that cannot be read, a count that does not add up. The verdict is about the record: `complete`, `incomplete`, `damaged`, or `running`. A failed task with a complete record is the normal case, and the useful one. The exit code is 0 for complete, 1 for incomplete or still running, 2 for no such run, 3 for damaged.

Every step is written when it starts as well as when it ends, so a task that hangs or is killed shows where: the step is listed as "started, never ended".

A task whose phone dropped off the network at step 2 (a scripted phone, from the test rig). The failed request is named with its cause, and the record itself is complete:

![phonectl trace of a task whose phone stopped answering: the timeline, three problems including "ECONNREFUSED", no gaps, record complete](media/trace-phone-dropped.png)

The same task with the agent killed outright at step 2. The record is incomplete, and says which step never ended:

![phonectl trace of a task whose agent was killed: the model request of step 2 is listed as never ended, record incomplete](media/trace-agent-killed.png)

A task the server refused to start (too long, an unknown model, the phone not ready) has no folder: it is one line in `runs/refused.jsonl`, with what was asked and why it was refused (`tail -1 /var/lib/phone-control/runs/refused.jsonl | jq .`). The file is kept to about 2 MB.

The screens are in `agent/blobs/sha256/`, and `agent/transcript.md` shows them in order with what the model said. To look at a task on your own machine, copy its folder: `scp -r <server>:/var/lib/phone-control/runs/<run id> .` and run `node server/bin/phonectl.mjs trace <run id> --dir .`

Records are removed after 14 days, and the oldest go first when all of them pass 2 GB (`PHONE_CONTROL_RUN_KEEP_DAYS`, `PHONE_CONTROL_RUN_MAX_MB`). A task in progress is never removed. `PHONE_CONTROL_RUN_RECORDS=0` keeps none. A record holds what was on the phone's screen: see [SECURITY.md](../SECURITY.md).

## Updating

```bash
cd /opt/phone-control
git pull
npm ci --omit=dev
systemctl restart phone-control
```

From your own machine, `npm run check:deployed -- https://<your address>` compares fingerprints of your checkout with what the server reports it is running, and says when the server's files changed without a restart.

A restart does not end a warm tunnel. Do not restart while a task is running.

**After a change to a tool's wording, start a new conversation, or reconnect the connector.** The chat app reads the tool list when it connects and may keep it; the server has no way to tell it the list changed. A conversation can go on working from the old descriptions (seen: a Claude Code session still holding the old wording an hour after a deploy; and three connections of 14 in two days that never asked for the list). The server accepts what either wording produces.

## Where things are

| Path | Contents |
| --- | --- |
| `/etc/phone-control/phone-control.env` | Settings. Not secret |
| `/etc/phone-control/keys.env` | Model API keys. Mode 600 |
| `/etc/phone-control/devices.json` | Registered phones |
| `/etc/phone-control/connector.json` | Assistant credentials, hashed |
| `/etc/phone-control/prefs.json` | Your default model |
| `/root/.pymobiledevice3/remote_<UDID>.plist` | The pairing record. A credential |
| `/var/lib/phone-control/` | Logs, what the agent was asked to remember |
| `/var/lib/phone-control/runs/` | One folder per task: the full record of what happened (see above). Holds screenshots of the phone |

Back up `/etc/phone-control/` and `/root/.pymobiledevice3/`.

Tasks in progress are held in memory, so do not restart the server during a task. The unit is set up to leave child processes alone on restart (that is what keeps the tunnel warm), which means a task's agent and its automation session would be left running with nothing tracking them. This case has not been tested. If it happens: `pkill -f agent/agent.mjs`, then `--suspend`.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Claude: "Couldn't reach this address" | The address is not HTTPS on port 443, or Funnel is off (`tailscale funnel status`) |
| `--once` fails with a handshake error that mentions trust or ciphers | Python older than 3.13, or the server's hostname does not match the pairing record |
| `--once` prints `NOT PAIRED` or `TUNNEL REFUSED` | No pairing record for this phone in `/root/.pymobiledevice3/`, or the phone no longer accepts it. Pair again |
| `--once` fails with `can't assign requested address` and a port of `0` | The developer disk image is not mounted. Unlock the phone and try again; the server needs internet access to fetch the image |
| `--once` reports the session was authorised and then nothing | The phone is locked or showing the passcode prompt |
| go-ios exits immediately with "device not found" | `usbmuxd` is not running (`systemctl start usbmuxd`) |
| The banner stays after a task | Run `--suspend`. Then check the log for `SUSPEND FAILED` |
| A task failed or did something odd | `phonectl trace <run id>`: the timeline, then the problems it lists. A request to the phone that failed is shown with its cause (`ECONNREFUSED`, a timeout, the runner's status code) |
| A trace says a step "started and never ended" | The server or the agent stopped during that step. `journalctl -u phone-control` around that time says whether the server restarted |
| Everything stopped working about a week after setup | Free Apple developer account: the runner's signing expired. Rebuild and reinstall |

## Checking a real phone

`e2e/live-check.mjs` walks through the situations above with you holding the phone, and records what the server saw at each step:

```bash
node e2e/live-check.mjs --list
node e2e/live-check.mjs --email you@example.com
```
