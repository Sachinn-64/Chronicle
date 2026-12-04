import type { Chronicle } from '../core/chronicle.js';
import { AGENT_NAMES, buildPackage, parseAgent, renderMarkdown } from '../core/handoff.js';
import type { Project, Session, SessionStatus } from '../core/types.js';
import { SESSION_STATUSES } from '../core/types.js';
import { MEMORY_KINDS, type MemoryKind } from '../storage/records.js';
import type { ToolDef, ToolResult } from './protocol.js';

export const INSTRUCTIONS =
  'Chronicle tracks every Claude Code and Codex session on this machine and keeps project memory shared between agents. ' +
  'At the start of work in a project, call chronicle_project_memory to see decisions, conventions and known issues recorded earlier ' +
  '(by the user or by other agents). When you make or learn a decision that a future session should know, save it with chronicle_remember. ' +
  'To find earlier work, use chronicle_search or chronicle_list_sessions, then chronicle_session_context for the details.';

export const TOOLS: ToolDef[] = [
  {
    name: 'chronicle_project_memory',
    title: 'Project memory',
    description:
      'Decisions, conventions, known issues, notes and to-dos saved for a project by the user or by any agent (Claude Code, Codex). Defaults to the project of the current directory.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name or path. Default: the current directory’s project.' },
        kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'Only this kind.' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'chronicle_remember',
    title: 'Remember',
    description:
      'Save something future sessions of any agent should know about this project: a decision and its reason, a convention, a known issue, a note or a to-do. Keep it to one or two sentences.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to remember, e.g. "Use WAL mode: the CLI and the VS Code extension read while the monitor writes."' },
        kind: { type: 'string', enum: [...MEMORY_KINDS], default: 'note' },
        project: { type: 'string', description: 'Project name or path. Default: the current directory’s project.' },
        global: { type: 'boolean', description: 'Applies to every project.', default: false },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'chronicle_forget',
    title: 'Forget',
    description: 'Delete a project memory by id (as shown by chronicle_project_memory). Only do this when the user asks or the memory is clearly wrong.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'chronicle_list_sessions',
    title: 'List sessions',
    description: 'Claude Code and Codex sessions on this machine, most recent first, with status (active, paused, interrupted, …), project and branch.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Only this project (name or path substring).' },
        agent: { type: 'string', enum: ['claude-code', 'codex'] },
        status: { type: 'array', items: { type: 'string', enum: [...SESSION_STATUSES] } },
        limit: { type: 'number', default: 20 },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'chronicle_search',
    title: 'Search sessions',
    description: 'Full-text search across every Claude Code and Codex conversation and the project memory. All words must match.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        project: { type: 'string', description: 'Only this project (name or path substring).' },
        limit: { type: 'number', default: 8, description: 'Maximum sessions.' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'chronicle_session_context',
    title: 'Session context',
    description:
      'What a session set out to do, its latest requests, where it stopped, its to-dos, files it changed, uncommitted changes now and project memory. Use it to continue work from another session or agent.',
    inputSchema: {
      type: 'object',
      properties: { session: { type: 'string', description: 'Session id (prefix), native id, or part of the title.' } },
      required: ['session'],
    },
    annotations: { readOnlyHint: true },
  },
];

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });

export class ChronicleTools {
  private lastSync = 0;

  constructor(private readonly chronicle: Chronicle, private readonly cwd: string = process.cwd()) {}

  /** Refresh the registry at most every 10 seconds. */
  private async fresh(): Promise<void> {
    if (Date.now() - this.lastSync < 10_000) return;
    await this.chronicle.manager.syncAll();
    this.lastSync = Date.now();
  }

  private project(ref: unknown): Project {
    if (typeof ref === 'string' && ref.trim()) {
      const needle = ref.toLowerCase();
      const hit = this.chronicle.projects
        .list()
        .filter((p) => p.name.toLowerCase() === needle || p.repositoryPath.toLowerCase().includes(needle));
      if (!hit.length) throw new Error(`No project matches '${ref}'.`);
      return hit.find((p) => p.name.toLowerCase() === needle) ?? hit[0]!;
    }
    return this.chronicle.projectFor(this.cwd);
  }

