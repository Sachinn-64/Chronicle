import { describe, expect, it } from 'vitest';
import { buildHistory, computeAnalytics, localDate, windowStart } from '../src/core/insights.js';
import type { Project, Session } from '../src/core/types.js';
import { parseAgentOption, parseDuration, parsePositiveInt } from '../src/cli/options.js';
import { FakeClaudeHome, openTestChronicle } from './helpers.js';

const DAY = 86_400_000;

function session(overrides: Partial<Session>): Session {
  return {
    id: 'id-' + Math.random().toString(16).slice(2),
    agent: 'claude-code',
    nativeSessionId: 'native',
    projectId: 'p1',
    title: null,
    workingDirectory: '/w',
    gitBranch: null,
    status: 'paused',
    processId: null,
    terminalId: null,
    activity: null,
    transcriptPath: null,
    transcriptMtime: null,
    archivePath: null,
    archivedMtime: null,
    archivedAt: null,
    messageCount: 0,
    startedAt: null,
    lastActivity: null,
    endedAt: null,
    parentSessionId: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe('history', () => {
  it('merges session starts with real events and drops first-sight noise', async () => {
    const claude = new FakeClaudeHome();
    const crashed = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'a', at: '2026-11-01T10:00:00Z' }] });
    const exited = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'b', at: '2026-11-02T10:00:00Z' }] });
    claude.writeTranscript({ cwd: '/repos/other', turns: [{ prompt: 'c', at: '2026-11-03T10:00:00Z' }] });
    const pidA = claude.startProcess(crashed, '/repos/app');
    const pidB = claude.startProcess(exited, '/repos/app');
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll(); // first sight: discovered + unknown -> active/paused

    claude.crash(pidA);
    claude.exitCleanly(pidB);
    await chronicle.manager.syncAll();
    const a = chronicle.sessions.findByNative('claude-code', crashed)!;
    chronicle.events.record(a.id, 'resumed', { fork: true });

    const events = chronicle.events.recent({ excludeTypes: ['discovered'] });
    const entries = buildHistory(chronicle.sessions.list(), events);
    const summary = entries.map((e) => `${e.session.nativeSessionId === crashed ? 'A' : e.session.nativeSessionId === exited ? 'B' : 'C'}:${e.type}:${e.data?.to ?? ''}`);

    expect(summary).toHaveLength(6);
    expect(summary).toEqual(
      expect.arrayContaining(['A:resumed:', 'A:status_changed:interrupted', 'B:status_changed:paused']),
    );
    // Starts come from transcript timestamps, so they sort oldest at the end.
    expect(summary.slice(-3)).toEqual(['C:started:', 'B:started:', 'A:started:']);
    expect(entries.every((e, i) => i === 0 || entries[i - 1]!.at >= e.at)).toBe(true);
  });

  it('keeps a crash found on first sight, and respects since', () => {
    const s = session({ id: 's1', startedAt: 1_000 });
    const events = [
      { id: 1, sessionId: 's1', type: 'status_changed', data: { from: 'unknown', to: 'interrupted' }, createdAt: 5_000 },
      { id: 2, sessionId: 's1', type: 'status_changed', data: { from: 'unknown', to: 'paused' }, createdAt: 5_000 },
    ];
    expect(buildHistory([s], events).map((e) => e.type)).toEqual(['status_changed', 'started']);
    expect(buildHistory([s], events, { since: 2_000 }).map((e) => e.data?.to)).toEqual(['interrupted']);
  });
});

describe('event queries', () => {
  it('counts crashes, resumes and forks, filtered by project', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'hi' }] });
    claude.writeTranscript({ cwd: '/repos/other', turns: [{ prompt: 'hi' }] });
    const pid = claude.startProcess(id, '/repos/app');
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    claude.crash(pid);
    await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', id)!;
    chronicle.events.record(s.id, 'resumed', { fork: false });
    chronicle.events.record(s.id, 'resumed', { fork: true });

    expect(chronicle.events.recoveryCounts()).toEqual({ crashesDetected: 1, resumes: 2, forks: 1 });
    const other = chronicle.projects.list().find((p) => p.name === 'other')!;
    expect(chronicle.events.recoveryCounts({ projectIds: [other.id] })).toEqual({ crashesDetected: 0, resumes: 0, forks: 0 });
    expect(chronicle.events.recent({ projectIds: [] })).toEqual([]);
    expect(chronicle.events.recent({ excludeTypes: ['discovered'] }).some((e) => e.type === 'discovered')).toBe(false);
    expect(chronicle.events.recent({ limit: 2 })).toHaveLength(2);
  });
});

