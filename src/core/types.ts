/**
 * Core domain types shared across Chronicle.
 *
 * Every timestamp is a Unix epoch in milliseconds.
 */

export type AgentId = 'claude-code' | 'codex' | 'cursor';

/**
 * Session lifecycle states.
 *
 * - active:      an agent process for this session is running right now.
 * - paused:      not running, ended normally (or no evidence of a crash); the
 *                conversation can be resumed natively.
 * - interrupted: evidence of an unclean exit (e.g. the agent left a live-process
 *                record behind whose process no longer exists).
 * - recoverable: interrupted session that the recovery engine has analysed and
 *                found a supported recovery path for (Phase 3).
 * - completed:   explicitly marked done by the user.
 * - unknown:     we cannot determine state (e.g. the native transcript is gone).
 */
export type SessionStatus =
  | 'active'
  | 'paused'
  | 'interrupted'
  | 'recoverable'
  | 'completed'
  | 'unknown';

export const SESSION_STATUSES: readonly SessionStatus[] = [
  'active',
  'paused',
  'interrupted',
  'recoverable',
  'completed',
  'unknown',
];

export interface Project {
  id: string;
  name: string;
  repositoryPath: string;
  remoteUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Session {
  id: string;
  agent: AgentId;
  nativeSessionId: string;
  projectId: string | null;
  title: string | null;
  workingDirectory: string;
  gitBranch: string | null;
  status: SessionStatus;
  processId: number | null;
  terminalId: string | null;
  /** Agent-reported activity while running, e.g. "busy" | "idle". */
  activity: string | null;
  transcriptPath: string | null;
  /** mtime of the transcript when last parsed. */
  transcriptMtime: number | null;
  /** Gzipped copy in ~/.chronicle/archive, if archived. */
  archivePath: string | null;
  /** transcriptMtime at the time of the last archive. */
  archivedMtime: number | null;
  archivedAt: number | null;
  messageCount: number;
  startedAt: number | null;
  lastActivity: number | null;
  endedAt: number | null;
  parentSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SessionEvent {
  id: number;
  sessionId: string;
  type: string;
  data: Record<string, unknown> | null;
  createdAt: number;
}
