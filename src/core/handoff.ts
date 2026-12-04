import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Memory } from '../storage/records.js';
import type { SessionContext } from './context-engine.js';
import { gitStatus } from './git.js';
import type { AgentId, Project, Session } from './types.js';

/**
 * Agent-independent context package (format chronicle.context/v1).
 *
 * Built only from evidence: the source transcript (via the context engine),
 * the repository as it is now, and project memory the user or agents saved.
 * It never pretends to be another agent's native session format.
 */
export interface ContextPackage {
  format: 'chronicle.context/v1';
  id: string;
  createdAt: number;
  source: {
    agent: AgentId;
    sessionId: string;
    nativeSessionId: string;
    title: string | null;
    status: string;
    lastActivity: number | null;
    workingDirectory: string;
    branch: string | null;
    project: { name: string; path: string; remote: string | null } | null;
  };
  target: { agent: AgentId };
  note: string | null;
  context: SessionContext | null;
  git: { branch: string | null; head: string | null; ahead: number; behind: number; dirtyFiles: Array<{ code: string; path: string }> } | null;
  memories: Array<{ kind: string; text: string }>;
}

export const AGENT_NAMES: Record<AgentId, string> = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor' };

export function buildPackage(input: {
  session: Session;
  project: Project | null;
  target: AgentId;
  context: SessionContext | null;
  memories: Memory[];
  note?: string | null;
  now?: number;
}): ContextPackage {
  const s = input.session;
  const git = gitStatus(s.workingDirectory);
  return {
    format: 'chronicle.context/v1',
    id: randomUUID(),
    createdAt: input.now ?? Date.now(),
    source: {
      agent: s.agent,
      sessionId: s.id,
      nativeSessionId: s.nativeSessionId,
      title: s.title,
      status: s.status,
      lastActivity: s.lastActivity,
      workingDirectory: s.workingDirectory,
      branch: s.gitBranch,
      project: input.project ? { name: input.project.name, path: input.project.repositoryPath, remote: input.project.remoteUrl } : null,
    },
    target: { agent: input.target },
    note: input.note?.trim() || null,
    context: input.context,
    git: git ? { branch: git.branch, head: git.head, ahead: git.ahead, behind: git.behind, dirtyFiles: git.files.slice(0, 100) } : null,
    memories: input.memories.slice(0, 30).map((m) => ({ kind: m.kind, text: m.text })),
  };
}

const MAX_MARKDOWN = 14_000;

/** The package as a first prompt for the receiving agent. */
export function renderMarkdown(p: ContextPackage, mode: 'handoff' | 'reference' = 'handoff'): string {
  const from = AGENT_NAMES[p.source.agent];
  const ctx = p.context;
  const out: string[] = [];
  if (mode === 'handoff') {
    out.push(`# Handoff from ${from}`);
    out.push('');
    out.push(
      `You're picking up work from an earlier ${from} session. Chronicle built this summary from that session's transcript and the repository. ` +
        `It's factual but incomplete, so check the code before acting.`,
    );
  } else {
    out.push(`# ${from} session: ${p.source.title ?? '(untitled)'}`);
    out.push('');
    out.push(`Built by Chronicle from the session's transcript and the repository as it is now.`);
  }
  out.push('');
  const meta = [
    p.source.project ? `**Project:** ${p.source.project.name} (\`${p.source.project.path}\`)` : null,
    `**Directory:** \`${p.source.workingDirectory}\``,
    p.git?.branch ?? p.source.branch ? `**Branch:** ${p.git?.branch ?? p.source.branch}` : null,
    `**${mode === 'handoff' ? 'Previous session' : 'Status'}:** ${mode === 'handoff' ? `${p.source.title ?? '(untitled)'} (${from}, ${p.source.status})` : p.source.status}`,
  ].filter(Boolean);
  out.push(meta.join('  \n'));

  if (p.note) section(out, 'Note from the user', p.note);
  if (ctx?.objective) section(out, 'Task', ctx.objective);
  const latest = ctx?.recentPrompts.slice(-5) ?? [];
  if (latest.length > 1 || (latest.length === 1 && latest[0]!.text !== ctx?.objective)) {
    section(out, 'Latest requests', latest.map((r, i) => `${i + 1}. ${oneLine(r.text, 500)}`).join('\n'));
  }
  if (ctx?.lastReply) section(out, 'Where the previous agent stopped', ctx.lastReply.text.split('\n').map((l) => `> ${l}`).join('\n'));
  if (ctx?.todos.length) {
    const open = ctx.todos.filter((t) => t.status !== 'completed');
    const done = ctx.todos.filter((t) => t.status === 'completed');
    section(
      out,
      'To-dos',
      [...open.map((t) => `- [ ] ${t.content}${t.status === 'in_progress' ? ' (in progress)' : ''}`), ...done.map((t) => `- [x] ${t.content}`)].join('\n'),
    );
  }
  if (ctx?.filesChanged.length) {
    section(out, 'Files changed in that session', ctx.filesChanged.slice(0, 40).map((f) => `- \`${f}\``).join('\n'));
  }
  if (p.git?.dirtyFiles.length) {
    section(out, 'Uncommitted changes now', p.git.dirtyFiles.slice(0, 40).map((f) => `- \`${f.code}\` ${f.path}`).join('\n'));
  }
  if (ctx?.commands.length) {
    section(out, 'Recent commands', '```\n' + ctx.commands.slice(-8).map((c) => oneLine(c, 200)).join('\n') + '\n```');
  }
  if (p.memories.length) {
    section(out, 'Project memory', p.memories.map((m) => `- **${m.kind}:** ${m.text}`).join('\n'));
  }
  if (mode === 'handoff') {
    out.push('');
    out.push('---');
    out.push(
      'Start by reviewing the uncommitted changes and open to-dos, then continue the task. ' +
        `If something here doesn't match the code, trust the code. (Chronicle handoff ${p.id.slice(0, 8)})`,
    );
  }
  let md = out.join('\n');
  if (md.length > MAX_MARKDOWN) md = md.slice(0, MAX_MARKDOWN - 40) + '\n\n…(trimmed)';
  return md;
}

function section(out: string[], title: string, body: string): void {
  out.push('', `## ${title}`, '', body);
}

function oneLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : t.slice(0, n - 1) + '…';
}

/** Write <home>/handoffs/<id>.json and .md. Returns the markdown path. */
export function savePackage(home: string, p: ContextPackage, markdown: string): string {
  const dir = path.join(home, 'handoffs');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${p.id}.json`), JSON.stringify(p, null, 2), { mode: 0o600 });
  const md = path.join(dir, `${p.id}.md`);
  fs.writeFileSync(md, markdown, { mode: 0o600 });
  return md;
}

/** "claude" / "claude-code" / "codex" -> AgentId. */
export function parseAgent(name: string): AgentId | null {
  const n = name.toLowerCase().trim();
  if (n === 'claude' || n === 'claude-code' || n === 'cc') return 'claude-code';
  if (n === 'codex' || n === 'openai-codex') return 'codex';
  if (n === 'cursor') return 'cursor';
  return null;
}
