import fs from 'node:fs';
import readline from 'node:readline';
import type { ConversationEvent, TranscriptMetadata } from '../types.js';

/**
 * Streaming parser for Codex CLI rollout files
 * ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local-ts>-<thread-id>.jsonl).
 *
 * The format is internal to Codex. Shapes below come from the openai/codex
 * source (codex-rs/history, codex-rs/protocol, codex-rs/rollout) and have not
 * been checked against a real install yet. Read only well-known fields.
 *
 * Every line: {timestamp: ISO-8601 UTC, type, payload}
 *   session_meta  payload {id, timestamp, cwd, source, thread_source?, history_mode?, git?: {branch, ...}}
 *   event_msg     payload {type: "user_message", message}                                   (legacy threads)
 *                 payload {type: "item_completed", item: {type: "UserMessage", content: [{type: "text", text}]}}  (paginated, v0.147+)
 *
 * Only those two event shapes are counted as prompts. They are produced from
 * real user input only; `response_item` user messages also carry injected
 * context (AGENTS.md, environment) and are ignored.
 */

/** Lines larger than this are skipped, except the session_meta line. */
const MAX_PARSE_LINE = 512 * 1024;
const MAX_META_LINE = 8 * 1024 * 1024;
const TITLE_MAX = 80;

export interface RolloutMetadata extends TranscriptMetadata {
  threadId: string | null;
}

