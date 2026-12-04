import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { DB } from '../storage/db.js';
import type { Memory } from '../storage/records.js';
import type { Chronicle } from './chronicle.js';
import type { Project } from './types.js';

/**
 * Encrypted sync through a shared folder (Dropbox, iCloud Drive, a git repo,
 * a USB stick). Each machine writes only its own file,
 * `chronicle-<machine-id>.sync`, and reads everyone else's, so there are no
 * write conflicts on the files themselves.
 *
 * File: "CHRSYNC1" | salt(16) | iv(12) | tag(16) | AES-256-GCM(gzip(JSON)).
 * The key comes from the passphrase with scrypt. Nothing is readable without it.
 */

const MAGIC = Buffer.from('CHRSYNC1');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export interface SyncBundle {
  format: 'chronicle.sync/v1';
  machine: { id: string; name: string };
  exportedAt: number;
  projects: Array<{ id: string; name: string; path: string; remote: string | null }>;
  memories: Memory[];
  sessions: Array<{
    id: string;
    agent: string;
    title: string | null;
    status: string;
    projectId: string | null;
    workingDirectory: string;
    gitBranch: string | null;
    messageCount: number;
    startedAt: number | null;
    lastActivity: number | null;
  }>;
}

export function encrypt(data: Buffer, passphrase: string): Buffer {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(data)), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export class WrongPassphraseError extends Error {
  constructor(file: string) {
    super(`Can't decrypt ${path.basename(file)}: wrong passphrase, or the file is damaged.`);
    this.name = 'WrongPassphraseError';
  }
}

export function decrypt(buf: Buffer, passphrase: string, file = 'sync file'): Buffer {
  if (buf.length < 52 || !buf.subarray(0, 8).equals(MAGIC)) throw new Error(`${path.basename(file)} is not a Chronicle sync file.`);
  const salt = buf.subarray(8, 24);
  const iv = buf.subarray(24, 36);
  const tag = buf.subarray(36, 52);
  const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return zlib.gunzipSync(Buffer.concat([decipher.update(buf.subarray(52)), decipher.final()]));
  } catch {
    throw new WrongPassphraseError(file);
  }
}

export function syncFile(dir: string, machineId: string): string {
  return path.join(dir, `chronicle-${machineId}.sync`);
}

export function exportBundle(chronicle: Chronicle): SyncBundle {
  return {
    format: 'chronicle.sync/v1',
    machine: { id: chronicle.config.get('machine.id'), name: chronicle.config.get('machine.name') },
    exportedAt: Date.now(),
    projects: chronicle.projects.list().map((p) => ({ id: p.id, name: p.name, path: p.repositoryPath, remote: p.remoteUrl })),
    memories: chronicle.memories.all(),
    sessions: chronicle.sessions.list().map((s) => ({
      id: s.id,
      agent: s.agent,
      title: s.title,
      status: s.status,
      projectId: s.projectId,
      workingDirectory: s.workingDirectory,
      gitBranch: s.gitBranch,
      messageCount: s.messageCount,
      startedAt: s.startedAt,
      lastActivity: s.lastActivity,
    })),
  };
}

export interface PullReport {
  machine: string;
  memoriesAdded: number;
  memoriesUpdated: number;
  memoriesDeleted: number;
  conflicts: Array<{ memoryId: string; kept: string; other: string }>;
  sessions: number;
  projectsCreated: number;
}

/**
 * Merge another machine's bundle into this database.
 *
 * Memories: newest edit wins. If both sides changed a memory since the last
 * pull from that machine, that's a conflict: the newer text is kept and the
 * other is saved as a separate note, so nothing is lost.
 */
