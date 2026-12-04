import type { Command } from 'commander';
import { tildify } from '../../core/paths.js';
import { SESSION_STATUSES, type AgentId, type Project, type Session, type SessionStatus } from '../../core/types.js';
import type { Chronicle } from '../../core/chronicle.js';
import { CliError, withChronicle } from '../context.js';
import { matchProjects } from '../options.js';
import { agentLabel, c, relativeTime, shortId, statusBadge, table, truncate } from '../format.js';

interface ListOptions {
  project?: string;
  agent?: string;
  status?: string[];
  flat?: boolean;
  limit?: string;
  json?: boolean;
}

export function registerList(program: Command): void {
  program
    .command('list')
    .alias('ls')
    .description('List tracked sessions, grouped by project')
    .option('-p, --project <name>', 'only sessions in this project (name or path substring)')
    .option('-a, --agent <agent>', 'only sessions of this agent (claude-code, codex, cursor)')
    .option('-s, --status <status...>', `only these statuses (${SESSION_STATUSES.join(', ')})`)
    .option('--flat', 'one table instead of grouping by project')
    .option('-n, --limit <n>', 'maximum sessions to show')
    .option('--json', 'machine-readable output')
    .action(async (opts: ListOptions) => {
      await withChronicle((chronicle) => runList(chronicle, opts));
    });

  program
    .command('status')
    .description('Show running and interrupted sessions')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      await withChronicle((chronicle) => {
        if (!opts.json) {
          const n = chronicle.sessions.countByStatus();
          const crashed = n.interrupted + n.recoverable;
          console.log(
            `${c.green('●')} ${n.active} running   ${crashed ? c.red('!') : c.dim('!')} ${crashed} crashed   ${c.dim(`○ ${n.paused} paused · ${Object.values(n).reduce((a, b) => a + b, 0)} total`)}\n`,
          );
        }
        runList(chronicle, { status: ['active', 'interrupted', 'recoverable'], json: opts.json });
        if (!opts.json && chronicle.sessions.countByStatus().interrupted + chronicle.sessions.countByStatus().recoverable > 0) {
          console.log(c.yellow(`\nRun 'chronicle recover' to see what the crashed sessions left behind and bring them back.`));
        }
      });
    });
}

function runList(chronicle: Chronicle, opts: ListOptions): void {
  const statuses = opts.status?.map((s) => s.toLowerCase()) as SessionStatus[] | undefined;
  for (const s of statuses ?? []) {
    if (!SESSION_STATUSES.includes(s)) throw new CliError(`Unknown status '${s}'. Valid: ${SESSION_STATUSES.join(', ')}`);
  }

  const projects = new Map(chronicle.projects.list().map((p) => [p.id, p]));
  const projectFilter = opts.project ? matchProjects(chronicle, opts.project) : undefined;

  let sessions = chronicle.sessions.list({ agent: opts.agent as AgentId | undefined, statuses });
  if (projectFilter) sessions = sessions.filter((s) => s.projectId && projectFilter.has(s.projectId));
  if (opts.limit) sessions = sessions.slice(0, Math.max(1, Number(opts.limit) || 0));

  if (opts.json) {
    console.log(JSON.stringify(sessions.map((s) => ({ ...s, project: projects.get(s.projectId ?? '') ?? null })), null, 2));
    return;
  }
  if (!sessions.length) {
    console.log(c.dim(statuses ? `No sessions with status ${statuses.join('/')}.` : 'No sessions found.'));
    return;
  }

  if (opts.flat) {
    console.log(table(HEADERS_FLAT, sessions.map((s) => row(s, projects.get(s.projectId ?? '')))));
    return;
  }

  // Group by project, most recently active project first.
  const groups = new Map<string, Session[]>();
  for (const s of sessions) {
    const key = s.projectId ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  let first = true;
  for (const [pid, group] of groups) {
    const p = projects.get(pid);
    if (!first) console.log();
    first = false;
    console.log(`${c.bold(p?.name ?? '(no project)')}${c.dim(p ? '  ' + tildify(p.repositoryPath) : '')}`);
    console.log(table(HEADERS_GROUPED, group.map((s) => row(s, p).slice(0, HEADERS_GROUPED.length)), { indent: 2 }));
  }
}

const HEADERS_GROUPED = ['ID', 'AGENT', 'TITLE', 'BRANCH', 'STATUS', 'LAST ACTIVE', 'TTY'];
const HEADERS_FLAT = [...HEADERS_GROUPED, 'PROJECT'];

function row(s: Session, p: Project | undefined): string[] {
  return [
    c.bold(shortId(s.id)),
    agentLabel(s.agent),
    s.title ? truncate(s.title, 48) : c.dim('(untitled)'),
    s.gitBranch ? truncate(s.gitBranch, 28) : c.dim('—'),
    statusBadge(s.status, s.activity),
    relativeTime(s.lastActivity),
    s.status === 'active' && s.terminalId ? s.terminalId : c.dim('—'),
    p?.name ?? c.dim('—'),
  ];
}
