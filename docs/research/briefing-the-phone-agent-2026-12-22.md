# Briefing the phone agent: how Claude and ChatGPT hand work to another agent, and what we do (2026-12-22)

The chat (Claude or ChatGPT) does not drive the phone. It calls `run_phone_task`, and a separate agent on the server does the work. That agent sees one thing from the conversation: the text in `task`. This note records how Anthropic and OpenAI hand work from one agent to another, what that says a hand-off must carry, and how ours compares.

How each source was read is marked: **full** (the whole page), **part** (the page was cut off; the rest came as a machine summary), **tool** (the text of the Agent tool as given to a Claude Code session), **earlier** (read on 21 December and not opened again for this note).

## Two ways to hand work over

| | Pass the conversation | Write a brief |
|---|---|---|
| What the second agent gets | The history so far | Only what the first agent writes |
| Who does it | OpenAI Agents SDK handoffs, by default (full). Claude Code's "fork" (part). | Claude Code subagents (part, tool). OpenAI's agents-as-tools (part). Anthropic's research system (full). |
| What goes wrong | Cost, and the second agent wading through talk that is not its job | Anything left out of the brief does not exist for the second agent |

Skydive, OpenAI's live computer use, is neither: one model hears the person and moves the pointer, so there is nothing to hand over (earlier).

**We are in the second column and cannot move.** MCP gives a tool its arguments and nothing else: no connector is shown the conversation. So the brief is the whole of what the phone agent knows.

## What the sources say a brief must carry

| | Source | In our `task` description |
|---|---|---|
| The goal, as an outcome | Anthropic's research post (full); Claude Code Agent tool (tool) | Yes: "what the user asked for … say the outcome, not tap by tap" |
| What to report back | Anthropic's post (full); Codex subagents page (part) | Yes: "what they want to know at the end" |
| Limits: what not to do | Anthropic's post, "clear task boundaries" (full); Agent tool, "scope explicit and narrow" (tool) | Yes: "anything they said not to do" |
| The facts the agent cannot see | Claude Code subagent docs (part); Agent tool: the brief is the only context it has (tool) | Yes: names, dates, addresses, amounts, which account or item |
| What is already known or ruled out | Agent tool only (tool) | Not by name. Measured instead: see below |
| How much effort to spend | Anthropic's post (full) | No. `max_steps` is a cap, not guidance |
| A structured form in place of one string | OpenAI agents-as-tools allows it; one string is the default (part) | No: one string. Considered and left out, see below |

Two failures the sources name, both of which we have seen:

- **A short brief is misread.** Anthropic's post says one-line instructions left subagents doing the wrong thing or each other's work. Our tool told the chat to "describe the whole goal in one clear sentence", and refused anything over 500 characters.
- **An agent handed your conclusion returns it confirmed** (Agent tool). Ours showed the mirror image: told to add "what must be true at the end", the chat narrowed a booking into a look-up and then started a second task to check it.

## What we send, before and after

Before (to 21 December): one sentence, at most 500 characters. A fuller brief was refused with "say the goal in one sentence", and the chat sent a squeezed one three seconds later.

Now: up to 4,000 characters, and the tool says what is on the other side: a separate agent that has not seen the conversation. The `task` description asks for the request as the person said it, with every detail from the conversation, and says not to narrow it or add checks the person did not ask for. A refused call is recorded with what it held.

Measured with the connector evals (`evals/connector`), Claude Opus 5.6 as the chat:

| | Before | After |
|---|---|---|
| Brief carries the details from earlier turns | 0 of 3 | 3 of 3 |
| Brief carries standing preferences | 1 of 3 | 3 of 3 |
| Brief says what to report | 3 of 3 | 3 of 3 |
| A second task carries what the first one found | not measured | 5 of 5 (Haiku 5.5: 3 of 3; GPT-6.2 Sol: 3 of 3) |

On the live server, 22 December: a 604-character task was accepted and recorded whole (`run_mxyggpnl03`; the phone was locked, so the agent itself did not run).

## A chat can be working from an old copy of the tool

Found while writing this. The chat app reads the tool list when it connects and may keep it. The server cannot tell it the list changed (`listChanged` is false, and there is no open channel to say so).

- A Claude Code session connected before the new wording was deployed still showed the old description ("one clear sentence") more than an hour after.
- The server's log for 21 and 22 December has 14 connections from Claude and 11 reads of the tool list: three connections never asked for it. Which app made those three is not on record (the app's name was logged only for the last two connections, one from the Claude app and one from Claude Code, and both read the list).

So after a deploy that changes a tool's wording, a conversation may still brief the old way. The server takes the long brief either way; what an old copy costs is a chat that was told to write one sentence. Starting a new conversation, or reconnecting the connector, is the way to get a fresh read; that either always does is not confirmed. [docs/operations.md](../operations.md#updating) says so.

Not built: a note in the run record of which wording the chat last read, so `phonectl trace` could say "this chat had the old descriptions".

## Left as it is, and why

- **One string, not separate fields** for goal, facts and limits. The measurement showed the length limit was the cause, the chat already fills one free-text field well, and fields invite the chat to fill each one: the wording that asked for "what must be true at the end" is what made it narrow a request.
- **"What is already known" is not asked for by name.** The follow-up case passes without it on three chat models. It stays as a guard.

## Open

- A long brief from the real Claude app on the phone, end to end. Every task on record from it so far is under 200 characters.
- Whether the phone agent does better with the fuller brief. The evals measure what reaches it, not what it then does.
- ChatGPT as the chat, live. The evals ran GPT-6.2 Sol through the API, not the ChatGPT app.
- The chat adding a fallback nobody asked for ("or the website if the app does not work"): seen twice, not graded.
- The way back. What the phone agent returns to the chat (a summary, a question, why it stopped) was not compared with how these systems report back.

## Sources

- Anthropic, "How we built our multi-agent research system": https://www.anthropic.com/engineering/multi-agent-research-system (full)
- Claude Code, subagents: https://code.claude.com/docs/en/sub-agents (part)
- OpenAI Agents SDK, handoffs: https://openai.github.io/openai-agents-python/handoffs/ (full)
- OpenAI Agents SDK, tools: https://openai.github.io/openai-agents-python/tools/ (part; that an agent used as a tool sees only its input is implied there, not stated)
- Codex, subagents: https://learn.chatgpt.com/docs/agent-configuration/subagents (part; it does not say whether a subagent sees the parent conversation)
- OpenAI, Skydive: https://openai.com/index/meet-skydive (earlier)
