import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { restoreTranscript, transcriptLines } from '../src/core/archive.js';
import { AmbiguousSessionError, SessionNotFoundError } from '../src/core/session-manager.js';
import { FakeClaudeHome, openTestChronicle } from './helpers.js';

describe('SessionManager', () => {
  it('Scenario 1: discovers and distinguishes sessions across projects', async () => {
    const claude = new FakeClaudeHome();
    const ids = [
      claude.writeTranscript({ cwd: '/repos/stdlib', turns: [{ prompt: 'vega plotting' }] }),
      claude.writeTranscript({ cwd: '/repos/stdlib/lib/ndarray', turns: [{ prompt: 'ndarray kernels' }] }),
      claude.writeTranscript({ cwd: '/repos/forge', turns: [{ prompt: 'backend architecture' }] }),
      claude.writeTranscript({ cwd: '/repos/forge', turns: [{ prompt: 'database' }] }),
      claude.writeTranscript({ cwd: '/repos/trinetra', turns: [{ prompt: 'face recognition' }] }),
    ];
    ids.forEach((id, i) => claude.startProcess(id, '/repos/x', { pid: 200 + i, tty: `ttys00${i}` }));

    const chronicle = openTestChronicle(claude);
    const [report] = await chronicle.manager.syncAll();
    expect(report!.discovered).toBe(5);

    const sessions = chronicle.sessions.list();
    expect(new Set(sessions.map((s) => s.nativeSessionId))).toEqual(new Set(ids));
    expect(sessions.every((s) => s.status === 'active')).toBe(true);
    expect(new Set(sessions.map((s) => s.terminalId)).size).toBe(5);

    const projects = chronicle.projects.listWithCounts();
    expect(projects.map((p) => [p.name, p.sessionCount]).sort()).toEqual([
      ['forge', 2],
      ['stdlib', 2], // subdirectory sessions fold into the repo
      ['trinetra', 1],
    ]);
  });

  it('Scenario 5: two sessions in one repo on different branches keep separate identities', async () => {
    const claude = new FakeClaudeHome();
    const a = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'feature A', branch: 'feat/a' }] });
    const b = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'feature B', branch: 'feat/b' }] });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    const sa = chronicle.sessions.findByNative('claude-code', a)!;
    const sb = chronicle.sessions.findByNative('claude-code', b)!;
    expect(sa.id).not.toBe(sb.id);
    expect(sa.projectId).toBe(sb.projectId);
    expect([sa.gitBranch, sb.gitBranch]).toEqual(['feat/a', 'feat/b']);
  });

  it('Scenario 2: a cleanly closed session becomes paused and stays resumable', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'hi' }] });
    const pid = claude.startProcess(id, '/repos/app', { tty: 'ttys009' });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.findByNative('claude-code', id)?.status).toBe('active');

    claude.exitCleanly(pid);
    const [report] = await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', id)!;
    expect(s.status).toBe('paused');
    expect(s.processId).toBeNull();
    expect(s.terminalId).toBe('ttys009'); // last known terminal kept for context
    expect(s.endedAt).not.toBeNull();
    expect(report!.transitions).toEqual([{ sessionId: s.id, from: 'active', to: 'paused' }]);
  });

  it('Scenarios 4 & 6: a killed process is detected as interrupted, and that sticks until resumed', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'hi' }] });
    const pid = claude.startProcess(id, '/repos/app');
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();

    claude.crash(pid);
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.findByNative('claude-code', id)?.status).toBe('interrupted');

    // Even if the agent later sweeps its stale record, the evidence is kept.
    fs.rmSync(`${claude.root}/sessions/${pid}.json`);
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.findByNative('claude-code', id)?.status).toBe('interrupted');

    // Resuming brings it back to active.
    claude.startProcess(id, '/repos/app');
    await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', id)!;
    expect(s.status).toBe('active');
    const types = chronicle.events.forSession(s.id).map((e) => `${e.type}:${e.data?.to ?? ''}`);
    expect(types).toEqual(['status_changed:active', 'status_changed:interrupted', 'status_changed:active', 'discovered:']);
  });

  it('registers a running session before its transcript exists', async () => {
    const claude = new FakeClaudeHome();
    claude.startProcess('55555555-5555-5555-5555-555555555555', '/repos/new');
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', '55555555-5555-5555-5555-555555555555');
    expect(s).toMatchObject({ status: 'active', transcriptPath: null, workingDirectory: '/repos/new' });
  });

  it('skips unchanged transcripts and marks deleted ones unknown', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'hi' }] });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    const [second] = await chronicle.manager.syncAll();
    expect(second).toMatchObject({ discovered: 0, updated: 0, unchanged: 1 });

    fs.rmSync(claude.transcriptPath('/repos/app', id));
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.findByNative('claude-code', id)?.status).toBe('unknown');
  });

  it('archives transcripts, keeps a deleted one resumable and can restore it', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'keep me' }] });
    const chronicle = openTestChronicle(claude, { archive: true });
    const [first] = await chronicle.manager.syncAll();
    expect(first!.archived).toBe(1);
    let s = chronicle.sessions.findByNative('claude-code', id)!;
    expect(s.archivePath && fs.existsSync(s.archivePath)).toBe(true);
    const [second] = await chronicle.manager.syncAll();
    expect(second!.archived).toBe(0); // unchanged transcript is not copied again

    const original = fs.readFileSync(s.transcriptPath!, 'utf8');
    fs.rmSync(s.transcriptPath!);
    await chronicle.manager.syncAll();
    s = chronicle.sessions.findByNative('claude-code', id)!;
    expect(s.status).toBe('paused');

    const lines: string[] = [];
    for await (const l of transcriptLines(s)!) lines.push(l);
    expect(lines.join('\n') + '\n').toBe(original);

    await restoreTranscript(s);
    expect(fs.readFileSync(s.transcriptPath!, 'utf8')).toBe(original);
  });

  it('resolves sessions by id prefix, native id and title', async () => {
    const claude = new FakeClaudeHome();
    const native = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'Vega legend work' }] });
    claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'Vega axis work' }] });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', native)!;

    expect(chronicle.manager.resolve(s.id.slice(0, 8)).id).toBe(s.id);
    expect(chronicle.manager.resolve(native).id).toBe(s.id);
    expect(chronicle.manager.resolve('legend').id).toBe(s.id);
    expect(() => chronicle.manager.resolve('vega')).toThrow(AmbiguousSessionError);
    expect(() => chronicle.manager.resolve('nothing-like-this')).toThrow(SessionNotFoundError);
  });
});
