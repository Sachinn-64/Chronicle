import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate, openDatabase, schemaVersion, SchemaTooNewError } from '../src/storage/db.js';
import { LATEST_SCHEMA_VERSION } from '../src/storage/migrations.js';
import { ProjectRepository, SessionRepository } from '../src/storage/repositories.js';
import { tmpDir } from './helpers.js';

describe('storage', () => {
  it('migrates a fresh database to the latest version, idempotently', () => {
    const db = openDatabase(path.join(tmpDir(), 'v.db'));
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(migrate(db)).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    db.close();
  });

  it('refuses to open a database from a newer build', () => {
    const file = path.join(tmpDir(), 'v.db');
    const db = openDatabase(file);
    db.pragma(`user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openDatabase(file)).toThrow(SchemaTooNewError);
  });

  it('rolls back a failing migration', () => {
    const db = openDatabase(':memory:', []);
    expect(() =>
      migrate(db, [{ version: 1, name: 'broken', sql: 'CREATE TABLE a (x INT); THIS IS NOT SQL;' }]),
    ).toThrow();
    expect(schemaVersion(db)).toBe(0);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").get()).toBeUndefined();
  });

  it('upserts projects by repository path', () => {
    const db = openDatabase(':memory:');
    const repo = new ProjectRepository(db);
    const a = repo.upsert({ name: 'x', repositoryPath: '/r/x', remoteUrl: null });
    const b = repo.upsert({ name: 'x', repositoryPath: '/r/x', remoteUrl: 'git@h:o/x.git' });
    expect(b.id).toBe(a.id);
    expect(repo.list()).toHaveLength(1);
    expect(repo.get(a.id)?.remoteUrl).toBe('git@h:o/x.git');
  });

  it('keeps sessions unique per (agent, native id) and escapes LIKE wildcards in prefix search', () => {
    const db = openDatabase(':memory:');
    const sessions = new SessionRepository(db);
    const input = {
      agent: 'claude-code' as const,
      nativeSessionId: 'aaaa-1',
      projectId: null,
      title: 't',
      workingDirectory: '/w',
      gitBranch: 'main',
      transcriptPath: null,
      transcriptMtime: null,
      transcriptSize: null,
      messageCount: 1,
      startedAt: 1,
      lastActivity: 5,
    };
    const first = sessions.upsertDiscovered(input);
    const second = sessions.upsertDiscovered({ ...input, lastActivity: 3, title: 't2' });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.session.id).toBe(first.session.id);
    expect(second.session.lastActivity).toBe(5); // never moves backwards
    expect(second.session.title).toBe('t2');
    expect(sessions.findByIdPrefix('%')).toEqual([]);
    expect(sessions.findByIdPrefix('aaaa')).toHaveLength(1);
  });
});
