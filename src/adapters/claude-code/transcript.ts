import fs from 'node:fs';
import readline from 'node:readline';
import type { TranscriptMetadata } from '../types.js';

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
      if (type === 'user' && rec.isMeta !== true) {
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
