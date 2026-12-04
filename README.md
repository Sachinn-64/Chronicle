# Chronicle

**Find, resume and hand off your Claude Code and Codex sessions, even after closing a terminal, a crash or a restart.**

[![npm](https://img.shields.io/npm/v/chronicle-dev)](https://www.npmjs.com/package/chronicle-dev) [![license](https://img.shields.io/npm/l/chronicle-dev)](LICENSE)

You run Claude Code in five terminals across three repos. You close them, or your Mac restarts. Which conversation was which, and where did each one stop? Chronicle keeps track of every session on your machine, shows which ones are running or crashed, tells you what each was doing, and reopens the exact conversation with one key.

```
$ chronicle status
● 2 running   ! 1 crashed   ○ 14 paused · 17 total

api  ~/code/api
  ID        AGENT   TITLE                     BRANCH    STATUS          LAST ACTIVE  TTY
  d24bb507  Claude  Fix rate limiter          feat/rl   ! interrupted   2h ago       —
  9cfe4e8b  Codex   Add pagination            main      ● active        just now     ttys004

Run 'chronicle recover' to see what the crashed sessions left behind and bring them back.
```

Everything stays on your machine. Chronicle reads the agents' files, never changes your repos, and only writes to `~/.chronicle` (plus the few places listed under [What Chronicle writes](#what-chronicle-writes)).

> **Status:** early, but complete for Claude Code on macOS and Linux. Codex support is built from the Codex source code and hasn't been tried on a real Codex install yet; if you use Codex, please report what you see.

## Install

Requires Node.js 20+ on macOS or Linux. Windows isn't supported yet.

```bash
npm install -g chronicle-dev
chronicle init              # set up ~/.chronicle and import existing sessions
chronicle                   # open the dashboard
```

Optional, once:

```bash
chronicle mcp install       # let Claude Code and Codex share project memory and search past sessions
chronicle monitor install   # crash alerts and conflict warnings in the background
```

`chron` works as a short alias. `<id>` anywhere below can be the start of a Chronicle id, an agent's own session id, or part of the title (`chronicle resume "rate limiter"`). Set `CHRONICLE_HOME` to keep data somewhere other than `~/.chronicle`.

---

## What it does

### Dashboard

Run `chronicle` with no arguments for a full-screen view of every session. Pick one with the arrow keys to see what it set out to do, the last thing you asked, where the agent stopped, its open to-dos and the files it changed. Then press one key:

| Key | Action |
|---|---|
| `enter` | resume here |
| `w` | resume in a new terminal window |
| `f` | fork (a new branch of the conversation; the original stays as it was) |
| `h` | hand off to the other agent with its context |
| `s` | save a checkpoint |
| `d` | mark done / reopen |
| `tab` | switch view: all, running, crashed, this project |
| `/` | filter by title, project, branch or id |
| `r` | reload |
| `?` | help |
| `q` | quit |

### Find and resume

```bash
chronicle list --project api --status paused
chronicle show d24b                     # what it did, where it stopped, repo state, history
chronicle resume d24b                   # reopen the original conversation here
chronicle resume d24b --new-window      # in a new Terminal/iTerm/WezTerm/kitty window
chronicle resume d24b --fork            # branch it instead of continuing it
```

Resume uses each agent's own mechanism (`claude --resume`, `codex resume`), so you get the real conversation back, not a summary. It refuses to resume a session that's still running somewhere else, and it never switches git branches for you.

### Crash recovery

When an agent dies without exiting cleanly (crash, `kill -9`, reboot), Chronicle marks the session `interrupted`. `chronicle recover` shows each crashed session: what it was doing, where it stopped, and which files it changed that are still uncommitted. Then it offers to resume it, fork it, hand it to the other agent or mark it done. `chronicle recover --all` reopens every one of them, each in its own window.

### Transcript archive

Claude Code deletes transcripts after 30 days by default. Chronicle keeps a gzipped copy of every transcript in `~/.chronicle/archive`. If the original is gone, `chronicle resume` puts the copy back where the agent expects it and resumes as normal. Turn it off with `chronicle config set archive.enabled false`.

### Search

```bash
chronicle search why did we switch to WAL
chronicle search rate limit --project api --agent codex
```

Full-text search over every prompt and reply in every session (SQLite FTS5, stemmed), plus your project memory. All words must match; the last one can be a prefix.

### Handoff between agents

```bash
chronicle handoff d24b --to codex -m "finish the retry tests"
chronicle handoff --to claude          # the running session in this directory
```

Chronicle builds a context package from the session: the task, your latest requests, where the agent stopped, its to-dos, the files it changed, what's uncommitted now, recent commands and the project memory. Then it starts the other agent with that package as its first prompt. Handing off to the same agent works too, which is useful when a conversation has run out of room. Use `--print` to see the prompt or `--json` for the package. Packages are kept in `~/.chronicle/handoffs/`.

The package is built only from evidence: the user's own prompts, the agent's actual tool calls, and git. There's no AI summarising, so nothing is made up.

### Shared project memory

Decisions, conventions, known issues, notes and to-dos that every session and agent should know about:

```bash
chronicle memory add -k decision "Migrations are forward-only; never edit a shipped one"
chronicle memory add -k convention --global "Docs use short, plain sentences"
chronicle memory                        # this project's memory
chronicle memory export >> AGENTS.md    # as Markdown, if you want it in the repo
```

With `chronicle mcp install`, Claude Code and Codex get these tools through MCP:

| Tool | What the agent can do |
|---|---|
| `chronicle_project_memory` | read this project's decisions, conventions and known issues |
| `chronicle_remember` | save something a future session (of either agent) should know |
| `chronicle_forget` | remove a memory that's wrong |
| `chronicle_search` | search past conversations of both agents |
| `chronicle_list_sessions` | see what's running, paused or crashed |
| `chronicle_session_context` | get the full context of another session to continue its work |

So a decision Claude makes on Monday is in front of Codex on Tuesday, with no copy-pasting.

### Checkpoints

`chronicle save -m "tests passing"` records the session's context and the repository state (branch, commit, uncommitted files). Chronicle also saves one automatically before every handoff and when it finds a crash. They show up in `chronicle show`.

### Background monitor

`chronicle monitor` checks every 30 seconds (or run it as a login service with `chronicle monitor install`). It:

- sends a desktop notification when a session crashes, and saves a checkpoint of its state
- warns when two running sessions are editing the same files, or share a branch in the same checkout
- keeps the archive and the search index up to date

It only reports. It never stops, resumes or changes a session.

### Sync between machines

```bash
chronicle sync --dir ~/Dropbox/chronicle   # any folder your machines share: Dropbox, iCloud, a git repo
chronicle sync status
```

Each machine writes one file, encrypted with AES-256-GCM using a key from your passphrase (scrypt). It carries project memory and the list of sessions. Memory merges both ways: the newest edit wins, and if both machines changed the same memory, the other version is kept as a note. Set `CHRONICLE_SYNC_PASSPHRASE` to skip the prompt. Transcripts aren't synced; resuming still needs the machine the session ran on.

### History and analytics

```bash
chronicle history --since 2d        # starts, crashes, exits, resumes, handoffs, checkpoints
chronicle analytics --days 7        # sessions, prompts, projects, sessions per day, crashes, resumes
```

### VS Code extension

`vscode-extension/` adds a Chronicle view to VS Code: sessions grouped by project, with resume, fork, copy command and details, plus a status bar count of running and crashed sessions. It uses the CLI, so install that first. See [vscode-extension/README.md](vscode-extension/README.md).

### Claude Code plugin

The plugin lets Claude answer "what was I working on in this repo?" or "which sessions crashed?" and hands you the command to resume one:

```
/plugin install chronicle --marketplace Sachinn-64/Chronicle
```

On Claude Code older than 2.1.275, add the marketplace first: `/plugin marketplace add Sachinn-64/Chronicle`, then `/plugin install chronicle@chronicle`.

---

## Commands

| Command | Description |
|---|---|
| `chronicle` | Dashboard (in a terminal); `status` when piped |
| `chronicle init` | Set up `~/.chronicle` and import existing sessions |
| `chronicle list` / `status` | All sessions grouped by project / only running and crashed |
| `chronicle projects` | Tracked projects with session counts |
| `chronicle show <id>` | Context, checkpoints, project memory, repo state and history for one session |
| `chronicle resume <id>` | Reopen the original conversation (`--fork`, `--new-window`, `--print`) |
| `chronicle recover [id]` | Look at crashed sessions and bring them back (`--all` opens each in a window) |
| `chronicle handoff [id] --to <agent>` | Continue in another agent with the session's context |
| `chronicle save [id]` | Save a checkpoint (`-m` for a note) |
| `chronicle done <id>` | Mark a session completed (`--undo` to reopen) |
| `chronicle search <words>` | Search every conversation and the project memory |
| `chronicle memory` | `add`, `list`, `edit`, `rm`, `export` project memory |
| `chronicle history` | Timeline of what happened to your sessions |
| `chronicle analytics` | Activity summary (alias `stats`) |
| `chronicle monitor` | Background watcher (`install`, `uninstall`, `status`, `--once`) |
| `chronicle mcp` | MCP server (`install`, `uninstall`, `status`) |
| `chronicle sync` | Encrypted sync through a shared folder (`push`, `pull`, `status`) |
| `chronicle config` | `list`, `get`, `set`, `unset`, `path` |
| `chronicle doctor` | Check the installation, agents and features |

Most commands take `--json`. For help on any command or subcommand, add `--help` or use `chronicle help`, e.g. `chronicle help memory add`.

### Command reference

`<id>` is the start of a Chronicle id, the agent's own session id, or part of the title. Where `[id]` is optional, Chronicle uses the session running in the current directory.

#### `chronicle`

Opens the dashboard when run in a terminal. When piped, it prints `chronicle status`. Keys are listed under [Dashboard](#dashboard).

#### `chronicle init`

Creates `~/.chronicle`, imports every existing Claude Code and Codex session, archives the transcripts and builds the search index. Safe to run again.

#### `chronicle list` (alias `ls`)

All sessions, grouped by project.

| Option | |
|---|---|
| `-p, --project <name>` | only this project (name or part of the path) |
| `-a, --agent <agent>` | only `claude` or `codex` |
| `-s, --status <status...>` | only these statuses: `active`, `paused`, `interrupted`, `recoverable`, `completed`, `unknown` |
| `--flat` | one table instead of grouping by project |
| `-n, --limit <n>` | at most this many sessions |
| `--json` | machine-readable output |

```bash
chronicle list -p api -s interrupted paused
chronicle ls -a codex --flat -n 20
```

#### `chronicle status`

Only running and crashed sessions, with a one-line count at the top. Takes `--json`.

#### `chronicle projects`

Tracked projects with their session counts. Takes `--json`.

#### `chronicle show <id>`

Everything about one session: what it set out to do, your recent prompts, where the agent stopped, open to-dos, files changed, commands run, checkpoints, project memory, the repository's current state and the session's history. Takes `--json`.

```bash
chronicle show d24b
chronicle show "rate limiter"
```

#### `chronicle resume <id>`

Reopens the original conversation using the agent's own resume (`claude --resume`, `codex resume`). If the transcript was deleted, it is restored from the archive first.

| Option | |
|---|---|
| `--fork` | start a new branch of the conversation; the original stays as it was |
| `-w, --new-window` | open it in a new terminal window (see `terminal.app`) |
| `--here` | use this terminal even if `resume.newWindow` is on |
| `--print` | print the shell command instead of running it |

```bash
chronicle resume d24b
chronicle resume d24b --fork -w
chronicle resume d24b --print
```

#### `chronicle recover [id]`

Lists crashed sessions with what each was doing, where it stopped and which of its changed files are still uncommitted. For each one you choose: resume, fork, hand off or mark done.

| Option | |
|---|---|
| `--all` | reopen every recoverable session, each in its own new window |
| `--json` | list crashed sessions as JSON and do nothing else |

#### `chronicle handoff [id]`

Starts another agent (or a fresh session of the same one) with the session's context as its first prompt. A checkpoint is saved first.

| Option | |
|---|---|
| `-t, --to <agent>` | `claude` or `codex` (default: the other agent) |
| `-m, --note <text>` | a note for the next agent, e.g. what to do next |
| `-w, --new-window` | start the agent in a new terminal window |
| `--print` | print the handoff prompt instead of starting the agent |
| `--json` | print the context package as JSON instead of starting the agent |

```bash
chronicle handoff --to codex -m "finish the retry tests"
chronicle handoff d24b --to claude -w
chronicle handoff d24b --print > handoff.md
```

#### `chronicle save [id]` (alias `checkpoint`)

Saves the session's context and the repository state: branch, commit and uncommitted files.

| Option | |
|---|---|
| `-m, --note <text>` | what this checkpoint is, e.g. "tests passing before refactor" |
| `--json` | machine-readable output |

#### `chronicle done <id>`

Marks a session completed so it drops out of the running and crashed lists. `--undo` marks it paused again.

#### `chronicle search <words...>`

Full-text search over every prompt and reply, plus project memory. All words must match; the last one can be a prefix.

| Option | |
|---|---|
| `-p, --project <name>` | only this project |
| `-a, --agent <agent>` | only `claude` or `codex` |
| `-n, --limit <n>` | at most this many sessions (default 10) |
| `--json` | machine-readable output |

```bash
chronicle search why did we switch to WAL
chronicle search jwt -p api -a claude -n 5
```

#### `chronicle memory` (alias `mem`)

Project memory shared by every session and agent. On its own it lists this project's memory. Kinds are `decision`, `convention`, `issue`, `note` and `todo`.

| Subcommand | Options |
|---|---|
| `memory add <text...>` | `-k, --kind <kind>` (default `note`), `-p, --project <name>`, `-g, --global` (applies to every project) |
| `memory list` (alias `ls`) | `-p, --project <name>`, `-a, --all` (every project), `-k, --kind <kind>`, `-q, --query <words>`, `--json` |
| `memory edit <id> [text...]` | `-k, --kind <kind>` to change the kind |
| `memory rm <id>` (alias `forget`) | |
| `memory export` | `-p, --project <name>`; prints Markdown |

Memory ids can be shortened to their first few characters.

```bash
chronicle memory add -k decision "Auth tokens expire after 1h"
chronicle memory add -k convention -g "Run lint before every commit"
chronicle memory list --all -k issue -q login
chronicle memory edit 4f43 "Migrations are forward-only" -k decision
chronicle memory rm 4f43
chronicle memory export >> AGENTS.md
```

#### `chronicle history`

A timeline of session starts, exits, crashes, resumes, handoffs and checkpoints.

| Option | |
|---|---|
| `-p, --project <name>` | only this project |
| `-a, --agent <agent>` | only `claude` or `codex` |
| `--since <duration>` | only the last `30m`, `12h`, `7d`, `2w`, ... |
| `-n, --limit <n>` | at most this many entries (default 30) |
| `--json` | machine-readable output |

#### `chronicle analytics` (alias `stats`)

Sessions, prompts, projects, activity per day, crashes and resumes.

| Option | |
|---|---|
| `-d, --days <n>` | how many days back (default 30) |
| `-p, --project <name>` | only this project |
| `--json` | machine-readable output |

#### `chronicle mcp`

On its own, runs the MCP server over stdio. Agents start it themselves; you don't run it by hand.

| Subcommand | Options |
|---|---|
| `mcp install` | `-a, --agent <agent>`: `claude`, `codex` or `all` (default); `--print` shows the change without making it |
| `mcp uninstall` | `-a, --agent <agent>` |
| `mcp status` | |

For Claude Code, install runs `claude mcp add --scope user chronicle`. For Codex, it adds an `[mcp_servers.chronicle]` table to `~/.codex/config.toml`.

#### `chronicle monitor`

Checks sessions on a timer: crash alerts, conflict warnings, archiving and indexing.

| Option or subcommand | |
|---|---|
| `-i, --interval <seconds>` | time between checks (default: the `monitor.interval` setting) |
| `--once` | run one check and exit |
| `--quiet` | only log notable events (used by the background service) |
| `monitor install` | run it at login (launchd on macOS, systemd on Linux); `--print` shows the service file |
| `monitor uninstall` | stop and remove the background service |
| `monitor status` | is the background monitor running? |

#### `chronicle sync`

Pulls the other machines' files, then writes this one's. It asks for a passphrase unless `CHRONICLE_SYNC_PASSPHRASE` is set. Use the same passphrase (at least 8 characters) on every machine.

| Option or subcommand | |
|---|---|
| `-d, --dir <folder>` | the shared folder; saved as `sync.dir`, so you only pass it once |
| `sync push` | write this machine's file only (`-d` too) |
| `sync pull` | read the other machines' files only (`-d` too) |
| `sync status` | machines seen and their recent sessions (`--json`) |

```bash
chronicle sync --dir ~/Dropbox/chronicle
chronicle sync
chronicle sync status
```

#### `chronicle config`

| Subcommand | |
|---|---|
| `config list` | every setting and its value (`--json`) |
| `config get <key>` | print one setting |
| `config set <key> <value>` | change a setting |
| `config unset <key>` | go back to the default |
| `config path` | where the settings file is |

```bash
chronicle config set terminal.app iTerm
chronicle config set resume.newWindow true
chronicle config set monitor.interval 60
chronicle config unset monitor.interval
```

#### `chronicle doctor`

Checks Node, the database, each agent's install and version, and which features are set up (MCP, monitor, sync, archive).

### Settings

| Key | Default | |
|---|---|---|
| `archive.enabled` | `true` | keep a gzipped copy of every transcript |
| `monitor.interval` | `30` | seconds between monitor checks |
| `monitor.notify` | `true` | desktop notifications from the monitor |
| `resume.newWindow` | `false` | always resume and hand off in a new window |
| `terminal.app` | `auto` | `auto`, `Terminal`, `iTerm`, `WezTerm` or `kitty` |
| `sync.dir` | not set | folder used by `chronicle sync` |
| `machine.name` | host name | how this machine is shown to the others |

---

## How it works

```
   CLI · dashboard · MCP server · VS Code extension · Claude Code plugin
                               │
                          CORE ENGINE
   session manager · context engine · recovery · handoff · monitor · sync
                               │
                        AGENT ADAPTERS
                 Claude Code          Codex          (Cursor: not yet)
                               │
                          STORAGE (~/.chronicle)
         SQLite (WAL) · FTS5 index · transcript archive · handoff packages
```

On every command Chronicle syncs its registry: each adapter lists the agent's transcripts (re-reading only files that changed) and its running processes, and the session manager works out each session's status from that evidence:

| Evidence | Status |
|---|---|
| process running | `active` |
| the agent's live record is left behind but the process is gone | `interrupted` (crash) |
| analysed by `chronicle recover`, conversation still available | `recoverable` |
| exited normally, or transcript gone but archived | `paused` |
| marked done by you | `completed` |
| transcript gone and no archived copy | `unknown` |

### Agent adapters

Each agent has an adapter that declares what it can do; commands check those flags and fall back clearly when something isn't supported. Adapters turn their agent's transcript into one shared event shape (prompt, reply, tool call with files and command, to-do list), which is all the context engine, search index and handoff ever see.

| Agent | Sessions | Running sessions | Resume | Status |
|---|---|---|---|---|
| Claude Code | `~/.claude/projects/<dir>/<id>.jsonl` | `~/.claude/sessions/<pid>.json`, checked against `ps` | `claude --resume <id>` from the original directory | **Verified** on 2.1.x, macOS and Linux |
| OpenAI Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`; names from `session_index.jsonl` | lock on `~/.codex/thread-writer-locks/<id>.lock`, checked with `lsof` (Codex 0.155+) | `codex resume <id>` / `codex fork <id>` | Built from the Codex source; **not yet tested** on a real install |
| Cursor | | | | Not started |

These are internal formats, not public APIs, so the adapters read them defensively and only ever read them. The locations honour `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. Codex sessions from `codex exec` and Codex subagent threads are skipped.

### Context packages

Handoffs use an agent-independent format, `chronicle.context/v1` (JSON, plus a Markdown rendering for the receiving agent). Chronicle never passes one agent's session format off as another's.

### What Chronicle writes

- `~/.chronicle/`: the database, transcript archive, handoff packages, config and monitor log.
- An agent's transcript folder, only when `resume` restores a deleted transcript from the archive (it says so when it does).
- `~/Library/LaunchAgents/dev.chronicle.monitor.plist` (macOS) or `~/.config/systemd/user/chronicle-monitor.service` (Linux), only on `chronicle monitor install`.
- Claude Code's MCP settings (through `claude mcp add`) and `~/.codex/config.toml`, only on `chronicle mcp install`.
- Your sync folder, only on `chronicle sync`.

### Data model

| Table | Holds |
|---|---|
| `projects` | name, repository path, remote |
| `sessions` | agent, native id, project, directory, branch, status, process, terminal, transcript and archive paths, timestamps |
| `session_events` | append-only audit trail: discovered, status changes, resumes, handoffs, checkpoints |
| `session_context` | context extracted from each transcript, cached by file fingerprint |
| `message_fts` | FTS5 index of prompts and replies |
| `memories` | project memory, soft-deleted so deletions sync |
| `checkpoints` | context + repository state snapshots |
| `context_packages` | handoff packages |
| `remote_sessions`, `sync_state` | what other machines reported through sync |

Versioned, forward-only migrations tracked with `PRAGMA user_version`.

## Known limitations

- **Crashes are noticed when Chronicle looks.** Any `chronicle` command checks; for alerts as they happen, run the monitor.
- **Codex crashes look like normal exits.** Codex releases its lock when the process dies for any reason, so a crashed Codex session shows as `paused`, not `interrupted`. It can still be resumed.
- **Older Codex.** Running Codex sessions are only detected on Codex 0.155+. Archived Codex sessions and `.jsonl.zst` rollouts aren't read.
- **PID reuse.** A Claude process counts as live only if it looks like `claude` and started within 5 minutes of when its record says.
- **New windows** work with Terminal, iTerm, WezTerm and kitty on macOS, and gnome-terminal, konsole, x-terminal-emulator, xterm, WezTerm or kitty on Linux.
- **Sync** carries memory and the session list, not transcripts.
- **The VS Code extension** hasn't been tried in a running VS Code window yet.

## Not built yet

- **Cursor support.** Its session data hasn't been investigated.
- **Semantic search.** Search is keyword-based (FTS5 with stemming). Searching by meaning needs an embedding model. A good local one is a 25–100 MB download per machine, and a hosted one would send your conversations to a third party, which goes against local-first. Not decided yet.
- **Windows.**

## Repository layout

```text
src/
├── core/          # sessions, context engine, archive, handoff, checkpoints, monitor, sync, config, terminals
├── storage/       # SQLite, migrations, repositories, FTS index
├── adapters/      # AgentAdapter contract, Claude Code and Codex adapters
├── mcp/           # MCP server (stdio JSON-RPC) and its tools
└── cli/           # commands, dashboard, prompts, output helpers
test/              # Vitest suites with fake ~/.claude and ~/.codex folders
plugin/            # Claude Code plugin (a skill that uses the CLI)
.claude-plugin/    # makes this repo a plugin marketplace
vscode-extension/  # VS Code extension (separate package)
```

Development: `npm install`, `npm run dev -- <command>`, `npm test`, `npm run build`.

## Engineering principles

1. Local-first; privacy and security come first.
2. Never silently modify user files.
3. Never run destructive git operations.
4. Never invent session information; context comes from evidence.
5. Keep each agent's own session identity.
6. Support many sessions at the same time.
7. Adapters declare their capabilities explicitly.
8. Recovery is visible and, where possible, safe to repeat.
9. Prefer reliable features over impressive demos.
10. Test critical paths and document platform limits.

## Platform support

| Platform | Status |
|---|---|
| macOS | Supported, used daily |
| Linux | Supported. Tested on Debian 12 (Node 20, arm64) with fake agent sessions: live and crash detection, resume, archive restore, handoff, search, memory, MCP, sync, monitor and the dashboard |
| Windows | Not supported yet: session detection relies on `ps` and `lsof` |

On Linux, install `lsof` to see which Codex sessions are running, and `notify-send` (libnotify) for crash notifications. `monitor install` needs systemd; without it, run `chronicle monitor --quiet` from your own init system.
