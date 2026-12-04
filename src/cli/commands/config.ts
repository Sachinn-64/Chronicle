import type { Command } from 'commander';
import { CONFIG_KEYS, ConfigStore, isConfigKey } from '../../core/config.js';
import { chronicleHome, configPath, tildify } from '../../core/paths.js';
import { CliError } from '../context.js';
import { c } from '../format.js';

function store(): ConfigStore {
  return new ConfigStore(configPath(chronicleHome()));
}

function key(k: string) {
  if (!isConfigKey(k)) throw new CliError(`Unknown setting '${k}'. See 'chronicle config list'.`);
  return k;
}

const show = (v: unknown) => (v == null ? c.dim('(not set)') : String(v));

export function registerConfig(program: Command): void {
  const config = program.command('config').description('View and change settings');

  config
    .command('list', { isDefault: true })
    .description('Show every setting')
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const all = store().all();
      if (opts.json) {
        console.log(JSON.stringify(Object.fromEntries(all.map((e) => [e.key, e.value])), null, 2));
        return;
      }
      const width = Math.max(...all.map((e) => e.key.length));
      for (const e of all) {
        console.log(`${c.bold(e.key.padEnd(width))}  ${e.isDefault ? c.dim(String(show(e.value))) : show(e.value)}`);
        console.log(c.dim(`${' '.repeat(width)}  ${e.description}`));
      }
      console.log(c.dim(`\n${tildify(configPath(chronicleHome()))} · change with: chronicle config set <key> <value>`));
    });

  config
    .command('get')
    .argument('<key>')
    .description('Print one setting')
    .action((k: string) => {
      const v = store().get(key(k));
      console.log(v == null ? '' : String(v));
    });

  config
    .command('set')
    .argument('<key>')
    .argument('<value>')
    .description('Change a setting')
    .action((k: string, value: string) => {
      try {
        const v = store().set(key(k), value);
        console.log(`${c.green('✓')} ${k} = ${show(v)}`);
      } catch (err) {
        if (err instanceof CliError) throw err;
        throw new CliError(`Invalid value for ${k}: ${(err as Error).message}`);
      }
    });

  config
    .command('unset')
    .argument('<key>')
    .description('Go back to the default')
    .action((k: string) => {
      const s = store();
      s.unset(key(k));
      console.log(`${c.green('✓')} ${k} = ${show(s.get(key(k)))} ${c.dim('(default)')}`);
    });

  config
    .command('path')
    .description('Print where settings are stored')
    .action(() => console.log(configPath(chronicleHome())));

  // Keep the key list discoverable in --help.
  config.addHelpText('after', `\nSettings: ${Object.keys(CONFIG_KEYS).join(', ')}`);
}
