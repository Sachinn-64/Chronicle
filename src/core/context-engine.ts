import fs from 'node:fs';
import path from 'node:path';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { ConversationEvent } from '../adapters/types.js';
import type { ContextRepository, IndexedMessage } from '../storage/context-repo.js';
import { hasArchive, transcriptLines } from './archive.js';
import type { Session } from './types.js';

/**
 * What a session was about and where it stopped, built only from what the
 * transcript records. No guessing and no AI summary: prompts are the user's
 * words, files and commands are the agent's actual tool calls.
 */
export interface SessionContext {
  version: 1;
  /** The first prompt: what the session set out to do. */
  objective: string | null;
  /** Latest prompts, oldest first. */
  recentPrompts: Array<{ at: number | null; text: string }>;
  /** The agent's last message: usually where it stopped. */
  lastReply: { at: number | null; text: string } | null;
  /** Files the agent wrote or edited, most recent first. Relative to the session's directory when inside it. */
  filesChanged: string[];
  /** Latest shell commands, oldest first. */
  commands: string[];
  /** The agent's latest to-do list. */
  todos: Array<{ content: string; status: string }>;
  counts: { prompts: number; replies: number; toolCalls: number };
  firstAt: number | null;
  lastAt: number | null;
}

const RECENT_PROMPTS = 8;
const RECENT_COMMANDS = 15;
const MAX_FILES = 60;
const PROMPT_MAX = 600;
const OBJECTIVE_MAX = 1500;
const REPLY_MAX = 2500;
/** Longest message stored in the search index. */
const INDEX_TEXT_MAX = 20_000;

export function buildContext(events: ConversationEvent[], cwd: string): SessionContext {
  const ctx: SessionContext = {
    version: 1,
    objective: null,
    recentPrompts: [],
    lastReply: null,
    filesChanged: [],
    commands: [],
    todos: [],
    counts: { prompts: 0, replies: 0, toolCalls: 0 },
    firstAt: null,
    lastAt: null,
  };
  const files = new Map<string, number>(); // file -> order of last touch
  let order = 0;
  for (const e of events) {
    if (e.at != null) {
      if (ctx.firstAt == null || e.at < ctx.firstAt) ctx.firstAt = e.at;
      if (ctx.lastAt == null || e.at > ctx.lastAt) ctx.lastAt = e.at;
    }
    switch (e.kind) {
      case 'prompt':
        ctx.counts.prompts++;
        ctx.objective ??= cut(e.text, OBJECTIVE_MAX);
        ctx.recentPrompts.push({ at: e.at, text: cut(e.text, PROMPT_MAX) });
        if (ctx.recentPrompts.length > RECENT_PROMPTS) ctx.recentPrompts.shift();
        break;
      case 'reply':
        ctx.counts.replies++;
        ctx.lastReply = { at: e.at, text: cut(e.text, REPLY_MAX) };
        break;
      case 'tool':
        ctx.counts.toolCalls++;
        for (const f of e.files) files.set(relativeTo(cwd, f), order++);
        if (e.command) {
          const cmd = cut(e.command.replace(/\s+/g, ' ').trim(), 300);
          if (ctx.commands.at(-1) !== cmd) ctx.commands.push(cmd);
          if (ctx.commands.length > RECENT_COMMANDS) ctx.commands.shift();
        }
        break;
      case 'todos':
        ctx.todos = e.todos;
        break;
    }
  }
  ctx.filesChanged = [...files.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FILES)
    .map(([f]) => f);
  return ctx;
}

/** Messages to put in the search index. */
export function indexMessages(events: ConversationEvent[]): IndexedMessage[] {
  const out: IndexedMessage[] = [];
  for (const e of events) {
    if (e.kind === 'prompt') out.push({ role: 'user', at: e.at, text: cut(e.text, INDEX_TEXT_MAX) });
    else if (e.kind === 'reply') out.push({ role: 'assistant', at: e.at, text: cut(e.text, INDEX_TEXT_MAX) });
  }
  return out;
}

export class ContextEngine {
  constructor(
    private readonly adapters: AdapterRegistry,
    private readonly repo: ContextRepository,
  ) {}

  /**
   * Context for a session, re-read from the transcript only when it changed.
   * Null when no transcript (or archived copy) is available.
   */
  async get(s: Session): Promise<SessionContext | null> {
    await this.refresh(s);
    return (this.repo.get(s.id)?.context as SessionContext | undefined) ?? null;
  }

  /** Cached context without touching the transcript. */
  cached(s: Session): SessionContext | null {
    return (this.repo.get(s.id)?.context as SessionContext | undefined) ?? null;
  }

  /** Re-index if the transcript changed. Returns true if it was re-read. */
  async refresh(s: Session): Promise<boolean> {
    const fp = sourceFingerprint(s);
    if (!fp) return false;
    const known = this.repo.fingerprint(s.id);
    if (known && known.mtime === fp.mtime && known.size === fp.size) return false;
    const adapter = this.adapters.get(s.agent);
    if (!adapter?.capabilities.readTranscript) return false;
    const lines = transcriptLines(s);
    if (!lines) return false;
    const events: ConversationEvent[] = [];
    for await (const e of adapter.readConversation(lines)) events.push(e);
    this.repo.save(s.id, fp, buildContext(events, s.workingDirectory), indexMessages(events));
    return true;
  }

  /** Bring the index up to date for many sessions. */
  async refreshAll(sessions: Session[], onProgress?: (done: number, total: number) => void): Promise<number> {
    const stale = sessions.filter((s) => {
      const fp = sourceFingerprint(s);
      const known = fp && this.repo.fingerprint(s.id);
      return fp && !(known && known.mtime === fp.mtime && known.size === fp.size);
    });
    let n = 0;
    for (const s of stale) {
      try {
        if (await this.refresh(s)) n++;
      } catch {
        /* unreadable transcript: skip, try again next time */
      }
      onProgress?.(n, stale.length);
    }
    return n;
  }
}

/** Fingerprint of whichever copy of the transcript we'd read. */
function sourceFingerprint(s: Session): { mtime: number; size: number } | null {
  const file = s.transcriptPath && fs.existsSync(s.transcriptPath) ? s.transcriptPath : hasArchive(s) ? s.archivePath! : null;
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return { mtime: Math.floor(st.mtimeMs), size: st.size };
  } catch {
    return null;
  }
}

function relativeTo(cwd: string, file: string): string {
  if (!path.isAbsolute(file)) return file;
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

function cut(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…';
}
