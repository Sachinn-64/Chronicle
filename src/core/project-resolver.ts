import path from 'node:path';
import { inspectRepo } from './git.js';

export interface ResolvedProject {
  name: string;
  repositoryPath: string;
  remoteUrl: string | null;
}

/**
 * Map a working directory to the project it belongs to.
 *
 * - Inside a git repo: the main repository root (worktrees fold into it).
 * - Outside git, or if the directory no longer exists: the directory itself.
 *
 * Results are memoised per process because many sessions share a cwd.
 */
export class ProjectResolver {
  private cache = new Map<string, ResolvedProject>();

  constructor(private readonly inspect: typeof inspectRepo = inspectRepo) {}

  resolve(cwd: string): ResolvedProject {
    const hit = this.cache.get(cwd);
    if (hit) return hit;
    const repo = this.inspect(cwd);
    const repositoryPath = repo?.root ?? path.resolve(cwd);
    const resolved: ResolvedProject = {
      name: projectName(repositoryPath, repo?.remoteUrl ?? null),
      repositoryPath,
      remoteUrl: repo?.remoteUrl ?? null,
    };
    this.cache.set(cwd, resolved);
    return resolved;
  }
}

/** Prefer the remote's repo name (e.g. github.com/acme/api.git -> api), else the dir name. */
export function projectName(repositoryPath: string, remoteUrl: string | null): string {
  if (remoteUrl) {
    const m = /([^/:]+?)(?:\.git)?\/?$/.exec(remoteUrl);
    if (m?.[1]) return m[1];
  }
  return path.basename(repositoryPath) || repositoryPath;
}
