import type { Command } from 'commander';
import type { Chronicle } from '../../core/chronicle.js';
import { tildify } from '../../core/paths.js';
import { pull, push, remoteSessions, syncState, type PullReport } from '../../core/sync.js';
import { CliError, withChronicle } from '../context.js';
import { c, relativeTime, truncate } from '../format.js';
import { askSecret } from '../prompt.js';
import { plural } from '../ui.js';

interface SyncOptions {
  dir?: string;
}

function folder(chronicle: Chronicle, opts: SyncOptions): string {
  if (opts.dir) return chronicle.config.set('sync.dir', opts.dir) as string;
  const dir = chronicle.config.get('sync.dir');
  if (!dir) throw new CliError('No sync folder set. Run: chronicle sync --dir ~/Dropbox/chronicle   (or any folder shared between your machines)');
  return dir;
}

async function passphrase(): Promise<string> {
  const env = process.env.CHRONICLE_SYNC_PASSPHRASE;
  if (env) return env;
  const p = await askSecret('Sync passphrase (same on every machine): ');
  if (p.length < 8) throw new CliError('Use a passphrase of at least 8 characters.');
  return p;
}

function printPull(reports: PullReport[]): void {
  if (!reports.length) {
    console.log(c.dim('  No other machines have synced to this folder yet.'));
    return;
  }
  for (const r of reports) {
    const changes = [
      r.memoriesAdded && `${r.memoriesAdded} new`,
      r.memoriesUpdated && `${r.memoriesUpdated} updated`,
      r.memoriesDeleted && `${r.memoriesDeleted} deleted`,
    ].filter(Boolean);
    console.log(`  ${c.bold(r.machine)}: memories ${changes.length ? changes.join(', ') : 'unchanged'}, ${plural(r.sessions, 'session')} listed`);
    for (const cf of r.conflicts) {
      console.log(c.yellow(`    conflict on ${cf.memoryId.slice(0, 8)}: kept "${truncate(cf.kept, 50)}", saved yours as a note`));
    }
  }
}

export function registerSync(program: Command): void {
  const sync = program
    .command('sync')
    .description('Share project memory and your session list between machines, encrypted, through a folder you choose')
    .option('-d, --dir <folder>', 'shared folder (saved as sync.dir)')
    .action(async (opts: SyncOptions) => {
      await withChronicle(async (chronicle) => {
        const dir = folder(chronicle, opts);
        const pass = await passphrase();
        const pulled = pull(chronicle, dir, pass);
        const pushed = push(chronicle, dir, pass);
        console.log(`${c.green('✓')} Synced with ${tildify(dir)}`);
        printPull(pulled);
        console.log(c.dim(`  wrote ${tildify(pushed.file)} (${Math.round(pushed.bytes / 1024)} KB): ${plural(pushed.bundle.memories.length, 'memory', 'memories')}, ${plural(pushed.bundle.sessions.length, 'session')}`));
      });
    });

  sync
    .command('push')
    .description('Write this machine’s file only')
    .option('-d, --dir <folder>', 'shared folder')
    .action(async (opts: SyncOptions) => {
      await withChronicle(async (chronicle) => {
        const r = push(chronicle, folder(chronicle, opts), await passphrase());
        console.log(`${c.green('✓')} Wrote ${tildify(r.file)} (${Math.round(r.bytes / 1024)} KB)`);
      });
    });

  sync
    .command('pull')
    .description('Read other machines’ files only')
    .option('-d, --dir <folder>', 'shared folder')
    .action(async (opts: SyncOptions) => {
      await withChronicle(async (chronicle) => {
        printPull(pull(chronicle, folder(chronicle, opts), await passphrase()));
      });
    });

  sync
    .command('status')
    .description('Machines seen and their recent sessions')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      await withChronicle(
        (chronicle) => {
          const machines = syncState(chronicle.db);
          const sessions = remoteSessions(chronicle.db, 30);
          if (opts.json) {
            console.log(JSON.stringify({ dir: chronicle.config.get('sync.dir'), machine: chronicle.config.get('machine.name'), machines, sessions }, null, 2));
            return;
          }
          const dir = chronicle.config.get('sync.dir');
          console.log(`${c.bold('This machine')} ${chronicle.config.get('machine.name')} ${c.dim(dir ? '· ' + tildify(dir) : '· no sync folder set')}`);
          if (!machines.length) {
            console.log(c.dim('No other machines yet.'));
            return;
          }
          for (const m of machines) console.log(`  ${c.bold(m.machineName ?? m.machineId.slice(0, 8))} ${c.dim(`exported ${relativeTime(m.lastExported)}, pulled ${relativeTime(m.lastPulledAt)}`)}`);
          if (sessions.length) {
            console.log(`\n${c.bold('Recent sessions on other machines')}`);
            for (const s of sessions.slice(0, 15)) {
              console.log(
                `  ${c.dim(s.id.slice(0, 8))} ${c.cyan((s.machineName ?? '?').padEnd(12))} ${truncate(s.title ?? '(untitled)', 44).padEnd(44)} ${c.dim((s.project ?? '').padEnd(12))} ${c.dim(relativeTime(s.lastActivity))}`,
              );
            }
          }
        },
        { sync: false },
      );
    });
}
