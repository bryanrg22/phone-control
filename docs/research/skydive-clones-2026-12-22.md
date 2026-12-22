# The open-source Skydive clones: what Freefall's own data and source show, and what would carry over to the phone (2026-12-22)

Skydive is OpenAI's live computer use: you speak, and the pointer moves within a second or two. Several open-source copies appeared in the week of 14 December. This note checks the most used one, Freefall, and asks whether building the phone agent the same way would make it faster.

**Freefall was not run.** Its source was read at commit `67d3757` and its published benchmark files were recomputed. Everything below marked *source* or *data* comes from those files; *ours* comes from our own recorded tasks on the iPhone.

## The short answer

- Freefall's speed figure is real but narrow: it is the time of the model's first line, plus almost nothing. Its test for that figure uses a stand-in model and a simulated app.
- Freefall drives a Mac. One later project, `JuanQuenga/skydive-ios`, drives an iPhone, and it does so without XCTest; see "A clone that drives the iPhone" below. (This note first said no clone drives an iPhone. That was wrong.)
- On the phone the model is not the only cost. A step the small decision model takes is about 2.6 s, nearly all of it the phone (the gesture, the look, the wait for stillness). A step the bigger model takes adds 2.1 to 2.4 s of model time on top.
- So copying its design whole would not help much. What would help is listed at the end, with one idea that was tried and did nothing.

## The three clones

| | Stars | Runs on | Needs |
|---|---|---|---|
| `walidboulanouar/freefall` | 39,160 | macOS (Windows command line, experimental) | A model key, a local model, or a ChatGPT sign-in; Screen Recording and Accessibility |
| `saadkamal/opensky` | 7,201 | macOS, Windows, Linux | A ChatGPT sign-in, a key or a local model |
| `colonelpanic8/freefall` | 340 | Linux, Windows, Android | A signed-in ChatGPT account with Skydive |

Their own CI on their own pushes to the main branch: Freefall passed 10 of its last 13, Opensky 25 of 31 that finished.

## A clone that drives the iPhone: `skydive-ios` (*source*, and run once on our phone)

`JuanQuenga/skydive-ios` (created 18 December, 189 stars, Apache-2.0) was read at commit `1045601`. It is an iPhone app that controls the phone it runs on, by voice.

| | `skydive-ios` | Ours |
|---|---|---|
| Who decides | OpenAI's own Skydive service, reached with a ChatGPT sign-in at an unofficial address (`chatgpt.com/realtime/sd`). No API key works | Any model by API key; a decision model with an LLM for hard steps |
| What the model sees | A WebRTC video track of screenshots: about 8 a second, 20 a second just after an action, 3 a second when nothing changes; identical frames are skipped | One screenshot and the element list per step, in a new request each time |
| What comes back | Batches of commands (`computer.click`, `drag`, `scroll`, `text`, `press`) on a data channel. The app tells the service it is a Mac and maps the mouse to touches | One action per request |
| How it touches | Apple's Device Hub services from Xcode 27 (`com.apple.coredevice.hid.indigo`, `hid.universalhidservice`), reached through a VPN inside the app that loops back to the same phone | The XCTest runner on the phone, reached from the server over the tunnel |
| "Automation Running" banner | None, because no XCTest session is opened | Always, because the runner is an XCTest session |
| Element list | None. It finds controls from the picture alone; its README warns a tap can hit the wrong target | Yes, about 0.6 s per look |
| Needs | iOS 27, Xcode 27, a paid developer team (Network Extension), Developer Mode, a ChatGPT account with Skydive. Its VPN can drop Tailscale | Tailscale, the server, an API key |

Its README says it tried XCTest's automation mode to read switch states and dropped it: a passcode prompt on some sessions, slow starts, and an automation indicator that sometimes stayed after Stop.

**Run on our phone (*ours*, 22 December):** built from that commit with the Xcode 27 beta, signed with a paid developer team, installed over the cable.

- **Build and signing.** The build script needs ripgrep and a Rust toolchain with the iOS targets, and passed. Signing needed an Apple account added to Xcode and Apple's updated licence agreement accepted; both are the owner's to do. Do not open the project in Xcode with the phone attached on a nearly full disk: Xcode copied 4.4 GB of the phone's symbols and filled it.
- **Pairing.** The app shows six digits, to be typed in Settings, Privacy & Security, Developer Mode, Skydive. iOS asks for the iPhone's own passcode first and for the six digits second. We typed the six digits at the first prompt and iOS counted failed passcode attempts. The source also shows each code is good for one attempt.
- **A session.** With a ChatGPT Pro sign-in, a spoken command controlled the phone. This is the owner's report; it was not filmed or timed here.
- **Our server meanwhile.** Straight after, our server reported the phone unreachable, as it would if the app's VPN had taken Tailscale's place. Which VPN was on at that moment was not looked at.