  async call(name: string, args: Record<string, unknown>, client: { name: string | null }): Promise<ToolResult> {
    const c = this.chronicle;
    switch (name) {
      case 'chronicle_project_memory': {
        const p = this.project(args.project);
        const kinds = typeof args.kind === 'string' ? [args.kind as MemoryKind] : undefined;
        const list = c.memories.list({ projectId: p.id, kinds });
        if (!list.length) return text(`No memory saved for ${p.name} yet. Save decisions with chronicle_remember.`);
        return text(
          `Project memory for ${p.name} (${p.repositoryPath}):\n\n` +
            list.map((m) => `- [${m.kind}] ${m.text} (id ${m.id.slice(0, 8)}${m.projectId ? '' : ', all projects'}${m.sourceAgent ? ', by ' + m.sourceAgent : ''})`).join('\n'),
        );
      }
      case 'chronicle_remember': {
        const t = String(args.text ?? '').trim();
        if (!t) throw new Error('text is required');
        const kind = (typeof args.kind === 'string' && (MEMORY_KINDS as readonly string[]).includes(args.kind) ? args.kind : 'note') as MemoryKind;
        const p = args.global === true ? null : this.project(args.project);
        const m = c.memories.add({
          projectId: p?.id ?? null,
          kind,
          text: t,
          sourceAgent: client.name ?? 'agent',
          originMachine: c.config.get('machine.id'),
        });
        return text(`Saved ${kind} ${m.id.slice(0, 8)} for ${p ? p.name : 'all projects'}.`);
      }
      case 'chronicle_forget': {
        const hits = c.memories.findByPrefix(String(args.id ?? '').toLowerCase());
        if (hits.length !== 1) throw new Error(hits.length ? 'That id matches several memories.' : 'No memory with that id.');
        c.memories.remove(hits[0]!.id);
        return text(`Forgot: ${hits[0]!.text}`);
      }
      case 'chronicle_list_sessions': {
        await this.fresh();
        const statuses = Array.isArray(args.status) ? (args.status as SessionStatus[]) : undefined;
        let sessions = c.sessions.list({ agent: parseAgent(String(args.agent ?? '')) ?? undefined, statuses });
        if (typeof args.project === 'string' && args.project) {
          const p = this.project(args.project);
          sessions = sessions.filter((s) => s.projectId === p.id);
        }
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
        return text(sessions.slice(0, limit).map((s) => this.line(s)).join('\n') || 'No sessions.');
      }
      case 'chronicle_search': {
        await this.fresh();
        const q = String(args.query ?? '');
        let sessions = c.sessions.list();
        if (typeof args.project === 'string' && args.project) {
          const p = this.project(args.project);
          sessions = sessions.filter((s) => s.projectId === p.id);
        }
        await c.context.refreshAll(sessions);
        const hits = c.contexts.search(q, { sessionIds: sessions.map((s) => s.id), limit: 300 });
        const byId = new Map(sessions.map((s) => [s.id, s]));
        const groups = new Map<string, string[]>();
        for (const h of hits) {
          const g = groups.get(h.sessionId) ?? [];
          if (g.length < 3) g.push(`  ${h.role === 'user' ? 'user' : 'agent'}: ${h.snippet.replace(/[\u0001\u0002]/g, '').replace(/\s+/g, ' ')}`);
          groups.set(h.sessionId, g);
        }
        const limit = Math.max(1, Math.min(30, Number(args.limit) || 8));
        const out = [...groups.entries()].slice(0, limit).map(([id, lines]) => `${this.line(byId.get(id)!)}\n${lines.join('\n')}`);
        const mem = c.memories.list({ query: q, limit: 10 });
        if (mem.length) out.unshift('Project memory:\n' + mem.map((m) => `  [${m.kind}] ${m.text}`).join('\n'));
        return text(out.join('\n\n') || `Nothing found for "${q}".`);
      }
      case 'chronicle_session_context': {
        await this.fresh();
        const s = c.manager.resolve(String(args.session ?? ''));
        const project = s.projectId ? c.projects.get(s.projectId) : null;
        const context = await c.context.get(s).catch(() => null);
        const memories = s.projectId ? c.memories.list({ projectId: s.projectId, limit: 30 }) : [];
        const pkg = buildPackage({ session: s, project, target: s.agent, context, memories });
        return text(renderMarkdown(pkg, 'reference'));
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  private line(s: Session): string {
    const p = s.projectId ? this.chronicle.projects.get(s.projectId)?.name : null;
    const when = s.lastActivity ? new Date(s.lastActivity).toISOString().slice(0, 16).replace('T', ' ') : '?';
    return `- ${s.id.slice(0, 8)} [${AGENT_NAMES[s.agent]}, ${s.status}] ${s.title ?? '(untitled)'} — ${p ?? '?'}${s.gitBranch ? ' @ ' + s.gitBranch : ''}, last active ${when}`;
  }
}
