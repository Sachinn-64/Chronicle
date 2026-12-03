import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Command } from 'commander';
import type { ResumeCommand } from '../../adapters/types.js';
import { gitStatus } from '../../core/git.js';
import { tildify } from '../../core/paths.js';
import { Chronicle } from '../../core/chronicle.js';
import { CliError } from '../context.js';
import { agentLabel, c, relativeTime, shortId, statusBadge } from '../format.js';

interface ResumeOpts {
  fork?: boolean;
  print?: boolean;
}

export function registerResume(program: Command): void {
  program
    .command('resume')
    .description("Restore a session's original conversation in this terminal")
    .argument('<session>', 'session id (prefix), native id, or part of the title')
    .option('--fork', 'branch the conversation into a new native session instead of continuing it')
    .option('--print', 'print the shell command instead of running it')
    .action(async (ref: string, opts: ResumeOpts) => {
      const exitCode = await runResume(ref, opts);
      process.exitCode = exitCode;
    });
}

async function runResume(ref: string, opts: ResumeOpts): Promise<number> {
  // Prepare everything, then release the database before handing the terminal
  // to the agent (which may run for hours).
  let cmd: ResumeCommand;
  const chronicle = Chronicle.open();
  try {
    await chronicle.manager.syncAll();
    const session = chronicle.manager.resolve(ref);
    const adapter = chronicle.adapters.require(session.agent);

    if (!adapter.capabilities.resumeNative) {
      throw new CliError(`${adapter.displayName} does not support native resume. (Context handoff arrives in a later release.)`);
    }
    if (!session.transcriptPath) {
      throw new CliError(`Session ${shortId(session.id)} has no saved conversation yet, so there is nothing to resume.`);
    }
    if (!fs.existsSync(session.transcriptPath)) {
      throw new CliError(
        `The native transcript for ${shortId(session.id)} is missing (${tildify(session.transcriptPath)}). ` +
          `${adapter.displayName} cannot restore it.`,
      );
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

    cmd = adapter.resumeCommand(session, { fork: opts.fork });

    if (opts.print) {
      console.log(`cd ${shellQuote(cmd.cwd)} && ${[cmd.command, ...cmd.args].map(shellQuote).join(' ')}`);
      return 0;
    }

    const project = session.projectId ? chronicle.projects.get(session.projectId) : null;
    console.log(
      `${c.bold('Resuming')} ${agentLabel(session.agent)} ${c.bold(shortId(session.id))}  ${session.title ?? c.dim('(untitled)')}`,
    );
    console.log(c.dim(`  project   ${project?.name ?? '—'}`));
    console.log(c.dim(`  directory ${tildify(cmd.cwd)}`));
    console.log(c.dim(`  status    `) + statusBadge(session.status) + c.dim(`, last active ${relativeTime(session.lastActivity)}`));

    // Inspect, never change, the repository.
    const git = gitStatus(cmd.cwd);
    if (git) {
      const dirty = git.staged + git.modified + git.untracked + git.conflicted;
      console.log(c.dim(`  branch    ${git.branch ?? '(detached)'}${dirty ? `, ${dirty} uncommitted change(s)` : ', clean'}`));
      if (session.gitBranch && git.branch && session.gitBranch !== git.branch) {
        console.log(
          c.yellow(
            `  note: the session was last on '${session.gitBranch}', the checkout is now on '${git.branch}'. ` +
              `Chronicle will not switch branches for you.`,
          ),
        );
      }
    }
    if (opts.fork) console.log(c.dim('  mode      fork (a new native session id will be created)'));
    console.log();

    chronicle.events.record(session.id, 'resumed', { fork: Boolean(opts.fork), cwd: cmd.cwd, from: session.status });
  } finally {
    chronicle.close();
  }

  return runInTerminal(cmd);
}

/** Hand this terminal to the agent and return its exit code. */
function runInTerminal(cmd: ResumeCommand): Promise<number> {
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

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
