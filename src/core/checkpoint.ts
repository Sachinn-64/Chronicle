import type { SessionContext } from './context-engine.js';
import { gitStatus } from './git.js';
import type { Session, SessionStatus } from './types.js';

/** What a checkpoint stores: the session's context plus the repository state at that moment. */
export interface CheckpointState {
  note: string | null;
  status: SessionStatus;
  title: string | null;
  workingDirectory: string;
  git: {
    branch: string | null;
    head: string | null;
    dirtyFiles: Array<{ code: string; path: string }>;
  } | null;
  context: SessionContext | null;
}

export function snapshot(s: Session, context: SessionContext | null, note: string | null = null): CheckpointState {
  const git = gitStatus(s.workingDirectory);
  return {
    note,
    status: s.status,
    title: s.title,
    workingDirectory: s.workingDirectory,
    git: git ? { branch: git.branch, head: git.head, dirtyFiles: git.files.slice(0, 200) } : null,
    context,
  };
}
