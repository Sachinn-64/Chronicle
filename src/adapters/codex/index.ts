import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findExecutable, inspectProcesses, openFileHolders, processInspectionSupported, type ProcessInfo } from '../../core/process.js';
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
import { codexConversation, parseRollout, readSessionIndex } from './rollout.js';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** rollout-2026-12-04T10-15-01-<thread>.jsonl, or -<thread>_<rollout>.jsonl after a revert. */
const ROLLOUT_RE = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?\\.jsonl$`, 'i');
const LOCK_RE = new RegExp(`^(${UUID})\\.lock$`, 'i');

export interface CodexAdapterOptions {
  /** Codex home. Defaults to $CODEX_HOME or ~/.codex. */
  codexHome?: string;
  /** Executable name or path. */
  executable?: string;
  /** Injected for tests. */
  inspectProcesses?: (pids: number[]) => Map<number, ProcessInfo>;
  /** Injected for tests: which pids have each file open. */
  openFileHolders?: (files: string[]) => Map<string, number[]>;
}

/**
 * OpenAI Codex CLI adapter.
 *
 * Data sources (from the openai/codex source, not yet checked on a real install):
 * - Rollouts:   <codexHome>/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl
 * - Names:      <codexHome>/session_index.jsonl  {id, thread_name, updated_at}
 * - Live:       <codexHome>/thread-writer-locks/<threadId>.lock, flock'd by the
 *               running process (Codex 0.155+). The file outlives the process,
 *               so only "is someone holding it open" counts, checked with lsof.
 *               When the process dies the lock goes with it, so a crash looks
 *               the same as a normal exit.
 * - Resume:     `codex resume <threadId>`; Codex restores the session's cwd.
 *               `codex fork <threadId>` branches it.
 *
 * Archived sessions (<codexHome>/archived_sessions/) and zstd-compressed
 * rollouts (.jsonl.zst, behind a feature flag that's off by default) are not read.
 */
export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex';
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
  private readonly holders: (files: string[]) => Map<string, number[]>;

  constructor(opts: CodexAdapterOptions = {}) {
    const envHome = process.env.CODEX_HOME?.trim();
    this.home = opts.codexHome ?? (envHome ? path.resolve(envHome) : path.join(os.homedir(), '.codex'));
    this.executable = opts.executable ?? 'codex';
    this.inspect = opts.inspectProcesses ?? ((pids) => inspectProcesses(pids));
    this.holders = opts.openFileHolders ?? openFileHolders;
  }

  get sessionsDir(): string {
    return path.join(this.home, 'sessions');
  }

  get locksDir(): string {
    return path.join(this.home, 'thread-writer-locks');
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
    const dataDirExists = fs.existsSync(this.sessionsDir);
    if (!dataDirExists) notes.push(`No session directory at ${this.sessionsDir}.`);
    if (version && compareVersions(version, '0.155.0') < 0) {
      notes.push(`Codex ${version} has no session locks; running sessions can't be detected (needs 0.155+).`);
    }
    if (version || dataDirExists) {
      notes.push('Codex support is built from its source code and not yet checked against a real install.');
    }
    return { installed: version != null, version, executable, dataDir: this.home, dataDirExists, notes };
  }

  async *discoverSessions(ctx: DiscoveryContext): AsyncIterable<DiscoveredSession> {
    // A thread can have several rollout files after a revert; the newest is current.
    const latest = new Map<string, { file: string; mtime: number; size: number }>();
    for (const file of walkRollouts(this.sessionsDir)) {
      const m = ROLLOUT_RE.exec(path.basename(file));
      if (!m) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const threadId = m[1]!.toLowerCase();
      const mtime = Math.floor(stat.mtimeMs);
      const prev = latest.get(threadId);
      if (!prev || mtime > prev.mtime) latest.set(threadId, { file, mtime, size: stat.size });
    }
    if (!latest.size) return;

    const names = readSessionIndex(path.join(this.home, 'session_index.jsonl'));
    for (const [threadId, f] of latest) {
      const known = ctx.knownFingerprint(threadId);
      if (known && known.mtime === f.mtime && known.size === f.size) {
        yield { kind: 'unchanged', nativeSessionId: threadId };
        continue;
      }
      const meta = await parseRollout(f.file);
      if (!meta) continue; // non-interactive, subagent, or no session_meta
      meta.lastActivity ??= f.mtime;
      const { threadId: _threadId, ...metadata } = meta;
      yield {
        kind: 'parsed',
        nativeSessionId: threadId,
        transcriptPath: f.file,
        transcriptMtime: f.mtime,
        transcriptSize: f.size,
        metadata: { ...metadata, title: names.get(threadId) ?? metadata.title },
      };
    }
  }

  async liveSessions(): Promise<LiveSession[]> {
    let locks: string[];
    try {
      locks = fs.readdirSync(this.locksDir).filter((f) => LOCK_RE.test(f));
    } catch {
      return []; // no lock dir: Codex older than 0.155, or never run
    }
    if (!locks.length) return [];
    const files = locks.map((f) => path.join(this.locksDir, f));
    const held = this.holders(files);
    if (!held.size) return [];

    const pidsByThread = new Map<string, number>();
    for (const file of files) {
      // lsof reports resolved paths (e.g. /private/var on macOS).
      const pid = held.get(file)?.[0] ?? held.get(realpath(file))?.[0];
      if (pid != null) pidsByThread.set(LOCK_RE.exec(path.basename(file))![1]!.toLowerCase(), pid);
    }
    const procs = this.inspect([...pidsByThread.values()]);
    return [...pidsByThread].map(([threadId, pid]) => ({
      nativeSessionId: threadId,
      pid,
      workingDirectory: null, // not in the lock; known once the rollout exists
      activity: null,
      tty: procs.get(pid)?.tty ?? null,
      alive: true, // lsof just saw the lock held
      recordUpdatedAt: null,
    }));
  }

  resumeCommand(session: Session, opts: ResumeOptions = {}): ResumeCommand {
    return { command: this.executable, args: [opts.fork ? 'fork' : 'resume', session.nativeSessionId], cwd: session.workingDirectory };
  }

  newSessionCommand(cwd: string, prompt?: string): ResumeCommand {
    return { command: this.executable, args: prompt ? [prompt] : [], cwd };
  }

  readConversation(lines: AsyncIterable<string>): AsyncIterable<ConversationEvent> {
    return codexConversation(lines);
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Yield rollout files under sessions/YYYY/MM/DD/. */
function* walkRollouts(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkRollouts(p);
    else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) yield p;
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
