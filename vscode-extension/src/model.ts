/**
 * Pure data handling for the Chronicle CLI's JSON output.
 *
 * Nothing in this module imports `vscode`, so it can be unit tested with
 * node's built-in test runner.
 */
import * as path from 'node:path';

export type AgentId = 'claude-code' | 'codex' | 'cursor' | (string & {});
export type SessionStatus = 'active' | 'paused' | 'interrupted' | 'recoverable' | 'completed' | 'unknown';

const STATUSES: readonly SessionStatus[] = ['active', 'paused', 'interrupted', 'recoverable', 'completed', 'unknown'];

export interface Project {
  id: string;
  name: string;
  repositoryPath: string;
  remoteUrl: string | null;
}

export interface Session {
  id: string;
  agent: AgentId;
  nativeSessionId: string;
  title: string | null;
  workingDirectory: string;
  gitBranch: string | null;
  status: SessionStatus;
  processId: number | null;
  terminalId: string | null;
  activity: string | null;
  messageCount: number;
  startedAt: number | null;
  lastActivity: number | null;
  project: Project | null;
}

export interface GitState {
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

export interface SessionEvent {
  type: string;
  data: Record<string, unknown> | null;
  createdAt: number;
}

export interface SessionDetails {
  session: Session;
  project: Project | null;
  git: GitState | null;
  events: SessionEvent[];
}

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

// ---------------------------------------------------------------------------
// Parsing

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parseJson(stdout: string, what: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new ParseError(`Could not parse ${what} output as JSON: ${(err as Error).message}`);
  }
}

function toProject(v: unknown): Project | null {
  if (!isObject(v)) return null;
  const id = str(v.id);
  const repositoryPath = str(v.repositoryPath);
  if (!id || !repositoryPath) return null;
  return {
    id,
    name: str(v.name) ?? path.basename(repositoryPath),
    repositoryPath,
    remoteUrl: str(v.remoteUrl),
  };
}

function toSession(v: unknown, index: number): Session {
  if (!isObject(v)) throw new ParseError(`Session #${index} is not an object`);
  const id = str(v.id);
  const workingDirectory = str(v.workingDirectory);
  if (!id) throw new ParseError(`Session #${index} has no id`);
  if (!workingDirectory) throw new ParseError(`Session ${id} has no workingDirectory`);
  const status = str(v.status) as SessionStatus | null;
  return {
    id,
    agent: str(v.agent) ?? 'unknown',
    nativeSessionId: str(v.nativeSessionId) ?? '',
    title: str(v.title),
    workingDirectory,
    gitBranch: str(v.gitBranch),
    status: status && STATUSES.includes(status) ? status : 'unknown',
    processId: num(v.processId),
    terminalId: str(v.terminalId),
    activity: str(v.activity),
    messageCount: num(v.messageCount) ?? 0,
    startedAt: num(v.startedAt),
    lastActivity: num(v.lastActivity),
    project: toProject(v.project),
  };
}

/** Parse `chronicle list --json`. */
export function parseSessionList(stdout: string): Session[] {
  const data = parseJson(stdout, 'list');
  if (!Array.isArray(data)) throw new ParseError('Expected a JSON array of sessions');
  return data.map(toSession);
}

function toGit(v: unknown): GitState | null {
  if (!isObject(v)) return null;
  const files = Array.isArray(v.files)
    ? v.files.filter(isObject).map((f) => ({ code: str(f.code) ?? '', path: str(f.path) ?? '' }))
    : [];
  return {
    branch: str(v.branch),
    head: str(v.head),
    ahead: num(v.ahead) ?? 0,
    behind: num(v.behind) ?? 0,
    staged: num(v.staged) ?? 0,
    modified: num(v.modified) ?? 0,
    untracked: num(v.untracked) ?? 0,
    conflicted: num(v.conflicted) ?? 0,
    files,
  };
}

/** Parse `chronicle show <id> --json`. */
export function parseSessionDetails(stdout: string): SessionDetails {
  const data = parseJson(stdout, 'show');
  if (!isObject(data)) throw new ParseError('Expected a JSON object');
  const project = toProject(data.project);
  const session = toSession(isObject(data.session) ? { project, ...data.session } : data.session, 0);
  if (!session.project) session.project = project;
  const events = Array.isArray(data.events)
    ? data.events.filter(isObject).map((e) => ({
        type: str(e.type) ?? 'event',
        data: isObject(e.data) ? e.data : null,
        createdAt: num(e.createdAt) ?? 0,
      }))
    : [];
  return { session, project, git: toGit(data.git), events };
}

// ---------------------------------------------------------------------------
// CLI errors

export type CliFailureKind = 'missing' | 'notInitialised' | 'timeout' | 'other';

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

/** Decide what went wrong from a failed execFile call. */
export function classifyFailure(f: { errno?: string; killed?: boolean; stderr?: string }): CliFailureKind {
  if (f.errno === 'ENOENT' || f.errno === 'EACCES') return 'missing';
  if (f.killed || f.errno === 'ETIMEDOUT') return 'timeout';
  if (/not initiali[sz]ed/i.test(f.stderr ?? '')) return 'notInitialised';
  return 'other';
}

