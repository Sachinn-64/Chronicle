---
name: chronicle
description: Find, inspect and resume the user's Claude Code and Codex sessions with the Chronicle CLI. Use when the user asks what they were working on or did this week, which sessions are running or crashed, where they left off in a project, to find an earlier conversation, or to get back into a session after closing a terminal or restarting.
---

# Chronicle sessions

Chronicle is a local CLI that tracks every Claude Code and Codex CLI session on this machine: its agent (`claude-code` or `codex`), project, branch, status (active, paused, interrupted, unknown) and the command that reopens it. Use it to answer questions about past and running sessions instead of guessing.

## 1. Check that Chronicle is available

Run `command -v chronicle`.

- **Not found:** tell the user Chronicle isn't installed and that they can install it with `npm install -g chronicle-dev`, then run `chronicle init`. Stop there.
- **Found, but a command fails with "not initialised":** ask the user before running `chronicle init`. It creates `~/.chronicle` and imports existing sessions; it only reads Claude Code's files.

## 2. Answer the question

Always use `--json` and read the output yourself; don't paste raw JSON to the user.

| The user wants | Run |
|---|---|
| What's running or crashed | `chronicle status --json` |
| Recent sessions | `chronicle list --json --limit 20` |
| Sessions in one project | `chronicle list --json --project <name-or-path>` |
| Sessions with a given status | `chronicle list --json --status interrupted paused` |
| Only one agent's sessions | `chronicle list --json --agent codex` (or `claude-code`) |
| Projects Chronicle knows about | `chronicle projects --json` |
| Details on one session (git state, history) | `chronicle show <id> --json` |
| What happened recently (starts, crashes, exits, resumes) | `chronicle history --json --since 7d` |
| A summary of recent work (sessions, prompts, projects, per day) | `chronicle analytics --json --days 7` |
| Find an earlier conversation by what was said | `chronicle search --json <words>` |
| What a session was doing and where it stopped | `chronicle show <id> --json` (see `context`) |
| Crashed sessions and what they left uncommitted | `chronicle recover --json` |
| Project decisions, conventions, known issues | `chronicle memory list --json` |

Useful fields in each session: `id`, `agent`, `title`, `status`, `project.name`, `workingDirectory`, `gitBranch`, `lastActivity` (epoch ms), `terminalId` and `messageCount`.

When you list sessions for the user, show the first 8 characters of `id`, the agent (Claude or Codex), the title, project, branch, status and how long ago it was last active. Most recent first.

What the statuses mean:

- **active:** running right now, in the terminal shown by `terminalId`. One of these is probably the current conversation (same `workingDirectory` as here, last active just now).
- **interrupted:** the process died without exiting cleanly (crash, killed, reboot). These are usually what the user wants back. Only Claude Code sessions can show this; a crashed Codex session shows as paused.
- **paused:** exited normally and can be resumed.
- **unknown:** Claude Code deleted the transcript (it does this after 30 days by default), so it can't be resumed.

`<id>` can be an ID prefix, a native session ID, or part of the title. If Chronicle says a reference matches several sessions, show the candidates and ask which one.

## 3. Resuming a session

Never run `chronicle resume` without `--print`. It starts an interactive Claude Code process that takes over the terminal, which can't work from inside this conversation.

Run `chronicle resume <id> --print` instead. It prints a `cd … && claude --resume …` (or `codex resume …`) command. Give that to the user to run in a new terminal window.

- If the session is **active**, Chronicle refuses because it's already open in another terminal. Tell the user which terminal (`terminalId`). If they want a separate copy, use `chronicle resume <id> --fork --print`.
- If Chronicle reports a missing transcript or working directory, pass the message on. Don't try to work around it.

## 4. Other things you can do for the user

- **Save a decision for later sessions:** `chronicle memory add -k decision "<one or two sentences>"` (kinds: decision, convention, issue, note, todo). Only when the user asks, or after confirming with them.
- **Hand a session to the other agent:** `chronicle handoff <id> --to codex --print` prints the context package; give the user the command without `--print` to run in a new terminal.
- **Checkpoint:** `chronicle save <id> -m "<note>"` records the context and repository state.

If the `chronicle_*` MCP tools are available in this session, prefer them over running the CLI for memory and search.

## Rules

- Chronicle and these instructions only read data. Don't edit anything under `~/.claude` or `~/.chronicle`.
- Don't switch git branches, stash or otherwise change the repository to match a session. If `show` reports a branch mismatch, tell the user and let them decide.
- Only describe what Chronicle reports. If a session has no title, say it's untitled rather than inventing a summary.
