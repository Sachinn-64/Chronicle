import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Read-only git inspection. Chronicle never runs mutating git commands.
 * Every call is bounded by a timeout and never goes through a shell.
 */
function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch {
    return null;
  }
}

export interface RepoInfo {
  /** Main repository root. For linked worktrees this is the main checkout, so
   *  all worktrees of one repo group under the same project. */
  root: string;
  /** Top-level of the checkout containing cwd (differs from root for worktrees). */
  worktree: string;
  remoteUrl: string | null;
}

export function inspectRepo(cwd: string): RepoInfo | null {
  if (!fs.existsSync(cwd)) return null;
  const worktree = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!worktree) return null;
  const commonDir = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  let root = worktree;
  if (commonDir && path.basename(commonDir) === '.git') root = path.dirname(commonDir);
  const remoteUrl = git(cwd, ['remote', 'get-url', 'origin']);
  return { root, worktree, remoteUrl: remoteUrl ? redactRemote(remoteUrl) : null };
}

/** Strip embedded credentials from remote URLs (https://user:token@host/...). */
export function redactRemote(url: string): string {
  return url.replace(/^(\w+:\/\/)[^/@]+@/, '$1');
}

export interface GitStatus {
  branch: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  conflicted: number;
  files: Array<{ code: string; path: string }>;
}

export function gitStatus(cwd: string): GitStatus | null {
  if (!fs.existsSync(cwd)) return null;
  const out = git(cwd, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal']);
  if (out == null) return null;
  const st: GitStatus = {
    branch: null,
    head: null,
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    conflicted: 0,
    files: [],
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const b = line.slice(14);
      st.branch = b === '(detached)' ? null : b;
    } else if (line.startsWith('# branch.oid ')) {
      const oid = line.slice(13);
      st.head = oid === '(initial)' ? null : oid;
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        st.ahead = Number(m[1]);
        st.behind = Number(m[2]);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const parts = line.split(' ');
      const xy = parts[1] ?? '..';
      if (xy[0] !== '.') st.staged++;
      if (xy[1] !== '.') st.modified++;
      const file = line.startsWith('2 ') ? (parts.slice(9).join(' ').split('\t')[0] ?? '') : parts.slice(8).join(' ');
      st.files.push({ code: xy, path: file });
    } else if (line.startsWith('u ')) {
      st.conflicted++;
      st.files.push({ code: 'UU', path: line.split(' ').slice(10).join(' ') });
    } else if (line.startsWith('? ')) {
      st.untracked++;
      st.files.push({ code: '??', path: line.slice(2) });
    }
  }
  return st;
}
