import fs from 'node:fs';
import type { Command } from 'commander';
import { databasePath, tildify, chronicleHome } from '../../core/paths.js';
import { findExecutable, processInspectionSupported } from '../../core/process.js';
import { Chronicle } from '../../core/chronicle.js';
import { LATEST_SCHEMA_VERSION } from '../../storage/migrations.js';
import { schemaVersion } from '../../storage/db.js';
import { archiveSize } from '../../core/archive.js';
import { c } from '../format.js';
import { claudeInstalled, codexInstalled } from './mcp.js';
import { monitorRunning } from './monitor.js';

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
      const supported = process.platform === 'darwin' || process.platform === 'linux';
      report(supported ? 'ok' : 'warn', `Platform ${process.platform}/${process.arch}`, supported ? undefined : 'only macOS and Linux are supported today');
      if (process.platform === 'linux' && !findExecutable('lsof')) {
        report('warn', 'lsof not installed', 'needed to see which Codex sessions are running (e.g. sudo apt install lsof)');
      }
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

            console.log(`\n${c.bold('Features')}`);
            const arch = archiveSize(home);
            const archiveOn = chronicle.config.get('archive.enabled');
            report(
              archiveOn ? 'ok' : 'warn',
              `Transcript archive ${archiveOn ? 'on' : 'off'}: ${arch.files} file(s), ${(arch.bytes / 1024 / 1024).toFixed(1)} MB`,
              archiveOn ? undefined : 'chronicle config set archive.enabled true',
            );
            const total = chronicle.sessions.list().length;
            const indexed = chronicle.contexts.indexedCount();
            report('ok', `Search index: ${indexed} of ${total} sessions`, indexed < total ? "updated on the next 'chronicle search' or by the monitor" : undefined);
            report('ok', `Project memory: ${chronicle.memories.list().length} item(s)`);
            const cl = claudeInstalled();
            const cx = codexInstalled();
            report(
              cl || cx ? 'ok' : 'warn',
              `MCP server: Claude Code ${cl ? 'yes' : 'no'}, Codex ${cx ? 'yes' : cx === null ? 'n/a' : 'no'}`,
              cl && (cx || cx === null) ? undefined : 'chronicle mcp install (lets agents share project memory)',
            );
            const mon = monitorRunning();
            report(mon ? 'ok' : 'warn', `Background monitor ${mon ? 'running' : 'not running'}`, mon ? undefined : 'chronicle monitor install (crash alerts, conflict warnings)');
            const dir = chronicle.config.get('sync.dir');
            report('ok', `Sync ${dir ? 'folder ' + tildify(dir) : 'not set up'}`);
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
