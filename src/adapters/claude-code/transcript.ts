import fs from 'node:fs';
import readline from 'node:readline';
import type { ConversationEvent, TranscriptMetadata } from '../types.js';

/**
 * Streaming parser for Claude Code JSONL transcripts
 * (~/.claude/projects/<encoded-cwd>/<session-id>.jsonl).
 *
 * The format is internal to Claude Code and undocumented, so this parser is
 * deliberately defensive: it reads only well-known fields, skips malformed or
 * oversized lines, and returns null when no conversation evidence exists.
 *
 * Observed record shapes (Claude Code 2.1.x):
 *   {type:"user"|"assistant", sessionId, cwd, gitBranch, timestamp, isSidechain, isMeta?, message:{role, content}}
 *   {type:"ai-title", aiTitle, sessionId}
 *   {type:"custom-title", customTitle, sessionId}
 *   {type:"summary", summary, leafUuid}
 */

/** Lines larger than this are skipped (request blobs, huge pastes). */
const MAX_PARSE_LINE = 512 * 1024;
const TITLE_MAX = 80;

export async function parseTranscript(file: string): Promise<TranscriptMetadata | null> {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let firstCwd: string | null = null;
  let lastCwd: string | null = null;
  let gitBranch: string | null = null;
  let customTitle: string | null = null;
  let aiTitle: string | null = null;
  let summaryTitle: string | null = null;
  let firstPrompt: string | null = null;
  let promptCount = 0;
  let startedAt: number | null = null;
  let lastActivity: number | null = null;

  try {
    for await (const line of rl) {
      if (!line || line.length > MAX_PARSE_LINE) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = rec.type;

      if (type === 'ai-title' && typeof rec.aiTitle === 'string') {
        aiTitle = rec.aiTitle;
        continue;
      }
      if (type === 'custom-title' && typeof rec.customTitle === 'string') {
        customTitle = rec.customTitle;
        continue;
      }
      if (type === 'summary' && typeof rec.summary === 'string') {
        summaryTitle = rec.summary;
        continue;
      }
      if (type !== 'user' && type !== 'assistant') continue;
      if (rec.isSidechain === true) continue; // subagent traffic, not the main conversation

      if (typeof rec.cwd === 'string' && rec.cwd) {
        firstCwd ??= rec.cwd;
        lastCwd = rec.cwd;
      }
      if (typeof rec.gitBranch === 'string' && rec.gitBranch && rec.gitBranch !== 'HEAD') {
        gitBranch = rec.gitBranch;
      }
      if (typeof rec.timestamp === 'string') {
        const t = Date.parse(rec.timestamp);
        if (!Number.isNaN(t)) {
          if (startedAt == null || t < startedAt) startedAt = t;
          if (lastActivity == null || t > lastActivity) lastActivity = t;
        }
      }
      // Compaction summaries are written as user records but aren't typed by the user.
      if (type === 'user' && rec.isMeta !== true && rec.isCompactSummary !== true) {
        const text = humanPromptText(rec.message);
        if (text != null) {
          promptCount++;
          firstPrompt ??= text;
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  // The session's cwd is where it was started; that's where `claude --resume`
  // must run. lastCwd only differs if the transcript records a later cd.
  const workingDirectory = firstCwd ?? lastCwd;
  if (!workingDirectory) return null;

  const title = customTitle ?? aiTitle ?? summaryTitle ?? (firstPrompt ? truncate(firstPrompt, TITLE_MAX) : null);
  return { workingDirectory, gitBranch, title, promptCount, startedAt, lastActivity };
}

/**
 * Extract the human-typed text of a user record, or null for tool results,
 * slash-command plumbing and system-injected content.
 */
export function humanPromptText(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null;
  const content = (message as { content?: unknown }).content;
  let text: string | null = null;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    if (content.some((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_result')) {
      return null;
    }
    const parts = content
      .filter((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text')
      .map((b) => String((b as { text?: unknown }).text ?? ''));
    text = parts.join('\n');
  }
  if (text == null) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Command wrappers / caveats / reminders injected by the harness start with a tag.
  if (trimmed.startsWith('<')) return null;
  return trimmed.replace(/\s+/g, ' ');
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…';
}

/** Tools whose input names a file they write. */
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * Conversation events from a Claude Code transcript. Main thread only
 * (sidechains are subagents). Tool results are not included: they're large
 * and the tool call itself is the evidence we need.
 */
export async function* claudeConversation(lines: AsyncIterable<string>): AsyncIterable<ConversationEvent> {
  for await (const line of lines) {
    if (!line || line.length > MAX_PARSE_LINE) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if ((rec.type !== 'user' && rec.type !== 'assistant') || rec.isSidechain === true) continue;
    const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) || null : null;

    if (rec.type === 'user') {
      if (rec.isMeta === true || rec.isCompactSummary === true) continue;
      const text = humanPromptText(rec.message);
      if (text) yield { kind: 'prompt', at, text };
      continue;
    }

    const content = (rec.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    const texts: string[] = [];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      const block = b as { type?: unknown; text?: unknown; name?: unknown; input?: unknown };
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim());
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
        if (block.name === 'TodoWrite' && Array.isArray(input.todos)) {
          const todos = input.todos
            .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object')
            .map((t) => ({ content: String(t.content ?? ''), status: String(t.status ?? 'pending') }))
            .filter((t) => t.content);
          yield { kind: 'todos', at, todos };
          continue;
        }
        const file = input.file_path ?? input.notebook_path;
        yield {
          kind: 'tool',
          at,
          name: block.name,
          files: FILE_TOOLS.has(block.name) && typeof file === 'string' ? [file] : [],
          command: block.name === 'Bash' && typeof input.command === 'string' ? input.command : null,
        };
      }
    }
    if (texts.length) yield { kind: 'reply', at, text: texts.join('\n\n') };
  }
}
