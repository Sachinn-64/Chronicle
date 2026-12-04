import type { DB } from './db.js';

export interface IndexedMessage {
  role: 'user' | 'assistant';
  at: number | null;
  text: string;
}

export interface SearchHit {
  sessionId: string;
  role: string;
  at: number | null;
  /** Matched text with \u0001 … \u0002 around each hit. */
  snippet: string;
  rank: number;
}

/** Cached session context and the full-text index of messages. */
export class ContextRepository {
  constructor(private readonly db: DB, private readonly now: () => number = Date.now) {}

  get(sessionId: string): { context: unknown; mtime: number; size: number } | null {
    const row = this.db
      .prepare('SELECT context, source_mtime AS mtime, source_size AS size FROM session_context WHERE session_id = ?')
      .get(sessionId) as { context: string; mtime: number; size: number } | undefined;
    return row ? { context: JSON.parse(row.context) as unknown, mtime: row.mtime, size: row.size } : null;
  }

  fingerprint(sessionId: string): { mtime: number; size: number } | null {
    const row = this.db
      .prepare('SELECT source_mtime AS mtime, source_size AS size FROM session_context WHERE session_id = ?')
      .get(sessionId) as { mtime: number; size: number } | undefined;
    return row ?? null;
  }

  /** Replace a session's context and indexed messages in one transaction. */
  save(sessionId: string, fp: { mtime: number; size: number }, context: unknown, messages: IndexedMessage[]): void {
    const del = this.db.prepare('DELETE FROM message_fts WHERE session_id = ?');
    const ins = this.db.prepare('INSERT INTO message_fts (text, session_id, role, at) VALUES (?, ?, ?, ?)');
    const up = this.db.prepare(
      `INSERT INTO session_context (session_id, source_mtime, source_size, context, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         source_mtime = excluded.source_mtime, source_size = excluded.source_size,
         context = excluded.context, updated_at = excluded.updated_at`,
    );
    this.db.transaction(() => {
      del.run(sessionId);
      for (const m of messages) ins.run(m.text, sessionId, m.role, m.at);
      up.run(sessionId, fp.mtime, fp.size, JSON.stringify(context), this.now());
    })();
  }

  /**
   * Full-text search. `query` is user text; every word must match, the last
   * one as a prefix. Returns hits best first.
   */
  search(query: string, opts: { sessionIds?: string[]; limit?: number } = {}): SearchHit[] {
    const match = toMatchExpression(query);
    if (!match) return [];
    const params: unknown[] = [match];
    let filter = '';
    if (opts.sessionIds) {
      if (!opts.sessionIds.length) return [];
      filter = ` AND session_id IN (${opts.sessionIds.map(() => '?').join(',')})`;
      params.push(...opts.sessionIds);
    }
    params.push(Math.max(1, opts.limit ?? 200));
    return this.db
      .prepare(
        `SELECT session_id AS sessionId, role, at,
                snippet(message_fts, 0, char(1), char(2), '…', 14) AS snippet,
                bm25(message_fts) AS rank
           FROM message_fts
          WHERE message_fts MATCH ?${filter}
          ORDER BY rank
          LIMIT ?`,
      )
      .all(...params) as SearchHit[];
  }

  indexedCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM session_context').get() as { n: number }).n;
  }
}

/** Quote every word so FTS5 syntax in user input can't cause errors. */
export function toMatchExpression(query: string): string | null {
  const words = query
    .split(/\s+/)
    .map((w) => w.replace(/"/g, '').trim())
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (!words.length) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? '*' : ''}`).join(' ');
}
