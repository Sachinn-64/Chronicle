# Chronicle

**Find and resume your Claude Code sessions after closing a terminal, a crash or a restart.**

[![npm](https://img.shields.io/npm/v/chronicle-dev)](https://www.npmjs.com/package/chronicle-dev) [![license](https://img.shields.io/npm/l/chronicle-dev)](LICENSE)

You run Claude Code in five terminals across three repos. You close them, or your Mac restarts. Which conversation was which? Chronicle keeps track of every session on your machine, shows which ones are running or crashed, and reopens the exact conversation with one command.

```
$ chronicle status
Chronicle  ~/code/chronicle
  ID        AGENT   TITLE                     BRANCH    STATUS          LAST ACTIVE  TTY
  26dcc804  Claude  README cleanup            main      ● active (busy) just now     ttys022

api  ~/code/api
  ID        AGENT   TITLE                     BRANCH    STATUS          LAST ACTIVE  TTY
  d24bb507  Claude  Fix rate limiter          feat/rl   ! interrupted   2h ago       —

$ chronicle resume d24b
```

Everything stays on your machine. Chronicle only reads Claude Code's files and never changes your repos.

> **Status:** early. Works today with Claude Code on macOS: `init`, `list`, `status`, `projects`, `show`, `resume`, `history`, `analytics`, `doctor`. Support for Codex and Cursor, search and handoffs between agents are planned (see the roadmap below).

## Install

Requires Node.js 20+ and macOS (Linux should work but hasn't been tested).

```bash
npm install -g chronicle-dev

chronicle init          # creates ~/.chronicle and imports existing Claude Code sessions
chronicle list          # all sessions, grouped by project
chronicle status        # running and interrupted sessions only
chronicle show <id>     # details, current repo state, event history
chronicle resume <id>   # reopen the original conversation in this terminal
chronicle history       # what happened recently: starts, crashes, resumes
chronicle analytics     # last 30 days at a glance
chronicle doctor        # check the installation and agent integrations
```

`<id>` can be the start of a Chronicle ID, a native Claude session ID, or part of the session title (`chronicle resume "auth"`). `chron` works as a short alias for `chronicle`.

Set `CHRONICLE_HOME` to use a different data directory.

### From source

```bash
npm install
npm run build
npm link
```

During development, run `npm run dev -- <command>` and `npm test`.

### Use it from inside Claude Code

The Chronicle plugin lets Claude answer questions like "what was I working on in this repo?" or "which sessions crashed?", and hands you the command to resume one. Install the CLI first, then the plugin:

```
/plugin install chronicle --marketplace Sachinn-64/Chronicle
```

On Claude Code older than 2.1.275, add the marketplace first: `/plugin marketplace add Sachinn-64/Chronicle`, then `/plugin install chronicle@chronicle`.

---

## Why Chronicle?

AI coding agents work in separate, short-lived sessions. Developers run several terminals at once, work across repositories, switch between agents and juggle many tasks. When a terminal closes, the editor crashes or the machine restarts, getting back to the exact working state is hard:

- Which terminal was running which conversation?
- What was the agent working on, and what was left unfinished?
- Which decisions were made, and why?
- How do I hand this task to a different agent without explaining everything again?

Chronicle adds a **local-first infrastructure layer above AI coding sessions** to answer those questions.

Chronicle is **not** a terminal multiplexer and **not** just a conversation viewer.

---

## Core Capabilities

| Capability | Description |
|---|---|
| **Session Registry** | Gives every AI session a unique identity and tracks its metadata: agent, project, repo, branch, terminal, PID, working directory, status and the agent's own session ID |
| **Exact Session Restoration** | Restores the *original* conversation through each agent's built-in resume mechanism, not a rebuilt transcript |
| **Crash Recovery** | Detects interrupted sessions after terminal, editor or machine restarts and offers safe, non-destructive recovery options |
| **Cross-Agent Handoff** | Packages task context (objective, decisions, modified files, git state, pending work) and hands it to another agent, e.g. Claude Code → Codex |
| **Context Engine** | Keeps an evidence-based structured state for each session: objectives, completed and pending tasks, decisions, rejected approaches, known bugs |
| **Global Search** | Full-text search across past conversations, summaries, decisions, commits and file references, with filters |
| **Project Intelligence** | A knowledge base for each project (architecture, conventions, decisions, known issues), shared across sessions and agents |
| **Analytics** | Local-only statistics on sessions, agents, projects, recoveries and handoffs |
| **Multi-Machine Sync** *(later)* | Encrypted sync to local or self-hosted storage, with conflict detection |
| **Background Assistant** *(later)* | Optional monitor that flags interrupted sessions, duplicate work and file conflicts. It only acts with your permission |

### Session statuses

`active` · `paused` · `completed` · `interrupted` · `recoverable` · `unknown`

### Three kinds of restoration

Chronicle treats these as separate capabilities:

1. **Conversation restoration**: reopen the agent's own session (e.g. `claude --resume <id>`).
2. **Running-process reattachment**: reconnect to a process that is still alive.
3. **Interrupted-process recovery**: rebuild the working state after a process died unexpectedly.

---

## Example Workspace View

```
WORKSPACES

Forge/
  ● Claude  - Backend architecture   feat/api           active
  ! Codex   - Database implementation feat/db           interrupted

Trinetra/
  ○ Claude  - Face recognition       main               recoverable
```

---

## CLI

The CLI is called `chronicle`, with `chron` as a short alias (`chron resume 7f3a`).

### Available now

| Command | Description |
|---|---|
| `chronicle init` | Set up Chronicle (creates `~/.chronicle/`) and import existing sessions |
| `chronicle list` | List all tracked sessions, grouped by project |
| `chronicle status` | Show running and interrupted sessions |
| `chronicle projects` | List tracked projects |
| `chronicle show <session>` | Show details, current repo state and history for one session |
| `chronicle resume <session>` | Reopen a session's original conversation |
| `chronicle history` | Timeline of session starts, crashes, exits and resumes |
| `chronicle analytics` | Sessions, prompts and projects over the last 30 days, sessions per day, crashes and resumes |
| `chronicle doctor` | Check the installation and agent integrations |

```bash
chronicle list --project api --status interrupted
chronicle resume 7f3a
chronicle resume "rate limiter" --print   # print the command instead of running it
chronicle history --since 2d --project api
chronicle analytics --days 7
```

### Planned

These are not built yet. Running them prints an "unknown command" error.

| Command | Description |
|---|---|
| `chronicle` | Interactive terminal UI |
| `chronicle save` | Create a checkpoint for the current session |
| `chronicle recover` | Detect interrupted sessions and walk through recovery |
| `chronicle handoff <session> --to <agent>` | Transfer context to another agent |
| `chronicle search "<query>"` | Search session history |
| `chronicle config` | Manage configuration |

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Language / Runtime** | TypeScript, Node.js |
| **CLI** | Commander.js |
| **Terminal UI** | Ink |
| **Database** | SQLite via `better-sqlite3` (WAL mode, foreign keys) |
| **Migrations** | Versioned SQL migrations tracked with `PRAGMA user_version`. We chose this over Drizzle: FTS5 needs raw SQL anyway, and it means one dependency less |
| **Search** | SQLite FTS5 first, vector embeddings and a vector index later |
| **Storage formats** | SQLite (registry and index), JSON (checkpoints, context packages), Markdown (summaries, project knowledge) |
| **Local API** | Fastify (only where a local API is needed) |
| **Realtime** | WebSockets (live session updates for the extension and dashboard) |
| **Process Monitoring** | Node.js process APIs, plus macOS tools (`ps`, `lsof`) where needed |
| **VS Code Extension** | TypeScript, VS Code Extension API |
| **Dashboard** *(optional)* | React, Next.js, TypeScript |
| **Testing** | Vitest |
| **Security** | Local-first, encryption for synced data, no automatic upload of code or conversations |

We avoid adding dependencies unless we need them.

---

## Architecture

```
        CLI  /  VS Code Extension  /  Agent Skills
                         │
                    CORE ENGINE
          ┌──────────────┼──────────────┐
   Session Manager  Context Engine  Recovery Engine
          └──────────────┼──────────────┘
                  AGENT ADAPTERS
          ┌──────────────┼──────────────┐
     Claude Code       Codex          Cursor
                         │
                  STORAGE ENGINE
          ┌──────────────┼──────────────┐
       SQLite       Filesystem     Search Index
                         │
                    SYNC ENGINE
                  (Local / Cloud)
```

### Core components

1. **Session Manager**: registry, identity and lifecycle
2. **Agent Adapter Registry**: pluggable adapters for each agent
3. **Process Monitor**: tracks agent processes and terminals
4. **Context Engine**: structured session state and context packages
5. **Checkpoint Engine**: periodic and event-driven snapshots
6. **Recovery Engine**: interruption detection and safe recovery workflows
7. **Project Intelligence Engine**: knowledge base for each project
8. **Search Engine**: FTS5, later semantic search
9. **Sync Engine**: encrypted sync across machines
10. **Interfaces**: CLI, VS Code extension, optional dashboard

### Agent adapters

Each agent has its own adapter, and **each adapter declares what it can do**. We do not assume every agent supports the same features. When a feature is missing, the adapter offers a clear fallback.

```ts
interface AgentAdapter {
  id: 'claude-code' | 'codex' | 'cursor' | string;
  capabilities: {
    discoverSessions: boolean;
    readTranscript: boolean;
    resumeNative: boolean;
    detectProcess: boolean;
    acceptHandoff: boolean;
  };
  detect(): Promise<boolean>;
  discoverSessions(): Promise<NativeSession[]>;
  getSessionMetadata(nativeId: string): Promise<SessionMetadata>;
  readConversation?(nativeId: string): AsyncIterable<Message>;
  resume?(nativeId: string, opts: ResumeOptions): Promise<void>;
  getProcessState?(nativeId: string): Promise<ProcessState>;
  importHandoff?(pkg: ContextPackage): Promise<HandoffResult>;
}
```

Context handoffs use a **universal, agent-independent context format**. We never pass one agent's internal session format off as another agent's.

#### Integration targets

| Agent | Native session data | Live processes | Native resume | Status |
|---|---|---|---|---|
| Claude Code | `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` | `~/.claude/sessions/<pid>.json`, checked against `ps` | `claude --resume <id>`, run from the original cwd | **Verified** on 2.1.x, macOS |
| OpenAI Codex CLI | JSONL rollouts under `~/.codex/sessions/` | Not investigated yet | `codex resume <id>` | Not verified yet (Phase 6) |
| Cursor | Not investigated yet | Not investigated yet | Not investigated yet | Not started |

These are internal formats, not public APIs, so the adapters read them defensively and only ever read them. The location honours `CLAUDE_CONFIG_DIR`.

#### Known limitations

- **Claude Code deletes old transcripts.** Its retention cleanup (`cleanupPeriodDays`, 30 days by default) removes transcript files, and Chronicle cannot restore a conversation whose transcript is gone. Those sessions show up as `unknown`. A transcript archive is the next planned feature. Until then, you can raise `cleanupPeriodDays` in `~/.claude/settings.json`.
- **Interrupted sessions are only caught while Chronicle is watching.** A session is marked `interrupted` when Claude's live record outlives its process (a crash, `kill -9` or a reboot). Chronicle only sees this when it syncs, and it syncs on every `chronicle` command. A background monitor (Phase 3) will close this gap.
- **PID reuse.** A process counts as live only if it looks like `claude` and started within 5 minutes of the time its record claims.

---

## Data Model

Chronicle stores its data in `~/.chronicle/` (SQLite database, checkpoints, context packages, project knowledge). Where possible it **points to the agent's own transcript files instead of copying them**.

| Entity | Key fields |
|---|---|
| `projects` | id, name, repository_path, remote_url, created_at |
| `sessions` | id, native_session_id, project_id, agent, terminal_id, process_id, working_directory, git_branch, status, started_at, last_activity, ended_at |
| `checkpoints` | id, session_id, checkpoint_type, serialized_state, created_at |
| `context_packages` | id, source_session_id, destination_agent, context, created_at |
| `decisions` | id, project_id, session_id, title, description, evidence, created_at |

The schema uses foreign keys, indexes on lookup paths (project, agent, status, last activity) and versioned migrations.

---

## Repository Layout

For now this is one package with strict module boundaries. It will be split into workspace packages when the VS Code extension needs to import the core (Phase 4).

```text
src/
├── core/            # types, Chronicle (composition root), SessionManager, git/process inspection, project resolver
├── storage/         # SQLite connection, migrations, repositories
├── adapters/
│   ├── types.ts     # AgentAdapter contract + capability flags
│   ├── registry.ts
│   └── claude-code/ # transcript parser, live-process detection, resume
└── cli/             # Commander entry point, commands, formatting
test/                # Vitest suites with a fake ~/.claude fixture
plugin/              # Claude Code plugin (skill that drives the CLI)
.claude-plugin/      # marketplace.json, so the repo can be added as a plugin marketplace
```

---

## Roadmap

- [x] **Phase 1: Foundation**: repo setup, core engine, SQLite storage, project and session registries, first version of the CLI
- [ ] **Phase 2: Claude Code integration**: session discovery ✓, native resume ✓, repo association ✓, concurrent sessions ✓, transcript archive (still to do), opening resumed sessions in a new terminal window (still to do)
- [ ] **Phase 3: Process and crash recovery**: process monitoring, interruption detection, checkpoints, recovery workflows
- [ ] **Phase 4: VS Code extension**: sidebar listing projects and sessions, with resume controls
- [ ] **Phase 5: Context engine**: structured summaries, decisions, pending tasks, project knowledge, search
- [ ] **Phase 6: Cross-agent support**: Codex adapter, universal context format, handoffs between Claude and Codex
- [ ] **Phase 7: Advanced**: semantic search, analytics, multi-machine sync, background assistant

### First milestone

> A developer opens several independent AI coding sessions, closes the terminals or restarts VS Code, and restores each original conversation separately, with its identity and project link intact.

### MVP acceptance scenarios

1. Five Claude Code terminals across several projects are discovered and told apart.
2. A closed terminal's original conversation is restored from a new terminal.
3. After VS Code is fully closed and reopened, sessions are found again and offered for restoration.
4. After a Mac restart, tracked sessions and their last known states are identified.
5. Two sessions in the same repo on different branches are never mixed up.
6. An AI process that is killed unexpectedly is detected, and a safe recovery workflow is offered.
7. A Claude session is handed to Codex with its task context, decisions and pending work.
8. A technical decision from weeks earlier is found by search, along with its source.

---

## Engineering Principles

1. Local-first by default; privacy and security are foundational.
2. Never silently modify user files.
3. Never run destructive git operations (no reset, discard or force actions).
4. Never invent session information; context extraction is based on evidence.
5. Keep each agent's own session identity.
6. Support many sessions at the same time.
7. Use modular adapters that declare their capabilities explicitly.
8. Make recovery operations visible and, where possible, safe to repeat.
9. Prefer reliable features over impressive demos.
10. Test critical paths and document platform limitations.
11. macOS first, with an architecture that works on other platforms.

---

## Platform Support

| Platform | Status |
|---|---|
| macOS | Primary target |
| Linux | Planned |
| Windows | Planned |
