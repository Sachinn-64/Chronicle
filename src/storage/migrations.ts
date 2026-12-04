/**
 * Versioned, forward-only schema migrations.
 *
 * Rules:
 * - Never edit a migration that has shipped; add a new one.
 * - Each migration runs inside a transaction together with the bump of
 *   PRAGMA user_version, so a failed migration leaves the DB untouched.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: /* sql */ `
      CREATE TABLE projects (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL,
        repository_path  TEXT NOT NULL UNIQUE,
        remote_url       TEXT,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      );

      CREATE TABLE sessions (
        id                 TEXT PRIMARY KEY,
        agent              TEXT NOT NULL,
        native_session_id  TEXT NOT NULL,
        project_id         TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title              TEXT,
        working_directory  TEXT NOT NULL,
        git_branch         TEXT,
        status             TEXT NOT NULL DEFAULT 'unknown'
                           CHECK (status IN ('active','paused','interrupted','recoverable','completed','unknown')),
        process_id         INTEGER,
        terminal_id        TEXT,
        activity           TEXT,
        transcript_path    TEXT,
        transcript_mtime   INTEGER,
        transcript_size    INTEGER,
        message_count      INTEGER NOT NULL DEFAULT 0,
        started_at         INTEGER,
        last_activity      INTEGER,
        ended_at           INTEGER,
        parent_session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL,
        UNIQUE (agent, native_session_id)
      );
      CREATE INDEX idx_sessions_project       ON sessions(project_id);
      CREATE INDEX idx_sessions_status        ON sessions(status);
      CREATE INDEX idx_sessions_last_activity ON sessions(last_activity DESC);

      -- Append-only audit trail of everything Chronicle observes or does.
      CREATE TABLE session_events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        type        TEXT NOT NULL,
        data        TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX idx_session_events_session ON session_events(session_id, created_at);

      CREATE TABLE checkpoints (
        id                TEXT PRIMARY KEY,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        checkpoint_type   TEXT NOT NULL,
        serialized_state  TEXT NOT NULL,
        created_at        INTEGER NOT NULL
      );
      CREATE INDEX idx_checkpoints_session ON checkpoints(session_id, created_at);

      CREATE TABLE context_packages (
        id                 TEXT PRIMARY KEY,
        source_session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        destination_agent  TEXT NOT NULL,
        context            TEXT NOT NULL,
        created_at         INTEGER NOT NULL
      );

      CREATE TABLE decisions (
        id           TEXT PRIMARY KEY,
        project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id   TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        title        TEXT NOT NULL,
        description  TEXT NOT NULL,
        evidence     TEXT,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX idx_decisions_project ON decisions(project_id);
    `,
  },
  {
    version: 2,
    name: 'archive, context, search index, memory',
    sql: /* sql */ `
      -- Gzipped copy of the agent's transcript under ~/.chronicle/archive, so a
      -- session survives the agent deleting its own file.
      ALTER TABLE sessions ADD COLUMN archive_path TEXT;
      ALTER TABLE sessions ADD COLUMN archived_mtime INTEGER;
      ALTER TABLE sessions ADD COLUMN archived_at INTEGER;

      -- Structured context extracted from the transcript (JSON), cached per
      -- transcript fingerprint. Also marks the session as indexed for search.
      CREATE TABLE session_context (
        session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        source_mtime  INTEGER NOT NULL,
        source_size   INTEGER NOT NULL,
        context       TEXT NOT NULL,
        updated_at    INTEGER NOT NULL
      );

      -- Full-text index over prompts and replies.
      CREATE VIRTUAL TABLE message_fts USING fts5(
        text,
        session_id UNINDEXED,
        role UNINDEXED,
        at UNINDEXED,
        tokenize = 'porter unicode61'
      );

      -- Project memory shared across sessions and agents.
      CREATE TABLE memories (
        id                 TEXT PRIMARY KEY,
        project_id         TEXT REFERENCES projects(id) ON DELETE CASCADE,
        kind               TEXT NOT NULL CHECK (kind IN ('decision','convention','issue','note','todo')),
        text               TEXT NOT NULL,
        source_agent       TEXT,
        source_session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        origin_machine     TEXT,
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL,
        deleted_at         INTEGER
      );
      CREATE INDEX idx_memories_project ON memories(project_id, updated_at DESC);
    `,
  },
  {
    version: 3,
    name: 'sync',
    sql: /* sql */ `
      -- Sessions seen on other machines through \`chronicle sync\`. Read-only here.
      CREATE TABLE remote_sessions (
        machine_id     TEXT NOT NULL,
        session_id     TEXT NOT NULL,
        machine_name   TEXT,
        data           TEXT NOT NULL,
        last_activity  INTEGER,
        PRIMARY KEY (machine_id, session_id)
      );

      CREATE TABLE sync_state (
        machine_id      TEXT PRIMARY KEY,
        machine_name    TEXT,
        last_pulled_at  INTEGER,
        last_exported   INTEGER
      );
    `,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