describe('analytics', () => {
  it('summarises sessions active in the window', () => {
    const now = new Date(2026, 11, 4, 15, 0).getTime(); // Dec 4, 15:00 local
    const projects = new Map<string, Project>([
      ['p1', { id: 'p1', name: 'api', repositoryPath: '/r/api', remoteUrl: null, createdAt: 0, updatedAt: 0 }],
      ['p2', { id: 'p2', name: 'web', repositoryPath: '/r/web', remoteUrl: null, createdAt: 0, updatedAt: 0 }],
    ]);
    const sessions = [
      session({ projectId: 'p1', status: 'active', messageCount: 10, startedAt: now - 1 * DAY, lastActivity: now }),
      session({ projectId: 'p1', status: 'interrupted', messageCount: 5, startedAt: now - 2 * DAY, lastActivity: now - DAY }),
      session({ projectId: 'p2', status: 'paused', messageCount: 3, startedAt: now, lastActivity: now }),
      // Outside a 7-day window:
      session({ projectId: 'p2', status: 'paused', messageCount: 99, startedAt: now - 20 * DAY, lastActivity: now - 20 * DAY }),
    ];
    const a = computeAnalytics(sessions, projects, { crashesDetected: 1, resumes: 2, forks: 0 }, { days: 7, now });

    expect(a.since).toBe(windowStart(7, now));
    expect(a.totals).toEqual({ sessions: 3, projects: 2, prompts: 18 });
    expect(a.byStatus).toMatchObject({ active: 1, interrupted: 1, paused: 1 });
    expect(a.byProject.map((p) => [p.name, p.sessions, p.prompts])).toEqual([
      ['api', 2, 15],
      ['web', 1, 3],
    ]);
    expect(a.daily).toHaveLength(7);
    expect(a.daily.at(-1)).toEqual({ date: localDate(now), sessions: 1 });
    expect(a.daily.at(-2)!.sessions).toBe(1);
    expect(a.daily.at(-3)!.sessions).toBe(1);
    expect(a.recovery.resumes).toBe(2);
  });

  it('caps the daily chart and treats days=1 as today', () => {
    const now = new Date(2026, 11, 4, 15, 0).getTime();
    expect(computeAnalytics([], new Map(), { crashesDetected: 0, resumes: 0, forks: 0 }, { days: 90, now }).daily).toHaveLength(14);
    expect(windowStart(1, now)).toBe(new Date(2026, 11, 4).getTime());
  });
});

describe('option parsing', () => {
  it('parses durations and positive integers', () => {
    expect(parseDuration('30m')).toBe(30 * 60_000);
    expect(parseDuration('7d')).toBe(7 * DAY);
    expect(parseDuration('2W')).toBe(14 * DAY);
    expect(() => parseDuration('5x')).toThrow(/Invalid duration/);
    expect(() => parseDuration('0d')).toThrow();
    expect(parsePositiveInt('12', '--limit')).toBe(12);
    expect(() => parsePositiveInt('0', '--limit')).toThrow();
    expect(() => parsePositiveInt('1.5', '--limit')).toThrow();
  });

  it('parses --agent, accepting short names and rejecting unsupported agents', () => {
    expect(parseAgentOption(undefined)).toBeUndefined();
    expect(parseAgentOption('claude')).toBe('claude-code');
    expect(parseAgentOption('Claude-Code')).toBe('claude-code');
    expect(parseAgentOption('codex')).toBe('codex');
    expect(() => parseAgentOption('cursor')).toThrow(/Unknown agent/);
  });
});
