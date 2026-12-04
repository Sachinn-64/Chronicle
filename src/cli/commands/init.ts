import type { Command } from 'commander';
import { databasePath, tildify } from '../../core/paths.js';
import { Chronicle } from '../../core/chronicle.js';
import { c } from '../format.js';

export function registerInit(program: Command): void {
  program
    .command('init')
    .description('Initialise Chronicle and import existing agent sessions')
    .action(async () => {
      const existed = Chronicle.isInitialized();
      const chronicle = Chronicle.open({ create: true });
      try {
        console.log(
          existed
            ? `Chronicle already initialised at ${c.bold(tildify(chronicle.home))}`
            : `Initialised Chronicle at ${c.bold(tildify(chronicle.home))}`,
        );
        console.log(c.dim(`  database: ${tildify(databasePath(chronicle.home))}`));
        console.log();
        for (const adapter of chronicle.adapters.all()) {
          const det = await adapter.detect();
          const state = det.installed ? c.green(`found ${det.version ?? ''}`.trim()) : c.yellow('not installed');
          console.log(`${c.bold(adapter.displayName)}: ${state}`);
          for (const n of det.notes) console.log(c.dim(`  ${n}`));
        }
        console.log();
        const reports = await chronicle.manager.syncAll();
        for (const r of reports) {
          console.log(
            `Scanned ${r.agent}: ${c.bold(String(r.discovered))} new, ${r.updated} updated, ${r.unchanged} unchanged${r.archived ? `, ${r.archived} archived` : ''}`,
          );
          for (const e of r.errors) console.log(c.yellow(`  warning: ${e}`));
        }
        const counts = chronicle.sessions.countByStatus();
        console.log(
          `\n${chronicle.projects.list().length} projects, ${Object.values(counts).reduce((a, b) => a + b, 0)} sessions ` +
            `(${counts.active} active, ${counts.interrupted} interrupted)`,
        );
        console.log(`\n${c.bold('Next')}`);
        console.log(`  chronicle                  ${c.dim('open the dashboard')}`);
        console.log(`  chronicle mcp install      ${c.dim('let Claude Code and Codex share project memory')}`);
        console.log(`  chronicle monitor install  ${c.dim('crash alerts and conflict warnings in the background')}`);
      } finally {
        chronicle.close();
      }
    });
}
