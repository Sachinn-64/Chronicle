import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code/index.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { ProjectResolver } from '../src/core/project-resolver.js';
import type { ProcessInfo } from '../src/core/process.js';
import { Chronicle } from '../src/core/chronicle.js';

export function tmpDir(prefix = 'sv-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export interface TurnSpec {
  prompt?: string;
  reply?: string;
  branch?: string;
  at?: string;
}

/** A fake ~/.claude with helpers to write transcripts and live records. */
export class FakeClaudeHome {
  readonly root = tmpDir('sv-claude-');
  readonly procs = new Map<number, ProcessInfo>();

  transcriptPath(cwd: string, sessionId: string): string {
    return path.join(this.root, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
  }

  writeTranscript(opts: { cwd: string; sessionId?: string; turns: TurnSpec[]; extra?: object[] }): string {
    const sessionId = opts.sessionId ?? randomUUID();
    const file = this.transcriptPath(opts.cwd, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines: object[] = [];
    for (const t of opts.turns) {
      const base = { sessionId, cwd: opts.cwd, gitBranch: t.branch ?? 'main', timestamp: t.at ?? new Date().toISOString(), isSidechain: false };
      if (t.prompt != null) lines.push({ ...base, type: 'user', message: { role: 'user', content: t.prompt } });
      if (t.reply != null)
        lines.push({ ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t.reply }] } });
    }
    lines.push(...(opts.extra ?? []));
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return sessionId;
  }

  /** Simulate a running Claude Code process for a session. */
  startProcess(sessionId: string, cwd: string, opts: { pid?: number; status?: string; tty?: string; command?: string } = {}): number {
    const pid = opts.pid ?? 10_000 + this.procs.size + Math.floor(Math.random() * 50_000);
    const startedAt = Date.now() - 60_000;
    this.writeLiveRecord(pid, { pid, sessionId, cwd, status: opts.status ?? 'idle', startedAt, updatedAt: Date.now() });
    this.procs.set(pid, { pid, ppid: 1, tty: opts.tty ?? 'ttys001', startedAt, command: opts.command ?? 'claude' });
    return pid;
  }

  writeLiveRecord(pid: number, record: object): void {
    const dir = path.join(this.root, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(record));
  }

  /** Clean exit: process gone and Claude removes its record. */
  exitCleanly(pid: number): void {
    this.procs.delete(pid);
    fs.rmSync(path.join(this.root, 'sessions', `${pid}.json`), { force: true });
  }

  /** Crash: process gone but the record is left behind. */
  crash(pid: number): void {
    this.procs.delete(pid);
  }

  adapter(): ClaudeCodeAdapter {
    return new ClaudeCodeAdapter({
      claudeHome: this.root,
      executable: 'claude-not-installed-in-tests',
      inspectProcesses: (pids) => new Map(pids.filter((p) => this.procs.has(p)).map((p) => [p, this.procs.get(p)!])),
    });
  }
}

/** Resolver that treats `/repos/<name>/...` as repo `<name>` without touching git. */
export function fakeResolver(): ProjectResolver {
  return new ProjectResolver((cwd) => {
    const m = /^(\/repos\/[^/]+)/.exec(cwd);
    return m ? { root: m[1]!, worktree: m[1]!, remoteUrl: null } : null;
  });
}

/** Tests run with the archive off unless they ask for it. */
export function openTestChronicle(claude: FakeClaudeHome, opts: { archive?: boolean } = {}): Chronicle {
  const home = tmpDir('sv-home-');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ 'archive.enabled': opts.archive ?? false }));
  return Chronicle.open({
    home,
    create: true,
    adapters: new AdapterRegistry([claude.adapter()]),
    resolver: fakeResolver(),
  });
}
