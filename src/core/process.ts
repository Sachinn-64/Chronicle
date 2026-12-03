import { execFileSync } from 'node:child_process';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Controlling terminal, e.g. "ttys007"; null if none. */
  tty: string | null;
  /** Approximate start time (epoch ms), derived from elapsed time. */
  startedAt: number;
  command: string;
}

/**
 * Inspect a set of PIDs in one `ps` call. Missing PIDs are simply absent from
 * the result. Works on macOS and Linux; on other platforms returns an empty map
 * (callers must treat "unknown" distinctly from "dead" via `processInspectionSupported`).
 */
export function inspectProcesses(pids: number[], now: number = Date.now()): Map<number, ProcessInfo> {
  const result = new Map<number, ProcessInfo>();
  const valid = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
  if (!valid.length || !processInspectionSupported()) return result;
  let out: string;
  try {
    out = execFileSync('ps', ['-o', 'pid=,ppid=,etime=,tty=,command=', '-p', valid.join(',')], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    // ps exits 1 when none of the PIDs exist; stdout is still valid (empty).
    const e = err as { status?: number; stdout?: string };
    if (e.status === 1) out = e.stdout ?? '';
    else throw err;
  }
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const elapsed = parseEtime(m[3]!);
    const tty = m[4]!;
    result.set(pid, {
      pid,
      ppid: Number(m[2]),
      tty: tty === '??' || tty === '?' || tty === '-' ? null : tty,
      startedAt: elapsed == null ? 0 : now - elapsed,
      command: m[5]!,
    });
  }
  return result;
}

export function processInspectionSupported(): boolean {
  return process.platform === 'darwin' || process.platform === 'linux';
}

/** Parse ps etime `[[dd-]hh:]mm:ss` into milliseconds. */
export function parseEtime(etime: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return null;
  const [, d, h, mi, s] = m;
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60 + Number(s)) * 1000;
}
