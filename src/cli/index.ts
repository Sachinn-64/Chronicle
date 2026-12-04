#!/usr/bin/env node
import fs from 'node:fs';
import { Command } from 'commander';
import { handleError } from './context.js';
import { registerAnalytics } from './commands/analytics.js';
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
  .description('Chronicle: persistent, recoverable AI coding sessions')
  .version(version)
  .showHelpAfterError();

registerInit(program);
registerList(program);
registerProjects(program);
registerShow(program);
registerResume(program);
registerHistory(program);
registerAnalytics(program);
registerDoctor(program);

program.parseAsync(process.argv).catch(handleError);