Not checked in that run: what the Dynamic Island shows while it controls the phone; the time from the end of a sentence to the first tap; wrong taps; a task longer than one command; the phone on mobile data only.

**Tried on our phone from our server (*ours*, 22 December):** a 200-line test tool on top of the public `idevice` library, run on the server over the tunnel it already holds, with no XCTest session open.

| | Device Hub, from the server | XCTest runner (today's task records) |
|---|---|---|
| Pairing | Our existing one is accepted; five touch surfaces listed | — |
| Tap | 51 ms to send; first changed video frame 165 to 190 ms later (2 taps) | 392 ms median (12) |
| Scroll (drag) | 636 ms for 30 samples, length and speed are ours to choose | 987 ms median (19) |
| Home button | 80 ms to send; first changed frame about 0.53 s later (2) | — |
| Looking, one picture | Screenshot service: 2.5 to 11 s, PNG only, 1.2 to 5 MB, through a Tailscale relay | 169 ms median, about 0.1 MB JPEG (87) |
| Looking, video | 57 frames a second, 1184 x 2576 HEVC, decodes with ffmpeg; 3.0 MB in 13 s with four screen changes | none |
| Start-up | 1.3 to 1.7 s (service list, stream, touch services, a 0.3 s wait) | 13 to 16 s from task start to the first request (3 tasks) |
| Element list | none | 622 ms median (107) |

What the test showed about the rules:

- A touch sent with the video stream closed is accepted by the service and does nothing. With the stream open it lands. So the stream is required, as `idevice` says.
- A touch sent straight after connecting the touch service also does nothing; 0.3 s later it lands.
- The stream ran 13 s with no feedback packets sent back.
- No "Automation Running" text appears in a screenshot taken during the session. What the Dynamic Island shows to the eye was not checked.

Not checked: typing; a session longer than 13 s; whether the microphone and camera are off while the stream is open (an Apple engineer's note says they are); the phone locked; Device Hub and XCTest open together; the cost of decoding this video on a one-CPU server; how a tap is aimed without the element list.

**Timed from a filmed demo, 3 frames a second, one take each:** Home 1.1 s after the speaker stops; Camera open 1.7 to 2.0 s; back to Home about 1.4 s; Voicemail from the Home Screen about 4 s. Ours takes 2.6 s for a decision-model step and 5.7 s for an LLM swipe, after about 15 s to start a task.

## Are Freefall's numbers real?

| Its claim | What the files show |
|---|---|
| 87% success (26 of 30) with GPT-6 Luna | Reproduces from the raw rows (*data*): ten tasks, three runs each, 8 of 10 tasks passed all three. Claude Haiku 5.5: 26 of 30. Gemini 3.1 Flash-Lite: 20 of 30, and it deleted a file without asking |
| Median task 3.8 s | Reproduces. It also says how small the tasks are: one or two actions each |
| Anyone can rerun it | Only the speed test. The ten tasks' wording and the program that ran them are not in the repository, only the script that draws the table |
| 1.2 to 1.7 s to the first action | From an offline test where the model is a stand-in told to answer after 1,200 ms and the app is simulated (*data*). With the stand-in set to 0 ms the first action comes at 7 to 26 ms. So the figure is the model time that was typed in; what Freefall adds is close to nothing |
| The 1.2 s end of that range | Needs its element table, which its Mac app only has in "Private mode" (one app). The default, whole-screen mode is the 1.7 s row, because a click by pixel waits about 0.47 s for a safety check (*source*, *data*) |

No file in the repository times a real model against a real app.

## How it gets its speed (*source*)

| What it does | On by default? |
|---|---|
| **Several actions per reply.** The model writes plain lines (`click X Y`, `type "text"`, `press KEY`), at most six, and each line runs when its newline arrives, before the reply has finished | Yes, for API models. Through a ChatGPT sign-in the lines arrive together |
| **A picture is always ready.** The app captures up to 4 frames a second (1,280 px, JPEG) and keeps the last 8; the model is handed the newest, with no capture step | Yes |
| **It moves on at the first change.** After the last action it waits for the first frame that differs, at most 1.5 s. It does not wait for the screen to be still | Yes |
| **Commands with no model.** "scroll down", "next tab", "press …" are matched by pattern and run at once (24 ms against 1.2 to 1.7 s) | Yes |
| **A small model checks, and never drives.** OpenAI's Decisions API answers "is this risky?" and "is the task done?". The "done?" question runs alongside the next planner request, which is dropped if the answer is yes | Yes, with an OpenAI key |
| **The risk check runs while the model is still writing** later lines. The action it checks still waits for it | Yes |
| **Reasoning off or low; replies capped at 600 tokens; no growing conversation** (one screenshot and the last 12 commands as text) | Yes, per provider |
| Prompt caching | Not used |

Where the source disagrees with its front page: "continuous frames" reach the app, but the model still gets one still picture per request; and the direct OpenAI planner opens a new connection every turn.

## Where our time goes (*ours*)

Two recorded tasks on the iPhone 15 Pro, hybrid mode (a decision model, GPT-6 Luna when needed), scrolling the Settings list:

| | `run_mxye7lu401` | `run_mxyhhk4301` |
|---|---|---|
| Steps, whole task | 14 steps, 55.8 s | 25 steps, 91.0 s |
| Per step | 4.0 s | 3.6 s |
| Decision model, per request | 148 ms (8 requests) | 126 ms (15) |
| LLM, per request | 2.4 s (8) | 2.1 s (13) |
| All model time | 22.8 s, 41% | 32.8 s, 36% |
| All requests to the phone | 36.5 s, 65% | 66.7 s, 73% |

Model and phone add to more than 100% because some phone requests run side by side.

**One step, by who takes it** (the second task; medians, and the mean phone time per step):

| A step that… | Whole step | Model | Gesture | Waiting for stillness | Element tree |
|---|---|---|---|---|---|
| the decision model takes, a scroll (11 steps) | 2.6 s | 0.12 s | 0.99 s | 0.70 s | 0.58 s |
| the LLM takes, a swipe (7 steps) | 5.7 s | 2.1 s | 0.96 s | 1.52 s | 0.62 s |

Two things in that table are particular to this task and should not be read as the usual cost:

- **The stillness wait was long because the task kept scrolling against the end of the list.** There the page bounces, and the wait was three checks every time (11 of 13). In the middle of a list the new scroll needs one check: a whole scroll measured 1.24 to 1.29 s by hand on the same phone.
- **The LLM moves lists with `swipe`, the old quick flick, not with `scroll`.** All 14 of its swipes in three recorded tasks were plain up-or-down moves of a list. A flick glides, so the wait after it was 3 to 12 checks (1.5 s on average) where a scroll needs one.

A Mac hands Freefall a frame for free. The phone charges about 0.6 s for a look (the element tree is the slow part; the picture and the screen size are read alongside it) on every step.

## What would carry over, in the order our numbers suggest

1. **Make the LLM's steps fewer or cheaper.** They cost 2.1 to 2.4 s of model time each and were 13 of 25 steps. Measured on one recorded request (not on whole tasks): without the built-in search tool, with low reasoning effort and on the priority tier, a request took 0.62 to 0.66 s where it took 1.1 to 2.5 s. The first of those three is built (web search on demand); the other two need an accuracy check and a decision about cost. Freefall's way, several actions in one reply, would remove whole round trips; the risk is acting on a screen that has moved.
2. **The LLM's swipes.** Each costs about 1.5 s more than a scroll. **Tried and did not work:** rewording the `swipe` tool to say "to move a list use scroll, which is faster". Replaying the 14 recorded requests three times each way, the model chose `swipe` 28 times of 42 as sent and 28 of 42 with the new wording. What is left is to make a plain up-or-down `swipe` behave like the new scroll in the tool itself; that changes what a swipe does (no glide) and needs testing on gestures that depend on a flick.
3. **The look.** The element tree is 0.6 s of every step and nothing else in a look is slower. It could be started while the stillness check runs, or made lighter in the runner.
4. **Going on at the first screen change**, Freefall's way, has less to give than it first looked: away from the ends of a list we already wait for one check.

Already ours: a decision model through the Decisions API (ours chooses the action in 126 to 148 ms, where Freefall's only checks); the element list on every step (Freefall has it in one mode only); cached prompt tokens.

Not worth copying: commands with no model (our tasks arrive as a written brief from a chat, not as a spoken word or two).

## Not checked

- Freefall running. Its install was not allowed in this session, and it would also need Screen Recording and Accessibility granted on the Mac and a model key there.
- Opensky's source and data. Only its front page and CI were read.
- Skydive itself: it is closed, and what is known of it here is from the clones' descriptions.
- Items 1, 3 and 4 above on the phone. Item 2's rewording was tried by replay only, on Settings screens.