/** The CLI's own error line, without colour codes or the "error:" prefix. */
export function cliErrorMessage(stderr: string): string {
  const lines = stripAnsi(stderr)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const errLine = lines.find((l) => l.startsWith('error:')) ?? lines[lines.length - 1] ?? '';
  return errLine.replace(/^error:\s*/, '');
}

// ---------------------------------------------------------------------------
// Formatting

export function shortId(id: string): string {
  return id.slice(0, 8);
}

export function agentLabel(agent: string): string {
  switch (agent) {
    case 'claude-code':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'cursor':
      return 'Cursor';
    default:
      return agent;
  }
}

export function sessionLabel(s: Pick<Session, 'title'>): string {
  return s.title?.trim() || '(untitled)';
}

/** Same scale as the CLI: "just now", "5m ago", "3d ago", "2mo ago". */
export function relativeTime(ts: number | null, now = Date.now()): string {
  if (ts == null) return '—';
  const diff = now - ts;
  const abs = Math.abs(diff);
  const units: Array<[number, string]> = [
    [365 * 86_400_000, 'y'],
    [30 * 86_400_000, 'mo'],
    [7 * 86_400_000, 'w'],
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
  ];
  for (const [ms, label] of units) {
    if (abs >= ms) return `${Math.floor(abs / ms)}${label} ${diff >= 0 ? 'ago' : 'from now'}`;
  }
  return 'just now';
}

export function statusText(s: Pick<Session, 'status' | 'activity'>): string {
  return s.status === 'active' && s.activity ? `active (${s.activity})` : s.status;
}

/** Tree item description: "Claude · main · 2h ago". */
export function sessionDescription(s: Session, now = Date.now()): string {
  return [agentLabel(s.agent), s.gitBranch, relativeTime(s.lastActivity, now)].filter(Boolean).join(' · ');
}

export interface StatusIcon {
  id: string;
  color?: string;
}

export function statusIcon(status: SessionStatus): StatusIcon {
  switch (status) {
    case 'active':
      return { id: 'circle-filled', color: 'charts.green' };
    case 'interrupted':
      return { id: 'warning', color: 'charts.red' };
    case 'recoverable':
      return { id: 'history', color: 'charts.yellow' };
    case 'paused':
      return { id: 'circle-outline' };
    case 'completed':
      return { id: 'check' };
    default:
      return { id: 'question' };
  }
}

/** Escape text so it shows literally inside markdown. */
export function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}

function formatDate(ts: number | null, now: number): string {
  return ts == null ? '—' : `${new Date(ts).toLocaleString()} (${relativeTime(ts, now)})`;
}

function detailRows(s: Session, project: Project | null, now: number): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['ID', `\`${s.id}\``],
    ['Native ID', s.nativeSessionId ? `\`${s.nativeSessionId}\`` : '—'],
    ['Agent', agentLabel(s.agent)],
    ['Status', statusText(s)],
  ];
  if (s.status === 'active' && s.processId != null) {
    rows.push(['Process', `pid ${s.processId}${s.terminalId ? ` on ${s.terminalId}` : ''}`]);
  } else if (s.terminalId) {
    rows.push(['Last TTY', s.terminalId]);
  }
  rows.push(
    ['Project', project ? `${escapeMarkdown(project.name)} (\`${project.repositoryPath}\`)` : '—'],
    ['Directory', `\`${s.workingDirectory}\``],
    ['Branch', s.gitBranch ? `\`${s.gitBranch}\`` : '—'],
    ['Prompts', String(s.messageCount)],
    ['Started', formatDate(s.startedAt, now)],
    ['Last active', formatDate(s.lastActivity, now)],
  );
  return rows;
}

/** Hover tooltip for a session (markdown). */
export function sessionTooltip(s: Session, now = Date.now()): string {
  const lines = [`**${escapeMarkdown(sessionLabel(s))}**`, ''];
  for (const [k, v] of detailRows(s, s.project, now)) lines.push(`${k}: ${v}  `);
  return lines.join('\n');
}

