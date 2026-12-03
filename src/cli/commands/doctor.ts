import fs from 'node:fs';
import type { Command } from 'commander';
import { databasePath, tildify, chronicleHome } from '../../core/paths.js';
import { processInspectionSupported } from '../../core/process.js';
import { Chronicle } from '../../core/chronicle.js';
import { LATEST_SCHEMA_VERSION } from '../../storage/migrations.js';
import { schemaVersion } from '../../storage/db.js';
import { c } from '../format.js';

type Level = 'ok' | 'warn' | 'fail';

export function registerDoctor(program: Command): void {
  program
    .command('doctor')
    .description('Diagnose installation and agent integrations')
    .action(async () => {
      let failures = 0;
      const report = (level: Level, msg: string, hint?: string) => {
        const icon = level === 'ok' ? c.green('✓') : level === 'warn' ? c.yellow('!') : c.red('✗');
        if (level === 'fail') failures++;
        console.log(`${icon} ${msg}`);
        if (hint) console.log(c.dim(`    ${hint}`));
      };

      console.log(c.bold('Environment'));
      const major = Number(process.versions.node.split('.')[0]);
      report(major >= 20 ? 'ok' : 'fail', `Node.js ${process.versions.node}`, major >= 20 ? undefined : 'Node 20+ required');
      report(
        process.platform === 'darwin' ? 'ok' : 'warn',
        `Platform ${process.platform}/${process.arch}`,
        process.platform === 'darwin' ? undefined : 'macOS is the primary supported platform today',
      );
      report(
        processInspectionSupported() ? 'ok' : 'warn',
        'Process inspection',
        processInspectionSupported() ? undefined : 'running sessions cannot be detected on this platform',
      );

      console.log(`\n${c.bold('Storage')}`);
      const home = chronicleHome();
      if (!Chronicle.isInitialized(home)) {
        report('fail', `Not initialised (${tildify(home)})`, "run 'chronicle init'");
      } else {
        try {
          const chronicle = Chronicle.open();
          try {
            const v = schemaVersion(chronicle.db);
            report('ok', `Database ${tildify(databasePath(home))} (schema v${v})`);
            if (v !== LATEST_SCHEMA_VERSION) report('warn', `Expected schema v${LATEST_SCHEMA_VERSION}`);
            const integrity = chronicle.db.pragma('quick_check', { simple: true });
            report(integrity === 'ok' ? 'ok' : 'fail', `Integrity check: ${integrity}`);
            const mode = fs.statSync(databasePath(home)).mode & 0o777;
            report(
              (mode & 0o077) === 0 ? 'ok' : 'warn',
              `Database permissions ${mode.toString(8)}`,
              (mode & 0o077) === 0 ? undefined : `chmod 600 ${tildify(databasePath(home))}`,
            );

            console.log(`\n${c.bold('Agents')}`);
            for (const adapter of chronicle.adapters.all()) {
              const det = await adapter.detect();
              report(
                det.installed ? 'ok' : 'warn',
                `${adapter.displayName} ${det.installed ? det.version : 'not found'}${det.executable ? c.dim(' ' + tildify(det.executable)) : ''}`,
              );
              report(det.dataDirExists ? 'ok' : 'warn', `  data dir ${det.dataDir ? tildify(det.dataDir) : '—'}`);
              for (const n of det.notes) report('warn', `  ${n}`);
              const caps = Object.entries(adapter.capabilities)
                .map(([k, v]) => (v ? c.green(k) : c.dim(`${k}✗`)))
                .join(' ');
              console.log(`    ${c.dim('capabilities')} ${caps}`);
            }
          } finally {
            chronicle.close();
          }
        } catch (err) {
          report('fail', `Cannot open database: ${(err as Error).message}`);
        }
      }

      console.log();
      if (failures) {
        console.log(c.red(`${failures} problem(s) found.`));
        process.exitCode = 1;
      } else {
        console.log(c.green('No problems found.'));
      }
    });
}
