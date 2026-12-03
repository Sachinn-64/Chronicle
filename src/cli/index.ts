#!/usr/bin/env node
import { Command } from 'commander';
import { handleError } from './context.js';
import { registerDoctor } from './commands/doctor.js';
import { registerInit } from './commands/init.js';
import { registerList } from './commands/list.js';
import { registerProjects } from './commands/projects.js';
import { registerResume } from './commands/resume.js';
import { registerShow } from './commands/show.js';

const program = new Command();

program
  .name('chronicle')
  .description('Chronicle: persistent, recoverable AI coding sessions')
  .version('0.1.0')
  .showHelpAfterError();

registerInit(program);
registerList(program);
registerProjects(program);
registerShow(program);
registerResume(program);
registerDoctor(program);

program.parseAsync(process.argv).catch(handleError);
