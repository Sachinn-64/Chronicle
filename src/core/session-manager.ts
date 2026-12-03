import fs from 'node:fs';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { AgentAdapter, LiveSession } from '../adapters/types.js';
import type { EventRepository, ProjectRepository, SessionRepository } from '../storage/repositories.js';
import type { ProjectResolver } from './project-resolver.js';
import type { Session, SessionStatus } from './types.js';

export interface SyncReport {
  agent: string;
  discovered: number;
  updated: number;
  unchanged: number;
  transitions: Array<{ sessionId: string; from: SessionStatus; to: SessionStatus }>;
  errors: string[];
}

export class AmbiguousSessionError extends Error {
  constructor(readonly ref: string, readonly candidates: Session[]) {
    super(`'${ref}' matches ${candidates.length} sessions; use a longer id.`);
    this.name = 'AmbiguousSessionError';
  }
}

export class SessionNotFoundError extends Error {
  constructor(readonly ref: string) {
    super(`No session matches '${ref}'.`);
    this.name = 'SessionNotFoundError';
  }
}

/**
 * Keeps the registry in step with what agents have on disk and what is running.
 *
 * Status rules (per session, evaluated on every sync):
 *   live record + process running          -> active
 *   live record + process gone             -> interrupted   (unclean exit evidence)
 *   was active, record removed             -> paused        (agent exited normally)
 *   was interrupted/recoverable/completed  -> unchanged until it runs again
 *   transcript missing on disk             -> unknown
 *   otherwise                              -> paused
 */
export class SessionManager {
  constructor(
    private readonly adapters: AdapterRegistry,
    private readonly projects: ProjectRepository,
    private readonly sessions: SessionRepository,
    private readonly events: EventRepository,
    private readonly resolver: ProjectResolver,
    private readonly now: () => number = Date.now,
  ) {}

  async syncAll(): Promise<SyncReport[]> {
    const reports: SyncReport[] = [];
    for (const adapter of this.adapters.all()) reports.push(await this.sync(adapter));
    return reports;
  }

  async sync(adapter: AgentAdapter): Promise<SyncReport> {
    const report: SyncReport = {
      agent: adapter.id,
      discovered: 0,
      updated: 0,
      unchanged: 0,
      transitions: [],
      errors: [],
    };
    const seen = new Set<string>();

    // 1. Transcripts on disk.
    if (adapter.capabilities.discoverSessions) {
      try {
        for await (const d of adapter.discoverSessions({
          knownFingerprint: (id) => this.sessions.transcriptFingerprint(adapter.id, id),
        })) {
          seen.add(d.nativeSessionId);
          if (d.kind === 'unchanged') {
            report.unchanged++;
            continue;
          }
          const project = this.projects.upsert(this.resolver.resolve(d.metadata.workingDirectory));
          const { session, created } = this.sessions.upsertDiscovered({
            agent: adapter.id,
            nativeSessionId: d.nativeSessionId,
            projectId: project.id,
            title: d.metadata.title,
            workingDirectory: d.metadata.workingDirectory,
            gitBranch: d.metadata.gitBranch,
            transcriptPath: d.transcriptPath,
            transcriptMtime: d.transcriptMtime,
            transcriptSize: d.transcriptSize,
            messageCount: d.metadata.promptCount,
            startedAt: d.metadata.startedAt,
            lastActivity: d.metadata.lastActivity,
          });
          if (created) {
            report.discovered++;
            this.events.record(session.id, 'discovered', { source: 'transcript', path: d.transcriptPath });
          } else {
            report.updated++;
          }
        }
      } catch (err) {
        report.errors.push(`discovery failed: ${(err as Error).message}`);
      }
    }

    // 2. Running processes.
    const live = new Map<string, LiveSession>();
    const liveSupported = adapter.capabilities.detectLiveSessions;
    if (liveSupported) {
      try {
        for (const l of await adapter.liveSessions()) {
          const prev = live.get(l.nativeSessionId);
          // If several records point at one session, a running one wins.
          if (!prev || (!prev.alive && l.alive)) live.set(l.nativeSessionId, l);
        }
      } catch (err) {
        report.errors.push(`live-session detection failed: ${(err as Error).message}`);
      }
    }

    // A freshly started session may be running before its transcript exists.
    for (const l of live.values()) {
      if (!l.alive || seen.has(l.nativeSessionId) || !l.workingDirectory) continue;
      if (this.sessions.findByNative(adapter.id, l.nativeSessionId)) continue;
      const project = this.projects.upsert(this.resolver.resolve(l.workingDirectory));
      const { session } = this.sessions.upsertDiscovered({
        agent: adapter.id,
        nativeSessionId: l.nativeSessionId,
        projectId: project.id,
        title: null,
        workingDirectory: l.workingDirectory,
        gitBranch: null,
        transcriptPath: null,
        transcriptMtime: null,
        transcriptSize: null,
        messageCount: 0,
        startedAt: l.recordUpdatedAt ?? this.now(),
        lastActivity: l.recordUpdatedAt ?? this.now(),
      });
      report.discovered++;
      this.events.record(session.id, 'discovered', { source: 'live-process', pid: l.pid });
    }

    // 3. Derive status for every known session of this agent.
    for (const s of this.sessions.mapByNative(adapter.id).values()) {
      const l = live.get(s.nativeSessionId);
      // Agent-reported activity time is evidence; "we saw the process" is not.
      if (l?.alive && l.recordUpdatedAt) this.sessions.touch(s.id, l.recordUpdatedAt);
      const next = this.deriveStatus(s, l, liveSupported);
      const changed =
        next.status !== s.status ||
        next.processId !== s.processId ||
        next.terminalId !== s.terminalId ||
        next.activity !== s.activity ||
        next.endedAt !== s.endedAt;
      if (!changed) continue;
      this.sessions.updateRuntime(s.id, next);
      if (next.status !== s.status) {
        report.transitions.push({ sessionId: s.id, from: s.status, to: next.status });
        this.events.record(s.id, 'status_changed', {
          from: s.status,
          to: next.status,
          pid: next.processId ?? s.processId,
          tty: next.terminalId ?? s.terminalId,
        });
      }
    }

    return report;
  }

