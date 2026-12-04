import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findExecutable, inspectProcesses, processInspectionSupported, type ProcessInfo } from '../../core/process.js';
import type { Session } from '../../core/types.js';
import type {
  AdapterCapabilities,
  AgentAdapter,
  ConversationEvent,
  DetectionResult,
  DiscoveredSession,
  DiscoveryContext,
  LiveSession,
  ResumeCommand,
  ResumeOptions,
} from '../types.js';
import { claudeConversation, parseTranscript } from './transcript.js';

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tolerance between a live record's startedAt and the OS process start time. */
const START_TIME_TOLERANCE_MS = 5 * 60 * 1000;

export interface ClaudeCodeAdapterOptions {
  /** Claude Code config dir. Defaults to $CLAUDE_CONFIG_DIR or ~/.claude. */
  claudeHome?: string;
  /** Executable name or path. */
  executable?: string;
  /** Injected for tests. */
  inspectProcesses?: (pids: number[]) => Map<number, ProcessInfo>;
}

/**
 * Claude Code adapter.
 *
 * Data sources (validated against Claude Code 2.1.x on macOS):
 * - Transcripts:  <claudeHome>/projects/<encoded-cwd>/<sessionId>.jsonl
 * - Live records: <claudeHome>/sessions/<pid>.json  -> { pid, sessionId, cwd, status, startedAt, ... }
 *   Claude Code removes the record on normal exit; a record whose process is
 *   gone is evidence of an unclean exit.
 * - Resume:       `claude --resume <sessionId>` run from the session's original cwd.
 *
 * Both files are internal formats. Everything here is read-only and defensive.
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = 'claude-code' as const;
  readonly displayName = 'Claude Code';
  readonly capabilities: AdapterCapabilities = {
    discoverSessions: true,
    readTranscript: true,
    resumeNative: true,
    detectLiveSessions: processInspectionSupported(),
    forkOnResume: true,
  };

  private readonly home: string;
  private readonly executable: string;
  private readonly inspect: (pids: number[]) => Map<number, ProcessInfo>;

  constructor(opts: ClaudeCodeAdapterOptions = {}) {
    this.home = opts.claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    this.executable = opts.executable ?? 'claude';
    this.inspect = opts.inspectProcesses ?? ((pids) => inspectProcesses(pids));
  }

  get projectsDir(): string {
    return path.join(this.home, 'projects');
  }

  get liveDir(): string {
    return path.join(this.home, 'sessions');
  }

  async detect(): Promise<DetectionResult> {
    const notes: string[] = [];
    let version: string | null = null;
    let executable: string | null = null;
    try {
      const out = execFileSync(this.executable, ['--version'], {
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      version = /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? out.trim();
      executable = findExecutable(this.executable);
    } catch {
      notes.push(`'${this.executable}' not found on PATH; sessions can be listed but not resumed.`);
    }
    const dataDirExists = fs.existsSync(this.projectsDir);
    if (!dataDirExists) notes.push(`No transcript directory at ${this.projectsDir}.`);
    if (!fs.existsSync(this.liveDir)) {
      notes.push(`No live-session directory at ${this.liveDir}; running sessions cannot be detected.`);
    }
    if (!processInspectionSupported()) {
      notes.push(`Process inspection is not supported on ${process.platform}.`);
    }
    return { installed: version != null, version, executable, dataDir: this.home, dataDirExists, notes };
  }

  async *discoverSessions(ctx: DiscoveryContext): AsyncIterable<DiscoveredSession> {
    let projectDirs: fs.Dirent[];
    try {
      projectDirs = fs.readdirSync(this.projectsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dir of projectDirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = path.join(this.projectsDir, dir.name);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const nativeSessionId = entry.name.slice(0, -'.jsonl'.length);
        if (!SESSION_ID_RE.test(nativeSessionId)) continue;
        const transcriptPath = path.join(dirPath, entry.name);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(transcriptPath);
        } catch {
          continue;
        }
        const mtime = Math.floor(stat.mtimeMs);
        const known = ctx.knownFingerprint(nativeSessionId);
        if (known && known.mtime === mtime && known.size === stat.size) {
          yield { kind: 'unchanged', nativeSessionId };
          continue;
        }
        const metadata = await parseTranscript(transcriptPath);
        if (!metadata) continue; // no conversation content yet
        metadata.lastActivity ??= mtime;
        yield {
          kind: 'parsed',
          nativeSessionId,
          transcriptPath,
          transcriptMtime: mtime,
          transcriptSize: stat.size,
          metadata,
        };
      }
    }
  }

  async liveSessions(): Promise<LiveSession[]> {
    let files: string[];
    try {
      files = fs.readdirSync(this.liveDir).filter((f) => /^\d+\.json$/.test(f));
    } catch {
      return [];
    }
    const records: Array<{
      pid: number;
      sessionId: string;
      cwd: string | null;
      status: string | null;
      startedAt: number | null;
      updatedAt: number | null;
    }> = [];
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.liveDir, f), 'utf8')) as Record<string, unknown>;
        const pid = Number(raw.pid ?? f.slice(0, -5));
        const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : null;
        if (!Number.isInteger(pid) || !sessionId || !SESSION_ID_RE.test(sessionId)) continue;
        records.push({
          pid,
          sessionId,
          cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
          status: typeof raw.status === 'string' ? raw.status : null,
          startedAt: toNumber(raw.startedAt),
          updatedAt: toNumber(raw.updatedAt),
        });
      } catch {
        // Partially written or unreadable record; ignore this round.
      }
    }
    if (!records.length) return [];

    const procs = this.inspect(records.map((r) => r.pid));
    return records.map((r) => {
      const proc = procs.get(r.pid);
      const alive = proc != null && looksLikeClaude(proc.command) && startTimesMatch(r.startedAt, proc.startedAt);
      return {
        nativeSessionId: r.sessionId,
        pid: r.pid,
        workingDirectory: r.cwd,
        activity: alive ? r.status : null,
        tty: alive ? (proc?.tty ?? null) : null,
        alive,
        recordUpdatedAt: r.updatedAt,
      };
    });
  }

  resumeCommand(session: Session, opts: ResumeOptions = {}): ResumeCommand {
    const args = ['--resume', session.nativeSessionId];
    if (opts.fork) args.push('--fork-session');
    return { command: this.executable, args, cwd: session.workingDirectory };
  }

  newSessionCommand(cwd: string, prompt?: string): ResumeCommand {
    return { command: this.executable, args: prompt ? [prompt] : [], cwd };
  }

  readConversation(lines: AsyncIterable<string>): AsyncIterable<ConversationEvent> {
    return claudeConversation(lines);
  }
}

function toNumber(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function looksLikeClaude(command: string): boolean {
  const argv0 = command.trim().split(/\s+/)[0] ?? '';
  return /(^|\/)claude$/.test(argv0) || /claude/i.test(command);
}

/** Guards against PID reuse: the process must have started when the record says. */
function startTimesMatch(recordStartedAt: number | null, procStartedAt: number): boolean {
  if (recordStartedAt == null || !procStartedAt) return true; // no evidence either way
  return Math.abs(recordStartedAt - procStartedAt) <= START_TIME_TOLERANCE_MS;
}
