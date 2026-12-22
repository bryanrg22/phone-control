# The open-source Skydive clones: what Freefall's own data and source show, and what would carry over to the phone (2026-12-22)

Skydive is OpenAI's live computer use: you speak, and the pointer moves within a second or two. Several open-source copies appeared in the week of 14 December. This note checks the most used one, Freefall, and asks whether building the phone agent the same way would make it faster.

**Freefall was not run.** Its source was read at commit `67d3757` and its published benchmark files were recomputed. Everything below marked *source* or *data* comes from those files; *ours* comes from our own recorded tasks on the iPhone.

## The short answer

- Freefall's speed figure is real but narrow: it is the time of the model's first line, plus almost nothing. Its test for that figure uses a stand-in model and a simulated app.
- It drives a Mac. No clone drives an iPhone.
- On the phone the model is the smaller part of a step. About two thirds of our time goes to the phone itself: waiting for the screen to be still, reading the element tree, and the gestures.
- So copying its design whole would not help much. Three of its ideas would, and they are listed at the end.

## The three clones

| | Stars | Runs on | Needs |
|---|---|---|---|
| `walidboulanouar/freefall` | 39,160 | macOS (Windows command line, experimental) | A model key, a local model, or a ChatGPT sign-in; Screen Recording and Accessibility |
| `saadkamal/opensky` | 7,201 | macOS, Windows, Linux | A ChatGPT sign-in, a key or a local model |
| `colonelpanic8/freefall` | 340 | Linux, Windows, Android | A signed-in ChatGPT account with Skydive |

Their own CI on their own pushes to the main branch: Freefall passed 10 of its last 13, Opensky 25 of 31 that finished.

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

Model and phone add to more than 100% because some phone requests run side by side. In the second task the phone time is, largest first: checking that the screen is still, 80 checks, 18.9 s; reading the element tree, 24 reads, 14.2 s; scroll gestures, 12.9 s; keyboard checks, 6.8 s; swipes, 6.7 s; screenshots, 3.9 s.

A Mac hands Freefall a frame for free. The phone charges us about 0.8 s for a look (picture and tree) and about 0.75 s to know the screen is still, on every step.

## What would carry over, in the order our numbers suggest

None of these is built or measured. Each is a guess at where time would come back.

1. **Stop waiting for stillness when a change is enough.** We check about three times a step (18.9 s of a 91 s task). Freefall goes on at the first changed frame. iOS animates more than a Mac, so a short check after the first change is still needed; the saving has to be measured on the phone.
2. **Have the look ready.** The element tree takes about 0.6 s a read and is our largest single cost of looking. It could be fetched while the model is answering the step before, or made lighter in the runner.
3. **Several actions per LLM reply.** An LLM step costs 2.1 to 2.4 s, and 13 of 25 steps were LLM steps. Letting it write up to a few actions in one reply would remove round trips. The risk is acting on a screen that has moved; Freefall refuses a pixel target when the picture is over 1.5 s old and the area has changed.

Already ours: a decision model through the Decisions API (ours chooses the action in 126 to 148 ms, where Freefall's only checks); the element list on every step (Freefall has it in one mode only); cached prompt tokens.

Not worth copying: commands with no model (our tasks arrive as a written brief from a chat, not as a spoken word or two).

## Not checked

- Freefall running. Its install was not allowed in this session, and it would also need Screen Recording and Accessibility granted on the Mac and a model key there.
- Opensky's source and data. Only its front page and CI were read.
- Skydive itself: it is closed, and what is known of it here is from the clones' descriptions.
- Any of the three ideas on the phone.
