import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { humanPromptText, parseTranscript } from '../src/adapters/claude-code/transcript.js';
import { parseEtime } from '../src/core/process.js';
import { FakeClaudeHome } from './helpers.js';

describe('Claude Code transcript parser', () => {
  it('extracts cwd, branch, timestamps and prompt count', async () => {
    const home = new FakeClaudeHome();
    const id = home.writeTranscript({
      cwd: '/repos/app',
      turns: [
        { prompt: 'add login', reply: 'ok', branch: 'feat/a', at: '2026-01-01T10:00:00Z' },
        { prompt: 'now tests', reply: 'done', branch: 'feat/b', at: '2026-01-01T11:00:00Z' },
      ],
    });
    const meta = await parseTranscript(home.transcriptPath('/repos/app', id));
    expect(meta).toMatchObject({
      workingDirectory: '/repos/app',
      gitBranch: 'feat/b',
      title: 'add login',
      promptCount: 2,
      startedAt: Date.parse('2026-01-01T10:00:00Z'),
      lastActivity: Date.parse('2026-01-01T11:00:00Z'),
    });
  });

  it('prefers custom title, then AI title, over the first prompt', async () => {
    const home = new FakeClaudeHome();
    const id = home.writeTranscript({
      cwd: '/repos/app',
      turns: [{ prompt: 'hello' }],
      extra: [
        { type: 'ai-title', aiTitle: 'AI title' },
        { type: 'custom-title', customTitle: 'Mine' },
      ],
    });
    expect((await parseTranscript(home.transcriptPath('/repos/app', id)))?.title).toBe('Mine');
  });

  it('ignores sidechains, tool results, meta and malformed lines; null when no conversation', async () => {
    const home = new FakeClaudeHome();
    const id = home.writeTranscript({ cwd: '/repos/app', turns: [] });
    const file = home.transcriptPath('/repos/app', id);
    fs.appendFileSync(
      file,
      [
        '{not json',
        JSON.stringify({ type: 'user', isSidechain: true, cwd: '/elsewhere', message: { content: 'sub' } }),
        JSON.stringify({ type: 'ai-title', aiTitle: 'x' }),
      ].join('\n') + '\n',
    );
    expect(await parseTranscript(file)).toBeNull();

    fs.appendFileSync(
      file,
      [
        JSON.stringify({ type: 'user', cwd: '/repos/app', isMeta: true, message: { content: 'meta' } }),
        JSON.stringify({ type: 'user', cwd: '/repos/app', message: { content: [{ type: 'tool_result', content: 'r' }] } }),
        JSON.stringify({ type: 'user', cwd: '/repos/app', message: { content: '<command-name>/clear</command-name>' } }),
      ].join('\n') + '\n',
    );
    const meta = await parseTranscript(file);
    expect(meta?.workingDirectory).toBe('/repos/app');
    expect(meta?.promptCount).toBe(0);
    expect(meta?.title).toBe('x');
  });

  it('humanPromptText handles text blocks', () => {
    expect(humanPromptText({ content: [{ type: 'text', text: '  fix   the\nbug ' }] })).toBe('fix the bug');
    expect(humanPromptText({ content: [] })).toBeNull();
    expect(humanPromptText(null)).toBeNull();
  });
});

describe('Claude Code live sessions', () => {
  it('verifies processes and rejects stale or reused PIDs', async () => {
    const home = new FakeClaudeHome();
    const running = home.startProcess('11111111-1111-1111-1111-111111111111', '/repos/a', { pid: 101, tty: 'ttys004', status: 'busy' });
    const crashed = home.startProcess('22222222-2222-2222-2222-222222222222', '/repos/a', { pid: 102 });
    home.crash(crashed);
    const reused = home.startProcess('33333333-3333-3333-3333-333333333333', '/repos/a', { pid: 103, command: '/usr/bin/vim' });
    // PID 104 exists and is claude, but started at a different time than the record claims.
    home.writeLiveRecord(104, { pid: 104, sessionId: '44444444-4444-4444-4444-444444444444', startedAt: Date.now() - 86_400_000 });
    home.procs.set(104, { pid: 104, ppid: 1, tty: null, startedAt: Date.now(), command: 'claude' });

    const live = new Map((await home.adapter().liveSessions()).map((l) => [l.pid, l]));
    expect(live.get(running)).toMatchObject({ alive: true, tty: 'ttys004', activity: 'busy' });
    expect(live.get(crashed)?.alive).toBe(false);
    expect(live.get(reused)?.alive).toBe(false);
    expect(live.get(104)?.alive).toBe(false);
  });

  it('builds the native resume command in the original directory', () => {
    const adapter = new FakeClaudeHome().adapter();
    const s = { nativeSessionId: 'abc', workingDirectory: '/repos/a' } as Parameters<typeof adapter.resumeCommand>[0];
    expect(adapter.resumeCommand(s)).toMatchObject({ args: ['--resume', 'abc'], cwd: '/repos/a' });
    expect(adapter.resumeCommand(s, { fork: true }).args).toEqual(['--resume', 'abc', '--fork-session']);
  });
});

describe('parseEtime', () => {
  it.each([
    ['05:07', 307_000],
    ['1:02:03', 3_723_000],
    ['2-01:00:00', 2 * 86_400_000 + 3_600_000],
    ['garbage', null],
  ])('%s', (input, expected) => expect(parseEtime(input)).toBe(expected));
});
