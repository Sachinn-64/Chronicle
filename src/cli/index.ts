#!/usr/bin/env node
import fs from 'node:fs';
import { Command } from 'commander';
import { handleError } from './context.js';
import { interactive } from './prompt.js';
import { dashboard } from './tui.js';
import { registerAnalytics } from './commands/analytics.js';
import { registerConfig } from './commands/config.js';
import { registerHandoff } from './commands/handoff.js';
import { registerMcp } from './commands/mcp.js';
import { registerMemory } from './commands/memory.js';
import { registerMonitor } from './commands/monitor.js';
import { registerRecover } from './commands/recover.js';
import { registerSave } from './commands/save.js';
import { registerSearch } from './commands/search.js';
import { registerSync } from './commands/sync.js';
import { registerDoctor } from './commands/doctor.js';
import { registerHistory } from './commands/history.js';
import { registerInit } from './commands/init.js';
import { registerList } from './commands/list.js';
import { registerProjects } from './commands/projects.js';
import { registerResume } from './commands/resume.js';
import { registerShow } from './commands/show.js';

// package.json sits two levels up from both src/cli/ and dist/cli/, and npm
// always ships it, so the CLI reports the version that was actually installed.
const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const program = new Command();

program
  .name('chronicle')
  .description('Find, resume and hand off your Claude Code and Codex sessions')
  .version(version)
  .usage('[options] [command]')
  .showHelpAfterError()
  // Our own `help` below follows nested commands (`help memory add`).
  .helpCommand(false);

registerInit(program);
registerList(program);
registerProjects(program);
registerShow(program);
registerResume(program);
registerRecover(program);
registerHandoff(program);
registerSave(program);
registerSearch(program);
registerMemory(program);
registerHistory(program);
registerAnalytics(program);
registerConfig(program);
registerMcp(program);
registerMonitor(program);
registerSync(program);
registerDoctor(program);

program
  .command('help')
  .description('Show help for a command, e.g. chronicle help memory add')
  .argument('[command...]', 'command and subcommand names')
  .action((names: string[]) => {
    let cmd: Command = program;
    for (const name of names) {
      const next = cmd.commands.find((c) => c.name() === name || c.aliases().includes(name));
      if (!next) {
        process.stderr.write(`error: unknown command '${names.join(' ')}'. See 'chronicle --help'.\n`);
        process.exitCode = 1;
        return;
      }
      cmd = next;
    }
    cmd.outputHelp();
  });

// Bare `chronicle` in a terminal opens the dashboard; piped, it shows status.
program.argument('[command]').action(async (unknown: string | undefined) => {
  if (unknown) {
    process.stderr.write(`error: unknown command '${unknown}'. See 'chronicle --help'.\n`);
    process.exitCode = 1;
    return;
  }
  if (interactive()) {
    process.exitCode = await dashboard();
  } else {
    await program.parseAsync([process.argv[0]!, process.argv[1]!, 'status']);
  }
});

program.parseAsync(process.argv).catch(handleError);