export function importBundle(chronicle: Chronicle, db: DB, b: SyncBundle): PullReport {
  const report: PullReport = {
    machine: b.machine.name,
    memoriesAdded: 0,
    memoriesUpdated: 0,
    memoriesDeleted: 0,
    conflicts: [],
    sessions: 0,
    projectsCreated: 0,
  };
  const state = db.prepare('SELECT last_pulled_at AS at FROM sync_state WHERE machine_id = ?').get(b.machine.id) as { at: number } | undefined;
  const lastPulled = state?.at ?? 0;

  // Map their project ids to ours: same remote, else same name, else create.
  const local = chronicle.projects.list();
  const projectMap = new Map<string, string>();
  for (const rp of b.projects) {
    const match =
      (rp.remote && local.find((p) => p.remoteUrl === rp.remote)) || local.find((p) => p.repositoryPath === rp.path) || local.find((p) => p.name === rp.name);
    if (match) projectMap.set(rp.id, match.id);
  }
  const ensureProject = (remoteId: string): string => {
    const mapped = projectMap.get(remoteId);
    if (mapped) return mapped;
    const rp = b.projects.find((p) => p.id === remoteId)!;
    const created: Project = chronicle.projects.upsert({ name: rp.name, repositoryPath: rp.path, remoteUrl: rp.remote });
    projectMap.set(remoteId, created.id);
    report.projectsCreated++;
    return created.id;
  };

  db.transaction(() => {
    for (const theirs of b.memories) {
      const projectId = theirs.projectId ? (b.projects.some((p) => p.id === theirs.projectId) ? ensureProject(theirs.projectId) : null) : null;
      const incoming: Memory = { ...theirs, projectId };
      const mine = chronicle.memories.get(theirs.id);
      if (!mine) {
        if (theirs.deletedAt) continue; // never seen, already deleted
        chronicle.memories.put(incoming);
        report.memoriesAdded++;
        continue;
      }
      if (theirs.updatedAt <= mine.updatedAt) continue; // ours is as new or newer
      const bothChanged = mine.updatedAt > lastPulled && theirs.updatedAt > lastPulled;
      if (bothChanged && !mine.deletedAt && !theirs.deletedAt && mine.text !== theirs.text) {
        chronicle.memories.add({
          projectId: mine.projectId,
          kind: 'note',
          text: `Conflicting edit kept from this machine for memory ${mine.id.slice(0, 8)}: ${mine.text}`,
          sourceAgent: 'chronicle sync',
        });
        report.conflicts.push({ memoryId: mine.id, kept: theirs.text, other: mine.text });
      }
      chronicle.memories.put(incoming);
      if (theirs.deletedAt && !mine.deletedAt) report.memoriesDeleted++;
      else report.memoriesUpdated++;
    }

    db.prepare('DELETE FROM remote_sessions WHERE machine_id = ?').run(b.machine.id);
    const ins = db.prepare('INSERT INTO remote_sessions (machine_id, session_id, machine_name, data, last_activity) VALUES (?, ?, ?, ?, ?)');
    for (const s of b.sessions) {
      const project = b.projects.find((p) => p.id === s.projectId);
      ins.run(b.machine.id, s.id, b.machine.name, JSON.stringify({ ...s, project: project?.name ?? null }), s.lastActivity);
      report.sessions++;
    }
    db.prepare(
      `INSERT INTO sync_state (machine_id, machine_name, last_pulled_at, last_exported) VALUES (?, ?, ?, ?)
       ON CONFLICT(machine_id) DO UPDATE SET machine_name = excluded.machine_name, last_pulled_at = excluded.last_pulled_at, last_exported = excluded.last_exported`,
    ).run(b.machine.id, b.machine.name, Date.now(), b.exportedAt);
  })();
  return report;
}

export function push(chronicle: Chronicle, dir: string, passphrase: string): { file: string; bytes: number; bundle: SyncBundle } {
  fs.mkdirSync(dir, { recursive: true });
  const bundle = exportBundle(chronicle);
  const data = encrypt(Buffer.from(JSON.stringify(bundle)), passphrase);
  const file = syncFile(dir, bundle.machine.id);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { file, bytes: data.length, bundle };
}

export function pull(chronicle: Chronicle, dir: string, passphrase: string): PullReport[] {
  const me = chronicle.config.get('machine.id');
  const reports: PullReport[] = [];
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => /^chronicle-.+\.sync$/.test(f) && f !== path.basename(syncFile(dir, me)));
  } catch {
    return reports;
  }
  for (const f of files) {
    const full = path.join(dir, f);
    const bundle = JSON.parse(decrypt(fs.readFileSync(full), passphrase, full).toString('utf8')) as SyncBundle;
    if (bundle.format !== 'chronicle.sync/v1') throw new Error(`${f} uses an unsupported format (${String(bundle.format)}). Upgrade Chronicle.`);
    reports.push(importBundle(chronicle, chronicle.db, bundle));
  }
  return reports;
}

export interface RemoteSession {
  machineId: string;
  machineName: string | null;
  id: string;
  agent: string;
  title: string | null;
  status: string;
  project: string | null;
  workingDirectory: string;
  gitBranch: string | null;
  lastActivity: number | null;
}

export function remoteSessions(db: DB, limit = 50): RemoteSession[] {
  const rows = db
    .prepare('SELECT machine_id, machine_name, data FROM remote_sessions ORDER BY last_activity DESC NULLS LAST LIMIT ?')
    .all(limit) as Array<{ machine_id: string; machine_name: string | null; data: string }>;
  return rows.map((r) => ({ machineId: r.machine_id, machineName: r.machine_name, ...(JSON.parse(r.data) as Omit<RemoteSession, 'machineId' | 'machineName'>) }));
}

export function syncState(db: DB): Array<{ machineId: string; machineName: string | null; lastPulledAt: number | null; lastExported: number | null }> {
  return (
    db.prepare('SELECT machine_id AS machineId, machine_name AS machineName, last_pulled_at AS lastPulledAt, last_exported AS lastExported FROM sync_state').all() as Array<{
      machineId: string;
      machineName: string | null;
      lastPulledAt: number | null;
      lastExported: number | null;
    }>
  );
}
