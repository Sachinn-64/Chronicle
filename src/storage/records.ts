import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';

/* ------------------------------------------------------------------------ */
/* Memories: project knowledge shared across sessions and agents            */
/* ------------------------------------------------------------------------ */

export const MEMORY_KINDS = ['decision', 'convention', 'issue', 'note', 'todo'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface Memory {
  id: string;
  /** null = applies to every project. */
  projectId: string | null;
  kind: MemoryKind;
  text: string;
  sourceAgent: string | null;
  sourceSessionId: string | null;
  originMachine: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

interface MemoryRow {
  id: string;
  project_id: string | null;
  kind: MemoryKind;
  text: string;
  source_agent: string | null;
  source_session_id: string | null;
  origin_machine: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const toMemory = (r: MemoryRow): Memory => ({
  id: r.id,
  projectId: r.project_id,
  kind: r.kind,
  text: r.text,
  sourceAgent: r.source_agent,
  sourceSessionId: r.source_session_id,
  originMachine: r.origin_machine,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});

export class MemoryRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  add(input: {
    projectId: string | null;
    kind: MemoryKind;
    text: string;
    sourceAgent?: string | null;
    sourceSessionId?: string | null;
    originMachine?: string | null;
  }): Memory {
    const ts = this.now();
    const m: Memory = {
      id: randomUUID(),
      projectId: input.projectId,
      kind: input.kind,
      text: input.text.trim(),
      sourceAgent: input.sourceAgent ?? null,
      sourceSessionId: input.sourceSessionId ?? null,
      originMachine: input.originMachine ?? null,
      createdAt: ts,
      updatedAt: ts,
      deletedAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO memories (id, project_id, kind, text, source_agent, source_session_id, origin_machine, created_at, updated_at)
         VALUES (@id, @projectId, @kind, @text, @sourceAgent, @sourceSessionId, @originMachine, @createdAt, @updatedAt)`,
      )
      .run(m);
    return m;
  }

  get(id: string): Memory | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined;
    return row ? toMemory(row) : null;
  }

  findByPrefix(prefix: string): Memory[] {
    const like = prefix.replace(/[%_\\]/g, (c) => '\\' + c) + '%';
    return (
      this.db.prepare(`SELECT * FROM memories WHERE id LIKE ? ESCAPE '\\' AND deleted_at IS NULL`).all(like) as MemoryRow[]
    ).map(toMemory);
  }

  /**
   * Live memories, newest first. With projectId, includes global memories
   * (project_id NULL) unless `includeGlobal` is false.
   */
  list(filter: { projectId?: string | null; includeGlobal?: boolean; kinds?: MemoryKind[]; query?: string; limit?: number } = {}): Memory[] {
    const where = ['deleted_at IS NULL'];
    const params: unknown[] = [];
    if (filter.projectId !== undefined) {
      if (filter.projectId === null) where.push('project_id IS NULL');
      else if (filter.includeGlobal === false) {
        where.push('project_id = ?');
        params.push(filter.projectId);
      } else {
        where.push('(project_id = ? OR project_id IS NULL)');
        params.push(filter.projectId);
      }
    }
    if (filter.kinds?.length) {
      where.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
      params.push(...filter.kinds);
    }
    if (filter.query?.trim()) {
      for (const word of filter.query.trim().split(/\s+/)) {
        where.push(`text LIKE ? ESCAPE '\\'`);
        params.push('%' + word.replace(/[%_\\]/g, (c) => '\\' + c) + '%');
      }
    }
    const sql =
      `SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC` +
      (filter.limit ? ` LIMIT ${Math.max(1, Math.floor(filter.limit))}` : '');
    return (this.db.prepare(sql).all(...params) as MemoryRow[]).map(toMemory);
  }

  update(id: string, changes: { text?: string; kind?: MemoryKind }): void {
    const m = this.get(id);
    if (!m) return;
    this.db
      .prepare('UPDATE memories SET text = ?, kind = ?, updated_at = ? WHERE id = ?')
      .run(changes.text?.trim() ?? m.text, changes.kind ?? m.kind, this.now(), id);
  }

  /** Soft delete, so the deletion can be synced to other machines. */
  remove(id: string): void {
    const ts = this.now();
    this.db.prepare('UPDATE memories SET deleted_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, id);
  }

  /** Every row including deleted ones (for sync). */
  all(): Memory[] {
    return (this.db.prepare('SELECT * FROM memories').all() as MemoryRow[]).map(toMemory);
  }

  /** Insert or replace a row coming from another machine. */
  put(m: Memory): void {
    this.db
      .prepare(
        `INSERT INTO memories (id, project_id, kind, text, source_agent, source_session_id, origin_machine, created_at, updated_at, deleted_at)
         VALUES (@id, @projectId, @kind, @text, @sourceAgent, @sourceSessionId, @originMachine, @createdAt, @updatedAt, @deletedAt)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, kind = excluded.kind, text = excluded.text,
           source_agent = excluded.source_agent, origin_machine = excluded.origin_machine,
           updated_at = excluded.updated_at, deleted_at = excluded.deleted_at`,
      )
      .run({ ...m, sourceSessionId: null });
  }
}

/* ------------------------------------------------------------------------ */
/* Checkpoints                                                              */
/* ------------------------------------------------------------------------ */

export type CheckpointType = 'manual' | 'auto' | 'before-handoff' | 'crash';

export interface Checkpoint<T = unknown> {
  id: string;
  sessionId: string;
  type: CheckpointType;
  state: T;
  createdAt: number;
}

export class CheckpointRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  add<T>(sessionId: string, type: CheckpointType, state: T): Checkpoint<T> {
    const cp = { id: randomUUID(), sessionId, type, state, createdAt: this.now() };
    this.db
      .prepare('INSERT INTO checkpoints (id, session_id, checkpoint_type, serialized_state, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(cp.id, sessionId, type, JSON.stringify(state), cp.createdAt);
    return cp;
  }

  forSession<T>(sessionId: string, limit = 20): Array<Checkpoint<T>> {
    const rows = this.db
      .prepare('SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(sessionId, limit) as Array<{ id: string; session_id: string; checkpoint_type: CheckpointType; serialized_state: string; created_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      type: r.checkpoint_type,
      state: JSON.parse(r.serialized_state) as T,
      createdAt: r.created_at,
    }));
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM checkpoints').get() as { n: number }).n;
  }
}

/* ------------------------------------------------------------------------ */
/* Handoff packages                                                         */
/* ------------------------------------------------------------------------ */

export interface StoredPackage<T = unknown> {
  id: string;
  sourceSessionId: string;
  destinationAgent: string;
  context: T;
  createdAt: number;
}

export class PackageRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  add<T>(sourceSessionId: string, destinationAgent: string, context: T, id: string = randomUUID()): StoredPackage<T> {
    const p = { id, sourceSessionId, destinationAgent, context, createdAt: this.now() };
    this.db
      .prepare('INSERT INTO context_packages (id, source_session_id, destination_agent, context, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(p.id, sourceSessionId, destinationAgent, JSON.stringify(context), p.createdAt);
    return p;
  }

  forSession<T>(sessionId: string): Array<StoredPackage<T>> {
    const rows = this.db
      .prepare('SELECT * FROM context_packages WHERE source_session_id = ? ORDER BY created_at DESC')
      .all(sessionId) as Array<{ id: string; source_session_id: string; destination_agent: string; context: string; created_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      sourceSessionId: r.source_session_id,
      destinationAgent: r.destination_agent,
      context: JSON.parse(r.context) as T,
      createdAt: r.created_at,
    }));
  }
}
