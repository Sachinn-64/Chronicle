import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import type { Session } from './types.js';

/**
 * Gzipped copies of agent transcripts, kept in ~/.chronicle/archive/<agent>/.
 *
 * Agents delete their own transcripts (Claude Code after 30 days by default).
 * With a copy, Chronicle can still search a session and put the file back so
 * the agent can resume it.
 */
export function archiveFile(home: string, s: Pick<Session, 'agent' | 'nativeSessionId'>): string {
  return path.join(home, 'archive', s.agent, `${s.nativeSessionId}.jsonl.gz`);
}

/** Copy the session's transcript into the archive. Returns the archive path. */
export async function archiveTranscript(home: string, s: Session): Promise<string> {
  if (!s.transcriptPath) throw new Error('session has no transcript');
  const dest = archiveFile(home, s);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    await pipeline(fs.createReadStream(s.transcriptPath), zlib.createGzip(), fs.createWriteStream(tmp, { mode: 0o600 }));
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return dest;
}

export function hasArchive(s: Session): boolean {
  return Boolean(s.archivePath && fs.existsSync(s.archivePath));
}

export function transcriptAvailable(s: Session): boolean {
  return Boolean(s.transcriptPath && fs.existsSync(s.transcriptPath)) || hasArchive(s);
}

/**
 * Put an archived transcript back where the agent expects it. Never
 * overwrites an existing file. Returns the restored path.
 */
export async function restoreTranscript(s: Session): Promise<string> {
  if (!s.transcriptPath) throw new Error('session has no transcript path to restore to');
  if (fs.existsSync(s.transcriptPath)) return s.transcriptPath;
  if (!hasArchive(s)) throw new Error('no archived copy of this transcript');
  fs.mkdirSync(path.dirname(s.transcriptPath), { recursive: true });
  const tmp = `${s.transcriptPath}.chronicle-restore.tmp`;
  try {
    await pipeline(fs.createReadStream(s.archivePath!), zlib.createGunzip(), fs.createWriteStream(tmp));
    // Keep the original timestamps so the agent sorts it where it belongs.
    if (s.transcriptMtime) fs.utimesSync(tmp, new Date(), new Date(s.transcriptMtime));
    fs.renameSync(tmp, s.transcriptPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return s.transcriptPath;
}

/**
 * Lines of the session's transcript: the live file if it exists, otherwise
 * the archived copy. Null when neither is available.
 */
export function transcriptLines(s: Session): AsyncIterable<string> | null {
  let input: NodeJS.ReadableStream;
  if (s.transcriptPath && fs.existsSync(s.transcriptPath)) {
    input = fs.createReadStream(s.transcriptPath, { encoding: 'utf8' });
  } else if (hasArchive(s)) {
    input = fs.createReadStream(s.archivePath!).pipe(zlib.createGunzip()).setEncoding('utf8');
  } else {
    return null;
  }
  return readline.createInterface({ input, crlfDelay: Infinity });
}

/** Total size of the archive directory in bytes. */
export function archiveSize(home: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith('.gz')) {
        files++;
        bytes += fs.statSync(p).size;
      }
    }
  };
  walk(path.join(home, 'archive'));
  return { files, bytes };
}