export async function parseRollout(file: string): Promise<RolloutMetadata | null> {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let meta: Record<string, unknown> | null = null;
  let legacyPrompts = 0;
  let pagedPrompts = 0;
  let firstLegacy: string | null = null;
  let firstPaged: string | null = null;
  let firstLineAt: number | null = null;
  let lastActivity: number | null = null;

  try {
    for await (const line of rl) {
      if (!line) continue;
      const isMeta = meta == null && line.includes('"session_meta"');
      if (line.length > (isMeta ? MAX_META_LINE : MAX_PARSE_LINE)) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload = rec.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== 'object') continue;

      if (typeof rec.timestamp === 'string') {
        const t = Date.parse(rec.timestamp);
        if (!Number.isNaN(t)) {
          firstLineAt ??= t;
          if (lastActivity == null || t > lastActivity) lastActivity = t;
        }
      }

      if (rec.type === 'session_meta') {
        if (meta) continue; // forks can embed the parent's meta later on; the first one is ours
        meta = payload;
        // Non-interactive and subagent threads are not sessions a user resumes.
        if (!isInteractive(meta)) return null;
        continue;
      }
      if (rec.type !== 'event_msg') continue;

      if (payload.type === 'user_message' && typeof payload.message === 'string') {
        const text = clean(payload.message);
        if (text) {
          legacyPrompts++;
          firstLegacy ??= text;
        }
      } else if (payload.type === 'item_completed') {
        const text = userMessageText(payload.item);
        if (text) {
          pagedPrompts++;
          firstPaged ??= text;
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (!meta || typeof meta.cwd !== 'string' || !meta.cwd) return null;

  // Each thread records prompts one way, depending on its history mode. Prefer
  // the mode it declares, but fall back to whichever shape is actually there.
  const paged = meta.history_mode === 'paginated' ? pagedPrompts > 0 || legacyPrompts === 0 : pagedPrompts > legacyPrompts;
  const promptCount = paged ? pagedPrompts : legacyPrompts;
  const firstPrompt = paged ? firstPaged : firstLegacy;

  const git = meta.git as Record<string, unknown> | undefined;
  const metaAt = typeof meta.timestamp === 'string' ? Date.parse(meta.timestamp) : NaN;
  return {
    threadId: typeof meta.id === 'string' ? meta.id : null,
    workingDirectory: meta.cwd,
    gitBranch: git && typeof git.branch === 'string' && git.branch ? git.branch : null,
    title: firstPrompt ? truncate(firstPrompt, TITLE_MAX) : null,
    promptCount,
    startedAt: Number.isNaN(metaAt) ? firstLineAt : metaAt,
    lastActivity,
  };
}

/**
 * Interactive sources per Codex's INTERACTIVE_SESSION_SOURCES: cli, vscode and
 * the atlas/chatgpt custom sources. Old files without a source count as
 * interactive. exec, mcp, internal and subagent threads do not.
 */
export function isInteractive(meta: Record<string, unknown>): boolean {
  if (meta.thread_source != null && meta.thread_source !== 'user') return false;
  const source = meta.source;
  if (source == null) return true;
  if (source === 'cli' || source === 'vscode') return true;
  if (source && typeof source === 'object') {
    const custom = (source as { custom?: unknown }).custom;
    return custom === 'atlas' || custom === 'chatgpt';
  }
  return false;
}

function userMessageText(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  const it = item as { type?: unknown; content?: unknown };
  if (it.type !== 'UserMessage' || !Array.isArray(it.content)) return null;
  const parts = it.content
    .filter((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text')
    .map((b) => String((b as { text?: unknown }).text ?? ''));
  return clean(parts.join('\n'));
}

function clean(text: string): string | null {
  const t = text.trim();
  return t ? t.replace(/\s+/g, ' ') : null;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…';
}

/**
 * Thread names set with /rename, from $CODEX_HOME/session_index.jsonl.
 * Append-only: the last entry for an id wins.
 */
export function readSessionIndex(file: string): Map<string, string> {
  const names = new Map<string, string>();
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return names;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      if (typeof rec.id !== 'string') continue;
      if (typeof rec.thread_name === 'string' && rec.thread_name.trim()) names.set(rec.id, rec.thread_name.trim());
      else names.delete(rec.id); // a cleared name
    } catch {
      /* skip malformed line */
    }
  }
  return names;
}

/**
 * Conversation events from a Codex rollout.
 *
 * Prompts: legacy `user_message` or paginated `item_completed`/UserMessage,
 * whichever the thread's history mode uses. Replies: assistant `response_item`
 * messages. Tools: `function_call` / `custom_tool_call` / `local_shell_call`
 * response items (shell, exec_command, apply_patch, update_plan).
 */
export async function* codexConversation(lines: AsyncIterable<string>): AsyncIterable<ConversationEvent> {
  let paginated: boolean | null = null;
  for await (const line of lines) {
    if (!line || line.length > MAX_PARSE_LINE) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const p = rec.payload as Record<string, unknown> | undefined;
    if (!p || typeof p !== 'object') continue;
    const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) || null : null;

    if (rec.type === 'session_meta') {
      paginated ??= p.history_mode === 'paginated';
      continue;
    }
    if (rec.type === 'event_msg') {
      if (!paginated && p.type === 'user_message' && typeof p.message === 'string') {
        const text = clean(p.message);
        if (text) yield { kind: 'prompt', at, text };
      } else if (paginated && p.type === 'item_completed') {
        const text = userMessageText(p.item);
        if (text) yield { kind: 'prompt', at, text };
      }
      continue;
    }
    if (rec.type !== 'response_item') continue;

    if (p.type === 'message' && p.role === 'assistant' && Array.isArray(p.content)) {
      const text = p.content
        .filter((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'output_text')
        .map((b) => String((b as { text?: unknown }).text ?? ''))
        .join('\n')
        .trim();
      if (text) yield { kind: 'reply', at, text };
    } else if (p.type === 'function_call' && typeof p.name === 'string') {
      let args: Record<string, unknown> = {};
      try {
        args = typeof p.arguments === 'string' ? (JSON.parse(p.arguments) as Record<string, unknown>) : {};
      } catch {
        /* unparseable arguments: keep the tool name only */
      }
      if (p.name === 'update_plan' && Array.isArray(args.plan)) {
        const todos = args.plan
          .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object')
          .map((t) => ({ content: String(t.step ?? ''), status: String(t.status ?? 'pending') }))
          .filter((t) => t.content);
        yield { kind: 'todos', at, todos };
        continue;
      }
      const patch = typeof args.input === 'string' ? args.input : typeof args.patch === 'string' ? args.patch : null;
      yield {
        kind: 'tool',
        at,
        name: p.name,
        files: p.name === 'apply_patch' && patch ? patchFiles(patch) : [],
        command: shellCommand(args.command ?? args.cmd),
      };
    } else if (p.type === 'custom_tool_call' && typeof p.name === 'string') {
      const input = typeof p.input === 'string' ? p.input : '';
      yield { kind: 'tool', at, name: p.name, files: p.name === 'apply_patch' ? patchFiles(input) : [], command: null };
    } else if (p.type === 'local_shell_call') {
      const action = (p.action ?? {}) as Record<string, unknown>;
      yield { kind: 'tool', at, name: 'shell', files: [], command: shellCommand(action.command) };
    }
  }
}

/** Files named in an apply_patch body. */
export function patchFiles(patch: string): string[] {
  const files: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    const f = (m[1] ?? m[2] ?? '').trim();
    if (f && !files.includes(f)) files.push(f);
  }
  return files;
}

/** ["bash", "-lc", "npm test"] -> "npm test"; ["ls", "-la"] -> "ls -la"; "npm test" -> "npm test". */
export function shellCommand(cmd: unknown): string | null {
  if (typeof cmd === 'string') return cmd.trim() || null;
  if (!Array.isArray(cmd) || !cmd.every((c) => typeof c === 'string')) return null;
  const parts = cmd as string[];
  if (parts.length === 3 && /(^|\/)(ba|z)?sh$/.test(parts[0]!) && /^-l?c$/.test(parts[1]!)) return parts[2]!;
  return parts.join(' ') || null;
}