  private deriveStatus(
    s: Session,
    live: LiveSession | undefined,
    liveSupported: boolean,
  ): { status: SessionStatus; processId: number | null; terminalId: string | null; activity: string | null; endedAt: number | null } {
    if (live?.alive) {
      return { status: 'active', processId: live.pid, terminalId: live.tty, activity: live.activity, endedAt: null };
    }
    const ended = (status: SessionStatus) => ({
      status,
      processId: null,
      terminalId: s.terminalId, // keep last known terminal for recovery context
      activity: null,
      endedAt: s.endedAt ?? (s.status === 'active' ? this.now() : null),
    });
    if (live && !live.alive) {
      // Record left behind with no matching process: unclean exit.
      return { ...ended(s.status === 'recoverable' ? 'recoverable' : 'interrupted'), processId: live.pid };
    }
    if (s.status === 'interrupted' || s.status === 'recoverable' || s.status === 'completed') {
      return { ...ended(s.status), processId: s.processId };
    }
    if (s.transcriptPath && !fs.existsSync(s.transcriptPath)) return ended('unknown');
    if (!s.transcriptPath && !liveSupported) return ended('unknown');
    return ended('paused');
  }

  /**
   * Resolve a user-supplied reference: chronicle id / native id prefix, then a
   * case-insensitive title match.
   */
  resolve(ref: string): Session {
    const trimmed = ref.trim();
    if (!trimmed) throw new SessionNotFoundError(ref);
    if (/^[0-9a-f-]+$/i.test(trimmed)) {
      const byId = this.sessions.findByIdPrefix(trimmed.toLowerCase());
      if (byId.length === 1) return byId[0]!;
      if (byId.length > 1) {
        const exact = byId.find((s) => s.id === trimmed || s.nativeSessionId === trimmed);
        if (exact) return exact;
        throw new AmbiguousSessionError(ref, byId);
      }
    }
    const needle = trimmed.toLowerCase();
    const byTitle = this.sessions.list().filter((s) => s.title?.toLowerCase().includes(needle));
    if (byTitle.length === 1) return byTitle[0]!;
    if (byTitle.length > 1) throw new AmbiguousSessionError(ref, byTitle);
    throw new SessionNotFoundError(ref);
  }
}
