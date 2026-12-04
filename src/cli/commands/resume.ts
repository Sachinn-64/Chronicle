import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Command } from 'commander';
import type { ResumeCommand } from '../../adapters/types.js';
import { hasArchive, restoreTranscript } from '../../core/archive.js';
import { gitStatus } from '../../core/git.js';
import { tildify } from '../../core/paths.js';
import { openInNewWindow, shellLine } from '../../core/terminal.js';
import type { Session } from '../../core/types.js';
import { Chronicle } from '../../core/chronicle.js';
import { CliError } from '../context.js';
import { agentLabel, c, relativeTime, shortId, statusBadge } from '../format.js';
import { box } from '../ui.js';

export { shellQuote } from '../../core/terminal.js';

interface ResumeOpts {
  fork?: boolean;
  print?: boolean;
  newWindow?: boolean;
}

export function registerResume(program: Command): void {
  program
    .command('resume')
    .description("Restore a session's original conversation")
    .argument('<session>', 'session id (prefix), native id, or part of the title')
    .option('--fork', 'branch the conversation into a new native session instead of continuing it')
    .option('-w, --new-window', 'open it in a new terminal window (see `chronicle config set terminal.app`)')
    .option('--here', 'open it in this terminal even if resume.newWindow is set')
    .option('--print', 'print the shell command instead of running it')
    .action(async (ref: string, opts: ResumeOpts & { here?: boolean }) => {
      process.exitCode = await runResume(ref, opts);
    });
}

/**
 * Checks shared by resume, recover and the dashboard. Restores the transcript
 * from the archive if the agent deleted it. Returns the native command.
 */
export async function prepareResume(chronicle: Chronicle, session: Session, opts: { fork?: boolean; quiet?: boolean } = {}): Promise<ResumeCommand> {
  const adapter = chronicle.adapters.require(session.agent);
  if (!adapter.capabilities.resumeNative) {
    throw new CliError(`${adapter.displayName} does not support native resume. Try 'chronicle handoff ${shortId(session.id)}'.`);
  }
  if (!session.transcriptPath) {
    throw new CliError(`Session ${shortId(session.id)} has no saved conversation yet, so there is nothing to resume.`);
  }
  if (!fs.existsSync(session.transcriptPath)) {
    if (!hasArchive(session)) {
      throw new CliError(
        `The transcript for ${shortId(session.id)} is gone (${tildify(session.transcriptPath)}) and Chronicle has no copy. ` +
          `${adapter.displayName} cannot restore it.`,
      );
    }
    await restoreTranscript(session);
    const st = fs.statSync(session.transcriptPath);
    chronicle.sessions.setTranscript(session.id, session.transcriptPath, Math.floor(st.mtimeMs), st.size);
    chronicle.events.record(session.id, 'restored', { path: session.transcriptPath });
    if (!opts.quiet) {
      console.log(c.yellow(`${adapter.displayName} had deleted this transcript. Restored it from Chronicle's archive to ${tildify(session.transcriptPath)}.`));
    }
  }
  if (!fs.existsSync(session.workingDirectory)) {
    throw new CliError(
      `Working directory ${tildify(session.workingDirectory)} no longer exists. ` +
        `${adapter.displayName} resolves sessions by directory, so restore or re-clone it there first.`,
    );
  }
  if (session.status === 'active' && !opts.fork) {
    const where = session.terminalId ? `terminal ${session.terminalId}` : 'another terminal';
    throw new CliError(
      `Session ${shortId(session.id)} is already running in ${where} (pid ${session.processId}). ` +
        `Switch to it, or use --fork to branch a copy. Two processes writing to one conversation is unsafe.`,
    );
  }
  return adapter.resumeCommand(session, { fork: opts.fork });
}

async function runResume(ref: string, opts: ResumeOpts & { here?: boolean }): Promise<number> {
  // Prepare everything, then release the database before handing the terminal
  // to the agent (which may run for hours).
  let cmd: ResumeCommand;
  const chronicle = Chronicle.open();
  let newWindow = false;
  try {
    await chronicle.manager.syncAll();
    const session = chronicle.manager.resolve(ref);
    cmd = await prepareResume(chronicle, session, { fork: opts.fork });

    if (opts.print) {
      console.log(shellLine(cmd));
      return 0;
    }
    newWindow = Boolean(opts.newWindow) || (!opts.here && chronicle.config.get('resume.newWindow'));

    console.log(summary(chronicle, session, cmd, Boolean(opts.fork)));
    chronicle.events.record(session.id, 'resumed', { fork: Boolean(opts.fork), cwd: cmd.cwd, from: session.status, newWindow });

    if (newWindow) {
      const app = openInNewWindow(cmd, chronicle.config.get('terminal.app'));
      console.log(c.green(`Opened in a new ${app} window.`));
      return 0;
    }
    console.log();
  } finally {
    chronicle.close();
  }
  return runInTerminal(cmd);
}

export function summary(chronicle: Chronicle, session: Session, cmd: ResumeCommand, fork: boolean): string {
  const project = session.projectId ? chronicle.projects.get(session.projectId) : null;
  const lines = [
    c.bold(session.title ?? '(untitled)'),
    `${c.dim('project  ')} ${project?.name ?? '—'}  ${c.dim(tildify(cmd.cwd))}`,
    `${c.dim('status   ')} ${statusBadge(session.status)}${c.dim(`, last active ${relativeTime(session.lastActivity)}`)}`,
  ];
  // Inspect, never change, the repository.
  const git = gitStatus(cmd.cwd);
  if (git) {
    const dirty = git.staged + git.modified + git.untracked + git.conflicted;
    lines.push(`${c.dim('branch   ')} ${git.branch ?? '(detached)'}${c.dim(dirty ? `, ${dirty} uncommitted change(s)` : ', clean')}`);
    if (session.gitBranch && git.branch && session.gitBranch !== git.branch) {
      lines.push(c.yellow(`note: the session was on '${session.gitBranch}'; the checkout is on '${git.branch}'.`));
      lines.push(c.yellow('Chronicle will not switch branches for you.'));
    }
  }
  if (fork) lines.push(c.dim('mode      fork (a new native session id will be created)'));
  return box(lines, `${fork ? 'Forking' : 'Resuming'} ${stripAnsi(agentLabel(session.agent))} ${shortId(session.id)}`);
}

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

/** Hand this terminal to the agent and return its exit code. */
export function runInTerminal(cmd: ResumeCommand): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd.command, cmd.args, { cwd: cmd.cwd, stdio: 'inherit' });
    // The agent owns the terminal now; let it handle Ctrl-C itself.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    process.on('SIGQUIT', ignore);
    child.on('error', (err) => {
      process.off('SIGINT', ignore);
      process.off('SIGQUIT', ignore);
      process.stderr.write(c.red(`error: failed to start '${cmd.command}': ${err.message}\n`));
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      process.off('SIGINT', ignore);
      process.off('SIGQUIT', ignore);
      resolve(code ?? (signal ? 128 : 1));
    });
  });
}
