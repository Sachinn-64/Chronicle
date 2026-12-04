import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { CodexAdapter, compareVersions } from '../src/adapters/codex/index.js';
import { isInteractive, parseRollout, readSessionIndex } from '../src/adapters/codex/rollout.js';
import { Chronicle } from '../src/core/chronicle.js';
import type { ProcessInfo } from '../src/core/process.js';
import type { Session } from '../src/core/types.js';
import { fakeResolver, tmpDir } from './helpers.js';

/** A fake ~/.codex built from the shapes in the openai/codex source. */
class FakeCodexHome {
  readonly root = tmpDir('chron-codex-');
  readonly held = new Map<string, number>(); // lock file -> pid
  readonly procs = new Map<number, ProcessInfo>();

  writeRollout(opts: {
    cwd: string;
    id?: string;
    mode?: 'legacy' | 'paginated';
    prompts?: string[];
    source?: unknown;
    threadSource?: string;
    branch?: string;
    at?: string;
    suffix?: string;
    extra?: object[];
  }): { id: string; file: string } {
    const id = opts.id ?? randomUUID();
    const at = opts.at ?? '2026-12-04T10:15:01.000Z';
    const day = at.slice(0, 10).split('-');
    const stamp = at.slice(0, 19).replace(/:/g, '-');
    const file = path.join(this.root, 'sessions', ...day, `rollout-${stamp}-${id}${opts.suffix ?? ''}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines: object[] = [
      {
        timestamp: at,
        type: 'session_meta',
        payload: {
          session_id: id,
          id,
          timestamp: at,
          cwd: opts.cwd,
          originator: 'codex_cli_rs',
          cli_version: '0.174.0',
          source: opts.source ?? 'cli',
          thread_source: opts.threadSource ?? 'user',
          base_instructions: { text: 'You are Codex.' },
          history_mode: opts.mode ?? 'paginated',
          git: { commit_hash: 'abc', branch: opts.branch ?? 'main', repository_url: 'https://example.com/r.git' },
        },
      },
      { timestamp: at, type: 'turn_context', payload: { turn_id: 't1', cwd: opts.cwd, model: 'gpt-5.5' } },
      {
        timestamp: at,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] },
      },
    ];
    let t = Date.parse(at);
    for (const p of opts.prompts ?? ['hello']) {
      t += 60_000;
      const ts = new Date(t).toISOString();
      lines.push(
        opts.mode === 'legacy'
          ? { timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: p } }
          : {
              timestamp: ts,
              type: 'event_msg',
              payload: { type: 'item_completed', thread_id: id, turn_id: 't', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text: p }] } },
            },
      );
      lines.push({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } });
    }
    lines.push(...(opts.extra ?? []));
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return { id, file };
  }

  rename(id: string, name: string): void {
    fs.appendFileSync(path.join(this.root, 'session_index.jsonl'), JSON.stringify({ id, thread_name: name, updated_at: new Date().toISOString() }) + '\n');
  }

  /** Simulate a running Codex process holding the thread's writer lock. */
  start(id: string, pid = 40_000 + this.held.size): number {
    const dir = path.join(this.root, 'thread-writer-locks');
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, `${id}.lock`);
    fs.writeFileSync(lock, '');
    this.held.set(lock, pid);
    this.procs.set(pid, { pid, ppid: 1, tty: 'ttys004', startedAt: Date.now(), command: 'codex' });
    return pid;
  }

  /** Process gone. Codex leaves the lock file behind; only the lock is released. */
  stop(id: string): void {
    const lock = path.join(this.root, 'thread-writer-locks', `${id}.lock`);
    this.procs.delete(this.held.get(lock)!);
    this.held.delete(lock);
  }

  adapter(): CodexAdapter {
    return new CodexAdapter({
      codexHome: this.root,
      executable: 'codex-not-installed-in-tests',
      inspectProcesses: (pids) => new Map(pids.filter((p) => this.procs.has(p)).map((p) => [p, this.procs.get(p)!])),
      openFileHolders: (files) =>
        new Map(files.filter((f) => this.held.has(f)).map((f) => [f, [this.held.get(f)!]])),
    });
  }

  chronicle(): Chronicle {
    return Chronicle.open({ home: tmpDir('chron-home-'), create: true, adapters: new AdapterRegistry([this.adapter()]), resolver: fakeResolver() });
  }
}

describe('Codex rollout parser', () => {
  it('reads cwd, branch, times and prompts from a paginated rollout', async () => {
    const codex = new FakeCodexHome();
    const { file, id } = codex.writeRollout({ cwd: '/repos/api', prompts: ['fix the failing test', 'now   run lint'], branch: 'feat/x' });
    const meta = await parseRollout(file);
    expect(meta).toMatchObject({
      threadId: id,
      workingDirectory: '/repos/api',
      gitBranch: 'feat/x',
      title: 'fix the failing test',
      promptCount: 2,
      startedAt: Date.parse('2026-12-04T10:15:01.000Z'),
      lastActivity: Date.parse('2026-12-04T10:17:01.000Z'),
    });
  });

  it('reads legacy user_message events and ignores injected context', async () => {
    const codex = new FakeCodexHome();
    const { file } = codex.writeRollout({ cwd: '/repos/api', mode: 'legacy', prompts: ['add retries'] });
    expect(await parseRollout(file)).toMatchObject({ title: 'add retries', promptCount: 1 });
  });

  it('skips exec, subagent and internal threads', async () => {
    const codex = new FakeCodexHome();
    for (const source of ['exec', 'mcp', { subagent: 'review' }, { internal: 'guardian' }]) {
      expect(await parseRollout(codex.writeRollout({ cwd: '/repos/api', source }).file)).toBeNull();
    }
    expect(await parseRollout(codex.writeRollout({ cwd: '/repos/api', threadSource: 'subagent' }).file)).toBeNull();
    expect(isInteractive({ source: 'vscode' })).toBe(true);
    expect(isInteractive({ source: { custom: 'chatgpt' } })).toBe(true);
    expect(isInteractive({})).toBe(true); // old files without a source
  });

  it('takes the last name per id from session_index.jsonl', () => {
    const codex = new FakeCodexHome();
    codex.rename('a', 'first');
    codex.rename('a', 'second');
    codex.rename('b', 'other');
    fs.appendFileSync(path.join(codex.root, 'session_index.jsonl'), 'not json\n');
    const names = readSessionIndex(path.join(codex.root, 'session_index.jsonl'));
    expect(Object.fromEntries(names)).toEqual({ a: 'second', b: 'other' });
  });
});

describe('Codex adapter', () => {
  it('discovers interactive sessions, uses /rename titles and picks the newest file after a revert', async () => {
    const codex = new FakeCodexHome();
    const a = codex.writeRollout({ cwd: '/repos/api', prompts: ['first try'] });
    const reverted = codex.writeRollout({ cwd: '/repos/api', id: a.id, prompts: ['second try'], suffix: `_${randomUUID()}` });
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(reverted.file, future, future);
    const b = codex.writeRollout({ cwd: '/repos/web', at: '2026-12-03T09:00:00.000Z' });
    codex.writeRollout({ cwd: '/repos/api', source: 'exec' });
    codex.rename(b.id, 'Landing page');

    const chronicle = codex.chronicle();
    const [report] = await chronicle.manager.syncAll();
    expect(report).toMatchObject({ agent: 'codex', discovered: 2, errors: [] });
    const sa = chronicle.sessions.findByNative('codex', a.id)!;
    expect(sa).toMatchObject({ title: 'second try', transcriptPath: reverted.file, status: 'paused' });
    expect(chronicle.sessions.findByNative('codex', b.id)?.title).toBe('Landing page');
  });

  it('marks a session active while its lock is held, and paused when released', async () => {
    const codex = new FakeCodexHome();
    const { id } = codex.writeRollout({ cwd: '/repos/api' });
    codex.start(id, 4242);
    const chronicle = codex.chronicle();
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.findByNative('codex', id)).toMatchObject({ status: 'active', processId: 4242, terminalId: 'ttys004' });

    // The lock file stays behind after exit; only the held lock counted.
    codex.stop(id);
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.findByNative('codex', id)).toMatchObject({ status: 'paused', processId: null });
  });

  it('builds resume and fork commands', () => {
    const adapter = new CodexAdapter({ codexHome: '/x', executable: 'codex' });
    const s = { nativeSessionId: 'abc', workingDirectory: '/repos/api' } as Session;
    expect(adapter.resumeCommand(s)).toEqual({ command: 'codex', args: ['resume', 'abc'], cwd: '/repos/api' });
    expect(adapter.resumeCommand(s, { fork: true }).args).toEqual(['fork', 'abc']);
  });

  it('compares versions', () => {
    expect(compareVersions('0.154.9', '0.155.0')).toBeLessThan(0);
    expect(compareVersions('0.174.0', '0.155.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
  });
});
