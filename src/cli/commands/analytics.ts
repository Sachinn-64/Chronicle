import type { Command } from 'commander';
import { computeAnalytics, windowStart } from '../../core/insights.js';
import { SESSION_STATUSES } from '../../core/types.js';
import { withChronicle } from '../context.js';
import { agentLabel, c, relativeTime, statusBadge, table } from '../format.js';
import { matchProjects, parsePositiveInt } from '../options.js';

const BAR_WIDTH = 30;
const TOP_PROJECTS = 10;

export function registerAnalytics(program: Command): void {
  program
    .command('analytics')
    .alias('stats')
    .description('Summarise your sessions: projects, prompts, daily activity, crashes and resumes')
    .option('-d, --days <n>', 'how many days back to look', '30')
    .option('-p, --project <name>', 'only sessions in this project (name or path substring)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { days?: string; project?: string; json?: boolean }) => {
      await withChronicle((chronicle) => {
        const days = parsePositiveInt(opts.days ?? '30', '--days');
        const projectIds = opts.project ? [...matchProjects(chronicle, opts.project)] : undefined;

        let sessions = chronicle.sessions.list();
        if (projectIds) sessions = sessions.filter((s) => s.projectId && projectIds.includes(s.projectId));
        const projects = new Map(chronicle.projects.list().map((p) => [p.id, p]));

        const recovery = chronicle.events.recoveryCounts({ projectIds, since: windowStart(days) });
        const a = computeAnalytics(sessions, projects, recovery, { days });

        if (opts.json) {
          console.log(JSON.stringify(a, null, 2));
          return;
        }

        const period = days === 1 ? 'today' : `in the last ${days} days`;
        if (!a.totals.sessions) {
          console.log(c.dim(`No session activity ${period}.`));
          return;
        }

        console.log(c.bold(`Activity ${period}`));
        console.log(
          `  ${c.bold(String(a.totals.sessions))} sessions in ${c.bold(String(a.totals.projects))} projects, ` +
            `${c.bold(String(a.totals.prompts))} prompts`,
        );
        const statuses = SESSION_STATUSES.filter((s) => a.byStatus[s] > 0).map((s) => `${statusBadge(s)} ${a.byStatus[s]}`);
        console.log(`  ${statuses.join('   ')}`);

        console.log(`\n${c.bold('Projects')}`);
        console.log(
          table(
            ['PROJECT', 'SESSIONS', 'PROMPTS', 'LAST ACTIVE'],
            a.byProject.slice(0, TOP_PROJECTS).map((p) => [
              c.bold(p.name),
              String(p.sessions),
              String(p.prompts),
              relativeTime(p.lastActivity),
            ]),
            { indent: 2 },
          ),
        );
        if (a.byProject.length > TOP_PROJECTS) console.log(c.dim(`  … ${a.byProject.length - TOP_PROJECTS} more`));

        if (a.byAgent.length > 1) {
          console.log(`\n${c.bold('Agents')}`);
          for (const g of a.byAgent) console.log(`  ${agentLabel(g.agent)} ${g.sessions}`);
        }

        console.log(`\n${c.bold('Sessions started per day')}`);
        const max = Math.max(1, ...a.daily.map((d) => d.sessions));
        for (const d of a.daily) {
          const label = new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
          const bar = d.sessions ? '█'.repeat(Math.max(1, Math.round((d.sessions / max) * BAR_WIDTH))) : '';
          console.log(`  ${c.dim(label.padEnd(12))} ${c.green(bar)}${d.sessions ? ' ' + d.sessions : c.dim('·')}`);
        }

        console.log(`\n${c.bold('Recovery')} ${c.dim('(only what Chronicle has seen since it was set up)')}`);
        console.log(`  crashes detected       ${a.recovery.crashesDetected}`);
        console.log(
          `  resumed with chronicle ${a.recovery.resumes}${a.recovery.forks ? c.dim(` (${a.recovery.forks} as forks)`) : ''}`,
        );
      });
    });
}
