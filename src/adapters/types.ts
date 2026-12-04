import type { AgentId, Session } from '../core/types.js';

/**
 * What an adapter can actually do. Adapters must not claim a capability they
 * cannot deliver; commands check these flags and fall back explicitly.
 */
export interface AdapterCapabilities {
  /** Can enumerate this agent's sessions from local storage. */
  discoverSessions: boolean;
  /** Can read conversation content (for search / context extraction). */
  readTranscript: boolean;
  /** Can reopen the original conversation through the agent's own mechanism. */
  resumeNative: boolean;
  /** Can map running OS processes to native session ids. */
  detectLiveSessions: boolean;
  /** Can fork a resumed conversation into a new native session. */
  forkOnResume: boolean;
}

export interface DetectionResult {
  installed: boolean;
  version: string | null;
  executable: string | null;
  dataDir: string | null;
  dataDirExists: boolean;
  notes: string[];
}

/** Metadata an adapter extracts from a native transcript. Evidence only — no guessing. */
export interface TranscriptMetadata {
  workingDirectory: string;
  gitBranch: string | null;
  title: string | null;
  promptCount: number;
  startedAt: number | null;
  lastActivity: number | null;
}

export type DiscoveredSession =
  | {
      kind: 'unchanged';
      nativeSessionId: string;
    }
  | {
      kind: 'parsed';
      nativeSessionId: string;
      transcriptPath: string;
      transcriptMtime: number;
      transcriptSize: number;
      metadata: TranscriptMetadata;
    };

export interface LiveSession {
  nativeSessionId: string;
  pid: number;
  workingDirectory: string | null;
  /** Agent-reported activity, e.g. "busy" | "idle". */
  activity: string | null;
  tty: string | null;
  /** true: process verified running. false: record exists but process is gone
   *  (or the PID was reused by an unrelated process). */
  alive: boolean;
  recordUpdatedAt: number | null;
}

export interface ResumeCommand {
  command: string;
  args: string[];
  cwd: string;
}

export interface ResumeOptions {
  /** Start a new native session branched from the original conversation. */
  fork?: boolean;
}

export interface DiscoveryContext {
  /** Fingerprint of the transcript as last parsed, to skip unchanged files. */
  knownFingerprint(nativeSessionId: string): { mtime: number; size: number } | null;
}

/**
 * One step of a conversation in an agent-independent shape. Adapters produce
 * these from their own transcript format; the context engine and search index
 * only ever see this.
 */
export type ConversationEvent =
  | { kind: 'prompt'; at: number | null; text: string }
  | { kind: 'reply'; at: number | null; text: string }
  | {
      kind: 'tool';
      at: number | null;
      name: string;
      /** Files the tool wrote or edited (as given; may be relative). */
      files: string[];
      /** Shell command, for command-running tools. */
      command: string | null;
    }
  | { kind: 'todos'; at: number | null; todos: Array<{ content: string; status: string }> };

export interface AgentAdapter {
  readonly id: AgentId;
  readonly displayName: string;
  readonly capabilities: AdapterCapabilities;

  detect(): Promise<DetectionResult>;
  discoverSessions(ctx: DiscoveryContext): AsyncIterable<DiscoveredSession>;
  /** Live process records. Only called when capabilities.detectLiveSessions. */
  liveSessions(): Promise<LiveSession[]>;
  /** Build the native resume invocation. Only called when capabilities.resumeNative. */
  resumeCommand(session: Session, opts?: ResumeOptions): ResumeCommand;
  /** Start a brand-new session in `cwd`, optionally with a first prompt (used by handoff). */
  newSessionCommand(cwd: string, prompt?: string): ResumeCommand;
  /** Turn transcript lines into conversation events. Only called when capabilities.readTranscript. */
  readConversation(lines: AsyncIterable<string>): AsyncIterable<ConversationEvent>;
}
