import type { AgentId, Project, Session, SessionEvent, SessionStatus } from './types.js';

/* ------------------------------------------------------------------------ */
/* History                                                                  */
/* ------------------------------------------------------------------------ */

export interface HistoryEntry {
  at: number;
  /** 'started' comes from the transcript; everything else is a recorded event type. */
  type: string;
  session: Session;
  data: Record<string, unknown> | null;
}

/**
 * Merge session starts (from transcript timestamps) with recorded events into
 * one timeline, newest first.
 *
 * Skipped as noise:
 * - `discovered` events: they mark when Chronicle first saw a session, not
 *   anything the user did.
 * - `unknown -> paused` and `unknown -> active`: the first classification of a
 *   session Chronicle just found (already closed, or already running). The
 *   `started` entry covers it. `unknown -> interrupted` is kept: it's a crash.
 */
export function buildHistory(sessions: Session[], events: SessionEvent[], opts: { since?: number } = {}): HistoryEntry[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const since = opts.since ?? -Infinity;
  const entries: HistoryEntry[] = [];

  for (const s of sessions) {
    if (s.startedAt != null && s.startedAt >= since) {
      entries.push({ at: s.startedAt, type: 'started', session: s, data: null });
    }
  }
  for (const e of events) {
    const session = byId.get(e.sessionId);
    if (!session || e.createdAt < since || isNoise(e)) continue;
    entries.push({ at: e.createdAt, type: e.type, session, data: e.data });
  }
  return entries.sort((a, b) => b.at - a.at);
}

function isNoise(e: SessionEvent): boolean {
  if (e.type === 'discovered') return true;
  return e.type === 'status_changed' && e.data?.from === 'unknown' && (e.data?.to === 'paused' || e.data?.to === 'active');
}

/* ------------------------------------------------------------------------ */
/* Analytics                                                                */
/* ------------------------------------------------------------------------ */

export interface Analytics {
  days: number;
  since: number;
  totals: { sessions: number; projects: number; prompts: number };
  /** Current status of the sessions in the window. */
  byStatus: Record<SessionStatus, number>;
  byProject: Array<{ projectId: string | null; name: string; sessions: number; prompts: number; lastActivity: number | null }>;
  byAgent: Array<{ agent: AgentId; sessions: number }>;
  /** Sessions started per local calendar day, oldest first. */
  daily: Array<{ date: string; sessions: number }>;
  recovery: { crashesDetected: number; resumes: number; forks: number };
}

const DAY_MS = 86_400_000;

/**
 * Summarise sessions that were active in the last `days` days.
 * A session counts if its last activity falls inside the window.
 */
export function computeAnalytics(
  sessions: Session[],
  projects: Map<string, Project>,
  recovery: Analytics['recovery'],
  opts: { days: number; now?: number; chartDays?: number },
): Analytics {
  const now = opts.now ?? Date.now();
  const since = windowStart(opts.days, now);
  const inWindow = sessions.filter((s) => s.lastActivity != null && s.lastActivity >= since);

  const byStatus: Record<SessionStatus, number> = {
    active: 0,
    paused: 0,
    interrupted: 0,
    recoverable: 0,
    completed: 0,
    unknown: 0,
  };
  const projectStats = new Map<string, Analytics['byProject'][number]>();
  const agentStats = new Map<AgentId, number>();
  let prompts = 0;

  for (const s of inWindow) {
    byStatus[s.status]++;
    prompts += s.messageCount;
    agentStats.set(s.agent, (agentStats.get(s.agent) ?? 0) + 1);

    const key = s.projectId ?? '';
    let p = projectStats.get(key);
    if (!p) {
      p = { projectId: s.projectId, name: projects.get(key)?.name ?? '(no project)', sessions: 0, prompts: 0, lastActivity: null };
      projectStats.set(key, p);
    }
    p.sessions++;
    p.prompts += s.messageCount;
    p.lastActivity = Math.max(p.lastActivity ?? 0, s.lastActivity ?? 0);
  }

  const chartDays = Math.min(opts.days, opts.chartDays ?? 14);
  const daily: Analytics['daily'] = [];
  const dayIndex = new Map<string, number>();
  for (let i = chartDays - 1; i >= 0; i--) {
    const date = localDate(startOfLocalDay(now) - i * DAY_MS + DAY_MS / 2);
    dayIndex.set(date, daily.length);
    daily.push({ date, sessions: 0 });
  }
  for (const s of sessions) {
    if (s.startedAt == null) continue;
    const i = dayIndex.get(localDate(s.startedAt));
    if (i != null) daily[i]!.sessions++;
  }

  return {
    days: opts.days,
    since,
    totals: { sessions: inWindow.length, projects: projectStats.size, prompts },
    byStatus,
    byProject: [...projectStats.values()].sort(
      (a, b) => b.sessions - a.sessions || (b.lastActivity ?? 0) - (a.lastActivity ?? 0),
    ),
    byAgent: [...agentStats.entries()].map(([agent, n]) => ({ agent, sessions: n })).sort((a, b) => b.sessions - a.sessions),
    daily,
    recovery,
  };
}

/** Start of the analytics window: local midnight `days - 1` days ago, so `1` means today. */
export function windowStart(days: number, now: number = Date.now()): number {
  return startOfLocalDay(now) - (days - 1) * DAY_MS;
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** YYYY-MM-DD in local time. */
export function localDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
