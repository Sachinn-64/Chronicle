import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import type { AgentId, Project, Session, SessionEvent, SessionStatus } from '../core/types.js';

/* ------------------------------------------------------------------------ */
/* Row mapping                                                              */
/* ------------------------------------------------------------------------ */

interface ProjectRow {
  id: string;
  name: string;
  repository_path: string;
  remote_url: string | null;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  id: string;
  agent: string;
  native_session_id: string;
  project_id: string | null;
  title: string | null;
  working_directory: string;
  git_branch: string | null;
  status: string;
  process_id: number | null;
  terminal_id: string | null;
  activity: string | null;
  transcript_path: string | null;
  transcript_mtime: number | null;
  transcript_size: number | null;
  message_count: number;
  started_at: number | null;
  last_activity: number | null;
  ended_at: number | null;
  parent_session_id: string | null;
  created_at: number;
  updated_at: number;
}

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  repositoryPath: r.repository_path,
  remoteUrl: r.remote_url,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toSession = (r: SessionRow): Session => ({
  id: r.id,
  agent: r.agent as AgentId,
  nativeSessionId: r.native_session_id,
  projectId: r.project_id,
  title: r.title,
  workingDirectory: r.working_directory,
  gitBranch: r.git_branch,
  status: r.status as SessionStatus,
  processId: r.process_id,
  terminalId: r.terminal_id,
  activity: r.activity,
  transcriptPath: r.transcript_path,
  messageCount: r.message_count,
  startedAt: r.started_at,
  lastActivity: r.last_activity,
  endedAt: r.ended_at,
  parentSessionId: r.parent_session_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/* ------------------------------------------------------------------------ */
/* Projects                                                                 */
/* ------------------------------------------------------------------------ */

export class ProjectRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  findByPath(repositoryPath: string): Project | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE repository_path = ?')
      .get(repositoryPath) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  get(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  list(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY name COLLATE NOCASE').all() as ProjectRow[]).map(
      toProject,
    );
  }

  /** Insert or update a project keyed by repository path. */
  upsert(input: { name: string; repositoryPath: string; remoteUrl: string | null }): Project {
    const existing = this.findByPath(input.repositoryPath);
    const ts = this.now();
    if (existing) {
      if (existing.name !== input.name || existing.remoteUrl !== input.remoteUrl) {
        this.db
          .prepare('UPDATE projects SET name = ?, remote_url = ?, updated_at = ? WHERE id = ?')
          .run(input.name, input.remoteUrl, ts, existing.id);
        return { ...existing, name: input.name, remoteUrl: input.remoteUrl, updatedAt: ts };
      }
      return existing;
    }
    const project: Project = {
      id: randomUUID(),
      name: input.name,
      repositoryPath: input.repositoryPath,
      remoteUrl: input.remoteUrl,
      createdAt: ts,
      updatedAt: ts,
    };
    this.db
      .prepare(
        `INSERT INTO projects (id, name, repository_path, remote_url, created_at, updated_at)
         VALUES (@id, @name, @repositoryPath, @remoteUrl, @createdAt, @updatedAt)`,
      )
      .run(project);
    return project;
  }

  /** Project rows with session counts by status. */
  listWithCounts(): Array<Project & { sessionCount: number; activeCount: number; lastActivity: number | null }> {
    const rows = this.db
      .prepare(
        `SELECT p.*,
                COUNT(s.id)                                        AS session_count,
                COALESCE(SUM(CASE WHEN s.status = 'active' THEN 1 ELSE 0 END), 0) AS active_count,
                MAX(s.last_activity)                               AS last_activity
           FROM projects p
           LEFT JOIN sessions s ON s.project_id = p.id
          GROUP BY p.id
          ORDER BY last_activity DESC NULLS LAST, p.name COLLATE NOCASE`,
      )
      .all() as Array<ProjectRow & { session_count: number; active_count: number; last_activity: number | null }>;
    return rows.map((r) => ({
      ...toProject(r),
      sessionCount: r.session_count,
      activeCount: r.active_count,
      lastActivity: r.last_activity,
    }));
  }
}

/* ------------------------------------------------------------------------ */
/* Sessions                                                                 */
/* ------------------------------------------------------------------------ */

export interface SessionUpsert {
  agent: AgentId;
  nativeSessionId: string;
  projectId: string | null;
  title: string | null;
  workingDirectory: string;
  gitBranch: string | null;
  transcriptPath: string | null;
  transcriptMtime: number | null;
  transcriptSize: number | null;
  messageCount: number;
  startedAt: number | null;
  lastActivity: number | null;
}

export interface SessionRuntimeUpdate {
  status: SessionStatus;
  processId: number | null;
  terminalId: string | null;
  activity: string | null;
  endedAt: number | null;
}

export interface SessionFilter {
  projectId?: string;
  agent?: AgentId;
  statuses?: SessionStatus[];
  limit?: number;
}

export class SessionRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  get(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  findByNative(agent: AgentId, nativeSessionId: string): Session | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE agent = ? AND native_session_id = ?')
      .get(agent, nativeSessionId) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  /** Cached transcript fingerprint, used to skip re-parsing unchanged files. */
  transcriptFingerprint(agent: AgentId, nativeSessionId: string): { mtime: number; size: number } | null {
    const row = this.db
      .prepare(
        'SELECT transcript_mtime AS mtime, transcript_size AS size FROM sessions WHERE agent = ? AND native_session_id = ?',
      )
      .get(agent, nativeSessionId) as { mtime: number | null; size: number | null } | undefined;
    if (!row || row.mtime == null || row.size == null) return null;
    return { mtime: row.mtime, size: row.size };
  }

  /**
   * Insert or update the transcript-derived metadata of a session.
   * Runtime fields (status/process) are owned by updateRuntime().
   */
  upsertDiscovered(input: SessionUpsert): { session: Session; created: boolean } {
    const existing = this.findByNative(input.agent, input.nativeSessionId);
    const ts = this.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE sessions SET
             project_id = @projectId, title = @title, working_directory = @workingDirectory,
             git_branch = @gitBranch, transcript_path = @transcriptPath,
             transcript_mtime = @transcriptMtime, transcript_size = @transcriptSize,
             message_count = @messageCount,
             started_at = COALESCE(started_at, @startedAt),
             last_activity = MAX(COALESCE(last_activity, 0), COALESCE(@lastActivity, 0)),
             updated_at = @updatedAt
           WHERE id = @id`,
        )
        .run({ ...input, id: existing.id, updatedAt: ts });
      return { session: this.get(existing.id)!, created: false };
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO sessions (
           id, agent, native_session_id, project_id, title, working_directory, git_branch,
           status, transcript_path, transcript_mtime, transcript_size, message_count,
           started_at, last_activity, created_at, updated_at)
         VALUES (
           @id, @agent, @nativeSessionId, @projectId, @title, @workingDirectory, @gitBranch,
           'unknown', @transcriptPath, @transcriptMtime, @transcriptSize, @messageCount,
           @startedAt, @lastActivity, @createdAt, @updatedAt)`,
      )
      .run({ ...input, id, createdAt: ts, updatedAt: ts });
    return { session: this.get(id)!, created: true };
  }

  updateRuntime(id: string, update: SessionRuntimeUpdate): void {
    this.db
      .prepare(
        `UPDATE sessions SET status = @status, process_id = @processId, terminal_id = @terminalId,
           activity = @activity, ended_at = @endedAt, updated_at = @updatedAt
         WHERE id = @id`,
      )
      .run({ ...update, id, updatedAt: this.now() });
  }

  touch(id: string, lastActivity: number): void {
    this.db
      .prepare('UPDATE sessions SET last_activity = MAX(COALESCE(last_activity, 0), ?), updated_at = ? WHERE id = ?')
      .run(lastActivity, this.now(), id);
  }

  list(filter: SessionFilter = {}): Session[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId) {
      where.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.agent) {
      where.push('agent = ?');
      params.push(filter.agent);
    }
    if (filter.statuses?.length) {
      where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
      params.push(...filter.statuses);
    }
    const sql =
      'SELECT * FROM sessions' +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY last_activity DESC NULLS LAST' +
      (filter.limit ? ` LIMIT ${Math.max(1, Math.floor(filter.limit))}` : '');
    return (this.db.prepare(sql).all(...params) as SessionRow[]).map(toSession);
  }

  /** Sessions for an agent, keyed by native id. */
  mapByNative(agent: AgentId): Map<string, Session> {
    const rows = this.db.prepare('SELECT * FROM sessions WHERE agent = ?').all(agent) as SessionRow[];
    return new Map(rows.map((r) => [r.native_session_id, toSession(r)]));
  }

  /**
   * Find sessions whose chronicle id or native id starts with `prefix`.
   * Prefix matching lets users type short ids like `chronicle resume 7f3a`.
   */
  findByIdPrefix(prefix: string): Session[] {
    const like = prefix.replace(/[%_\\]/g, (c) => '\\' + c) + '%';
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
          WHERE id LIKE ? ESCAPE '\\' OR native_session_id LIKE ? ESCAPE '\\'
          ORDER BY last_activity DESC NULLS LAST`,
      )
      .all(like, like) as SessionRow[];
    return rows.map(toSession);
  }

  countByStatus(): Record<SessionStatus, number> {
    const counts: Record<SessionStatus, number> = {
      active: 0,
      paused: 0,
      interrupted: 0,
      recoverable: 0,
      completed: 0,
      unknown: 0,
    };
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM sessions GROUP BY status').all() as Array<{
      status: SessionStatus;
      n: number;
    }>;
    for (const r of rows) counts[r.status] = r.n;
    return counts;
  }
}

/* ------------------------------------------------------------------------ */
/* Events                                                                   */
/* ------------------------------------------------------------------------ */

export class EventRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  record(sessionId: string, type: string, data?: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO session_events (session_id, type, data, created_at) VALUES (?, ?, ?, ?)')
      .run(sessionId, type, data ? JSON.stringify(data) : null, this.now());
  }

  forSession(sessionId: string, limit = 50): SessionEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM session_events WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(sessionId, limit) as Array<{ id: number; session_id: string; type: string; data: string | null; created_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      type: r.type,
      data: r.data ? (JSON.parse(r.data) as Record<string, unknown>) : null,
      createdAt: r.created_at,
    }));
  }
}
