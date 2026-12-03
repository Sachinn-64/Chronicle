import type { Command } from 'commander';
import { tildify } from '../../core/paths.js';
import { withChronicle } from '../context.js';
import { c, relativeTime, table } from '../format.js';

export function registerProjects(program: Command): void {
  program
    .command('projects')
    .description('List tracked projects')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      await withChronicle((chronicle) => {
        const projects = chronicle.projects.listWithCounts();
        if (opts.json) {
          console.log(JSON.stringify(projects, null, 2));
          return;
        }
        if (!projects.length) {
          console.log(c.dim('No projects yet.'));
          return;
        }
        console.log(
          table(
            ['PROJECT', 'SESSIONS', 'ACTIVE', 'LAST ACTIVE', 'PATH'],
            projects.map((p) => [
              c.bold(p.name),
              String(p.sessionCount),
              p.activeCount ? c.green(String(p.activeCount)) : c.dim('0'),
              relativeTime(p.lastActivity),
              c.dim(tildify(p.repositoryPath)),
            ]),
          ),
        );
      });
    });
}