function eventDetail(e: SessionEvent): string {
  if (!e.data) return '';
  if (e.type === 'status_changed' && 'from' in e.data && 'to' in e.data) return `${String(e.data.from)} → ${String(e.data.to)}`;
  return JSON.stringify(e.data);
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Full markdown document for "Show Session Details". */
export function renderDetailsMarkdown(d: SessionDetails, now = Date.now()): string {
  const s = d.session;
  const out: string[] = [`# ${escapeMarkdown(sessionLabel(s))}`, '', '| | |', '|---|---|'];
  for (const [k, v] of detailRows(s, d.project, now)) out.push(`| ${k} | ${cell(v)} |`);

  out.push('', '## Repository (current state)', '');
  if (d.git) {
    const g = d.git;
    out.push(`- Branch: ${g.branch ? `\`${g.branch}\`` : '(detached)'}${g.head ? ` @ \`${g.head.slice(0, 10)}\`` : ''}`);
    if (g.ahead || g.behind) out.push(`- Upstream: ${g.ahead} ahead, ${g.behind} behind`);
    out.push(
      `- Changes: ${g.staged} staged, ${g.modified} modified, ${g.untracked} untracked` +
        (g.conflicted ? `, ${g.conflicted} conflicted` : ''),
    );
    if (g.files.length) {
      out.push('', '```');
      for (const f of g.files.slice(0, 50)) out.push(`${f.code.padEnd(3)} ${f.path}`);
      if (g.files.length > 50) out.push(`... ${g.files.length - 50} more`);
      out.push('```');
    }
  } else {
    out.push('Not a git repository, or the directory is missing.');
  }

  out.push('', '## History', '');
  if (d.events.length) {
    out.push('| Time | Event | Detail |', '|---|---|---|');
    for (const e of d.events) {
      const detail = eventDetail(e);
      out.push(`| ${new Date(e.createdAt).toLocaleString()} | ${cell(e.type)} | ${detail ? `\`${cell(detail)}\`` : ''} |`);
    }
  } else {
    out.push('No events recorded.');
  }

  out.push('', '## Resume', '', '```sh', `chronicle resume ${shortId(s.id)}`, `chronicle resume ${shortId(s.id)} --fork`, '```', '');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Tree building

export interface ProjectGroup {
  /** Project id, or '' for sessions without a project. */
  key: string;
  name: string;
  repositoryPath: string | null;
  sessions: Session[];
  activeCount: number;
  interruptedCount: number;
}

/** True when `child` is `parent` or inside it. */
export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Does the session belong to one of the open workspace folders? It does when
 * its directory or repository is inside a folder, or the folder is inside its
 * repository (a subfolder of the repo is open).
 */
export function matchesWorkspace(s: Session, folders: readonly string[]): boolean {
  return folders.some(
    (f) =>
      isWithin(s.workingDirectory, f) ||
      (s.project != null && (isWithin(s.project.repositoryPath, f) || isWithin(f, s.project.repositoryPath))),
  );
}

const byActivityDesc = (a: Session, b: Session) =>
  (b.lastActivity ?? -Infinity) - (a.lastActivity ?? -Infinity) ||
  (b.startedAt ?? -Infinity) - (a.startedAt ?? -Infinity) ||
  a.id.localeCompare(b.id);

export interface BuildOptions {
  currentWorkspaceOnly?: boolean;
  workspaceFolders?: readonly string[];
}

/** Group sessions by project, most recently active project and session first. */
export function buildTree(sessions: readonly Session[], opts: BuildOptions = {}): ProjectGroup[] {
  const visible = opts.currentWorkspaceOnly
    ? sessions.filter((s) => matchesWorkspace(s, opts.workspaceFolders ?? []))
    : sessions;

  const groups = new Map<string, ProjectGroup>();
  for (const s of visible) {
    const key = s.project?.id ?? '';
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        name: s.project?.name ?? '(no project)',
        repositoryPath: s.project?.repositoryPath ?? null,
        sessions: [],
        activeCount: 0,
        interruptedCount: 0,
      };
      groups.set(key, g);
    }
    g.sessions.push(s);
    if (s.status === 'active') g.activeCount++;
    if (s.status === 'interrupted') g.interruptedCount++;
  }

  const list = [...groups.values()];
  for (const g of list) g.sessions.sort(byActivityDesc);
  list.sort((a, b) => byActivityDesc(a.sessions[0], b.sessions[0]) || a.name.localeCompare(b.name));
  return list;
}

/** Tree item description for a project: "4 sessions · 1 active". */
export function projectDescription(g: ProjectGroup): string {
  const parts = [`${g.sessions.length} session${g.sessions.length === 1 ? '' : 's'}`];
  if (g.activeCount) parts.push(`${g.activeCount} active`);
  if (g.interruptedCount) parts.push(`${g.interruptedCount} interrupted`);
  return parts.join(' · ');
}

export function statusBarText(sessions: readonly Session[]): string {
  const active = sessions.filter((s) => s.status === 'active').length;
  const interrupted = sessions.filter((s) => s.status === 'interrupted').length;
  return `$(history) Chronicle: ${active} active` + (interrupted ? ` · ${interrupted} interrupted` : '');
}

// ---------------------------------------------------------------------------
// Terminal commands

/** POSIX shell quoting, same rule as the CLI. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function resumeCommandLine(binary: string, sessionId: string, fork = false): string {
  return [binary, 'resume', sessionId, ...(fork ? ['--fork'] : [])].map(shellQuote).join(' ');
}

export function terminalName(s: Pick<Session, 'title'>, fork = false): string {
  const title = sessionLabel(s);
  const short = title.length > 40 ? `${title.slice(0, 39)}…` : title;
  return `Chronicle: ${fork ? 'fork of ' : ''}${short}`;
}
