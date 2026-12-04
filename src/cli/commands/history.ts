import type { Command } from 'commander';
import { buildHistory, type HistoryEntry } from '../../core/insights.js';
import type { AgentId, SessionStatus } from '../../core/types.js';
import { withChronicle } from '../context.js';
import { agentLabel, c, shortId, statusBadge, table, truncate } from '../format.js';
import { matchProjects, parseDuration, parsePositiveInt } from '../options.js';

interface HistoryOptions {
  project?: string;
  agent?: string;
  since?: string;
  limit?: string;
  json?: boolean;
}

export function registerHistory(program: Command): void {
  program
    .command('history')
    .description('Show a timeline of session starts, crashes, exits and resumes')
    .option('-p, --project <name>', 'only sessions in this project (name or path substring)')
    .option('-a, --agent <agent>', 'only sessions of this agent (claude-code, codex, cursor)')
    .option('--since <duration>', 'only the last 30m, 12h, 7d, 2w, ...')
    .option('-n, --limit <n>', 'maximum entries to show', '30')
    .option('--json', 'machine-readable output')
    .action(async (opts: HistoryOptions) => {
      await withChronicle((chronicle) => {
        const limit = parsePositiveInt(opts.limit ?? '30', '--limit');
        const since = opts.since ? Date.now() - parseDuration(opts.since) : undefined;
        const projectIds = opts.project ? [...matchProjects(chronicle, opts.project)] : undefined;
        const agent = opts.agent as AgentId | undefined;

        let sessions = chronicle.sessions.list({ agent });
        if (projectIds) sessions = sessions.filter((s) => s.projectId && projectIds.includes(s.projectId));
        // No SQL limit: buildHistory drops some events as noise and merges in
        // session starts, so the cut has to happen after merging.
        const events = chronicle.events.recent({ projectIds, agent, since, excludeTypes: ['discovered'] });
        const all = buildHistory(sessions, events, { since });
        const entries = all.slice(0, limit);

        const projects = new Map(chronicle.projects.list().map((p) => [p.id, p]));
        if (opts.json) {
          const rows = entries.map((e) => ({
            at: e.at,
            type: e.type,
            data: e.data,
            sessionId: e.session.id,
            title: e.session.title,
            project: projects.get(e.session.projectId ?? '')?.name ?? null,
            status: e.session.status,
          }));
          console.log(JSON.stringify(rows, null, 2));
          return;
        }
        if (!entries.length) {
          console.log(c.dim(opts.since ? `Nothing happened in the last ${opts.since}.` : 'No history yet.'));
          return;
        }

        console.log(
          table(
            ['WHEN', 'SESSION', 'AGENT', 'PROJECT', 'WHAT', 'TITLE'],
            entries.map((e) => [
              c.dim(when(e.at)),
              c.bold(shortId(e.session.id)),
              agentLabel(e.session.agent),
              projects.get(e.session.projectId ?? '')?.name ?? c.dim('—'),
              describe(e),
              e.session.title ? truncate(e.session.title, 48) : c.dim('(untitled)'),
            ]),
          ),
        );
        if (all.length > entries.length) {
          console.log(c.dim(`\nShowing the latest ${entries.length}. Use -n or --since to see more.`));
        }
      });
    });
}

function when(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Turn an entry into a short phrase, e.g. "crashed" or "resumed (fork)". */
function describe(e: HistoryEntry): string {
  if (e.type === 'started') return 'started';
  if (e.type === 'resumed') return e.data?.fork ? 'resumed (fork)' : e.data?.newWindow ? 'resumed (new window)' : 'resumed';
  if (e.type === 'handoff') return c.cyan(`handed off → ${e.data?.to === 'codex' ? 'Codex' : 'Claude'}`);
  if (e.type === 'checkpoint') return 'checkpoint' + (e.data?.note ? c.dim(` (${String(e.data.note)})`) : '');
  if (e.type === 'restored') return c.yellow('transcript restored');
  if (e.type === 'status_changed') {
    const from = e.data?.from as SessionStatus | undefined;
    const to = e.data?.to as SessionStatus | undefined;
    if (to === 'interrupted') return statusBadge('interrupted') + c.dim(' (crashed)');
    if (to === 'active') return statusBadge('active') + c.dim(' (running again)');
    if (to === 'completed') return statusBadge('completed') + c.dim(' (marked done)');
    if (to === 'recoverable') return statusBadge('recoverable');
    if (from === 'active' && to === 'paused') return statusBadge('paused') + c.dim(' (exited)');
    if (to === 'unknown') return statusBadge('unknown') + c.dim(' (transcript deleted)');
    if (to) return statusBadge(to);
  }
  return e.type;
}
