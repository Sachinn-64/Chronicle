import type { Command } from 'commander';
import { snapshot } from '../../core/checkpoint.js';
import { Chronicle } from '../../core/chronicle.js';
import { AGENT_NAMES, buildPackage, parseAgent, renderMarkdown, savePackage } from '../../core/handoff.js';
import { tildify } from '../../core/paths.js';
import { openInNewWindow } from '../../core/terminal.js';
import type { AgentId, Session } from '../../core/types.js';
import type { ResumeCommand } from '../../adapters/types.js';
import { CliError } from '../context.js';
import { c, shortId } from '../format.js';
import { sessionOrCurrent } from '../options.js';
import { box } from '../ui.js';
import { runInTerminal } from './resume.js';

interface HandoffOptions {
  to?: string;
  note?: string;
  print?: boolean;
  json?: boolean;
  newWindow?: boolean;
}

export function registerHandoff(program: Command): void {
  program
    .command('handoff')
    .description('Continue a session in another agent (or a fresh one) with its context')
    .argument('[session]', 'session id, native id or title (default: the running session in this directory)')
    .option('-t, --to <agent>', 'agent to hand off to: claude or codex (default: the other one)')
    .option('-m, --note <text>', 'a note for the next agent, e.g. what to do next')
    .option('-w, --new-window', 'start the agent in a new terminal window')
    .option('--print', 'print the handoff prompt instead of starting the agent')
    .option('--json', 'print the context package as JSON instead of starting the agent')
    .action(async (ref: string | undefined, opts: HandoffOptions) => {
      const chronicle = Chronicle.open();
      let cmd: ResumeCommand | null = null;
      try {
        await chronicle.manager.syncAll();
        const session = sessionOrCurrent(chronicle, ref);
        const target = opts.to ? parseAgent(opts.to) : session.agent === 'codex' ? 'claude-code' : 'codex';
        if (!target) throw new CliError(`Unknown agent '${opts.to}'. Use claude or codex.`);
        const r = await prepareHandoff(chronicle, session, target, opts.note ?? null);
        if (opts.json) {
          console.log(JSON.stringify(r.pkg, null, 2));
          return;
        }
        if (opts.print) {
          console.log(r.markdown);
          return;
        }
        console.log(
          box(
            [
              `${c.bold(session.title ?? '(untitled)')}`,
              `${c.dim('from     ')} ${AGENT_NAMES[session.agent]} ${shortId(session.id)}`,
              `${c.dim('to       ')} ${AGENT_NAMES[target]} (new session in ${tildify(session.workingDirectory)})`,
              `${c.dim('includes ')} ${describe(r.pkg)}`,
              `${c.dim('saved    ')} ${tildify(r.file)}`,
            ],
            'Handoff',
          ),
        );
        cmd = r.command;
        if (opts.newWindow || chronicle.config.get('resume.newWindow')) {
          const app = openInNewWindow(cmd, chronicle.config.get('terminal.app'));
          console.log(c.green(`Started ${AGENT_NAMES[target]} in a new ${app} window.`));
          cmd = null;
        } else {
          console.log();
        }
      } finally {
        chronicle.close();
      }
      if (cmd) process.exitCode = await runInTerminal(cmd);
    });
}

/**
 * Build, store and log a handoff. Returns the command that starts the target
 * agent with the package as its first prompt.
 */
export async function prepareHandoff(chronicle: Chronicle, session: Session, target: AgentId, note: string | null) {
  const adapter = chronicle.adapters.get(target);
  if (!adapter) throw new CliError(`${AGENT_NAMES[target]} is not supported by this version of Chronicle.`);
  const project = session.projectId ? chronicle.projects.get(session.projectId) : null;
  const context = await chronicle.context.get(session).catch(() => null);
  const memories = session.projectId ? chronicle.memories.list({ projectId: session.projectId, limit: 30 }) : [];
  const pkg = buildPackage({ session, project, target, context, memories, note });
  const markdown = renderMarkdown(pkg);
  const file = savePackage(chronicle.home, pkg, markdown);
  chronicle.packages.add(session.id, target, pkg, pkg.id);
  chronicle.checkpoints.add(session.id, 'before-handoff', snapshot(session, context, note));
  chronicle.events.record(session.id, 'handoff', { to: target, packageId: pkg.id });
  return { pkg, markdown, file, command: adapter.newSessionCommand(session.workingDirectory, markdown) };
}

function describe(pkg: ReturnType<typeof buildPackage>): string {
  const parts: string[] = [];
  const ctx = pkg.context;
  if (ctx?.objective) parts.push('task');
  if (ctx?.recentPrompts.length) parts.push(`${ctx.recentPrompts.length} recent prompts`);
  if (ctx?.lastReply) parts.push('last reply');
  if (ctx?.todos.length) parts.push(`${ctx.todos.length} to-dos`);
  if (ctx?.filesChanged.length) parts.push(`${ctx.filesChanged.length} files changed`);
  if (pkg.git?.dirtyFiles.length) parts.push(`${pkg.git.dirtyFiles.length} uncommitted`);
  if (pkg.memories.length) parts.push(`${pkg.memories.length} memories`);
  return parts.join(', ') || 'repository state only';
}
