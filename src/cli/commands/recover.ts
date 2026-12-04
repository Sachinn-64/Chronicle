import path from 'node:path';
import type { Command } from 'commander';
import { transcriptAvailable } from '../../core/archive.js';
import { snapshot } from '../../core/checkpoint.js';
import { Chronicle } from '../../core/chronicle.js';
import type { SessionContext } from '../../core/context-engine.js';
import { gitStatus, inspectRepo } from '../../core/git.js';
import { AGENT_NAMES } from '../../core/handoff.js';
import { openInNewWindow } from '../../core/terminal.js';
import type { Session } from '../../core/types.js';
import type { ResumeCommand } from '../../adapters/types.js';
import { c, relativeTime, shortId } from '../format.js';
import { interactive, select } from '../prompt.js';
import { contextLines, plural, section, sessionLine } from '../ui.js';
import { prepareHandoff } from './handoff.js';
import { prepareResume, runInTerminal } from './resume.js';

export interface Analysis {
  session: Session;
  context: SessionContext | null;
  /** Files this session changed that are still uncommitted. */
  unsaved: string[];
  canResume: boolean;
}

/**
 * Look at a crashed session: what it was doing and what it left uncommitted.
 * Marks it `recoverable` when its conversation can still be reopened, and
 * keeps a 'crash' checkpoint of the state found.
 */
export async function analyse(chronicle: Chronicle, s: Session): Promise<Analysis> {
  const context = await chronicle.context.get(s).catch(() => null);
  const git = gitStatus(s.workingDirectory);
  const dirty = new Set((git?.files ?? []).map((f) => f.path));
  // git status paths are relative to the checkout root; the session may be in a subfolder.
  const root = inspectRepo(s.workingDirectory)?.worktree ?? s.workingDirectory;
  const unsaved = (context?.filesChanged ?? []).filter((f) => {
    const abs = path.isAbsolute(f) ? f : path.join(s.workingDirectory, f);
    return dirty.has(path.relative(root, abs));
  });
  const canResume = transcriptAvailable(s);
  if (s.status === 'interrupted' && canResume) {
    chronicle.sessions.updateRuntime(s.id, { status: 'recoverable', processId: s.processId, terminalId: s.terminalId, activity: null, endedAt: s.endedAt });
    chronicle.events.record(s.id, 'status_changed', { from: 'interrupted', to: 'recoverable', by: 'recover' });
    s = { ...s, status: 'recoverable' };
  }
  if (!chronicle.checkpoints.forSession(s.id, 50).some((cp) => cp.type === 'crash')) {
    chronicle.checkpoints.add(s.id, 'crash', snapshot(s, context, 'state found by chronicle recover'));
  }
  return { session: s, context, unsaved, canResume };
}

type Action = 'here' | 'window' | 'fork' | 'handoff' | 'done' | 'skip';

export function registerRecover(program: Command): void {
  program
    .command('recover')
    .description('Find crashed sessions, see what they left behind, and bring them back')
    .argument('[session]', 'recover one specific session')
    .option('--all', 'reopen every recoverable session, each in its own new terminal window')
    .option('--json', 'machine-readable list of crashed sessions')
    .action(async (ref: string | undefined, opts: { all?: boolean; json?: boolean }) => {
      const chronicle = Chronicle.open();
      let run: ResumeCommand | null = null;
      try {
        await chronicle.manager.syncAll();
        const candidates = ref
          ? [chronicle.manager.resolve(ref)]
          : chronicle.sessions.list({ statuses: ['interrupted', 'recoverable'] });
        const analyses: Analysis[] = [];
        for (const s of candidates) analyses.push(await analyse(chronicle, s));

        if (opts.json) {
          console.log(JSON.stringify(analyses, null, 2));
          return;
        }
        if (!analyses.length) {
          console.log(c.green('No crashed sessions. ') + c.dim('(Codex crashes show as paused; see chronicle list.)'));
          return;
        }

        if (opts.all) {
          let opened = 0;
          for (const a of analyses.filter((x) => x.canResume)) {
            try {
              const cmd = await prepareResume(chronicle, a.session, { quiet: true });
              openInNewWindow(cmd, chronicle.config.get('terminal.app'));
              chronicle.events.record(a.session.id, 'resumed', { from: a.session.status, newWindow: true, by: 'recover --all' });
              console.log(`${c.green('↺')} ${sessionLine(a.session)}`);
              opened++;
            } catch (err) {
              console.log(`${c.red('✗')} ${shortId(a.session.id)} ${(err as Error).message}`);
            }
          }
          console.log(c.dim(`\nOpened ${plural(opened, 'session')} in new windows.`));
          return;
        }

        const projects = new Map(chronicle.projects.list().map((p) => [p.id, p.name]));
        console.log(c.bold(`${plural(analyses.length, 'crashed session')}`));
        for (const a of analyses) printAnalysis(a, projects.get(a.session.projectId ?? ''));

        if (!interactive()) {
          console.log(section('Next'));
          console.log('  chronicle recover <id>        pick what to do with one');
          console.log('  chronicle recover --all       reopen all of them in new windows');
          console.log('  chronicle resume <id>         reopen one here');
          return;
        }

        const pick =
          analyses.length === 1
            ? analyses[0]!
            : await select(
                'Which one?',
                analyses.map((a) => ({ label: sessionLine(a.session, { project: projects.get(a.session.projectId ?? ''), width: 40 }), value: a })),
              );
        if (!pick) return;
        const other = pick.session.agent === 'codex' ? 'claude-code' : 'codex';
        const action = await select<Action>(`\nWhat should happen to ${shortId(pick.session.id)}?`, [
          ...(pick.canResume
            ? [
                { label: 'Resume here', value: 'here' as const, key: 'r' },
                { label: 'Resume in a new window', value: 'window' as const, key: 'w' },
                { label: 'Fork it (keep the original as it was)', value: 'fork' as const, key: 'f' },
              ]
            : []),
          { label: `Hand off to ${AGENT_NAMES[other]} with its context`, value: 'handoff' as const, key: 'h' },
          { label: 'Mark it done', value: 'done' as const, key: 'd' },
          { label: 'Leave it for now', value: 'skip' as const, key: 's' },
        ]);
        if (!action || action === 'skip') return;
        const s = pick.session;
        if (action === 'done') {
          chronicle.sessions.updateRuntime(s.id, { status: 'completed', processId: null, terminalId: s.terminalId, activity: null, endedAt: s.endedAt });
          chronicle.events.record(s.id, 'status_changed', { from: s.status, to: 'completed', by: 'user' });
          console.log(c.green('Marked done.'));
        } else if (action === 'handoff') {
          const r = await prepareHandoff(chronicle, s, other, 'The previous session crashed. Check what it left uncommitted before continuing.');
          chronicle.events.record(s.id, 'recovered', { via: 'handoff', to: other });
          run = r.command;
        } else {
          const cmd = await prepareResume(chronicle, s, { fork: action === 'fork' });
          chronicle.events.record(s.id, 'resumed', { from: s.status, fork: action === 'fork', newWindow: action === 'window', by: 'recover' });
          if (action === 'window') {
            const app = openInNewWindow(cmd, chronicle.config.get('terminal.app'));
            console.log(c.green(`Opened in a new ${app} window.`));
          } else run = cmd;
        }
      } finally {
        chronicle.close();
      }
      if (run) {
        console.log();
        process.exitCode = await runInTerminal(run);
      }
    });
}

function printAnalysis(a: Analysis, project: string | undefined): void {
  const s = a.session;
  console.log(`\n${c.red('!')} ${sessionLine(s, { project })}`);
  console.log(c.dim(`  died ${relativeTime(s.endedAt ?? s.lastActivity)}${s.terminalId ? ` in ${s.terminalId}` : ''}`));
  if (a.context) for (const l of contextLines(a.context, { files: 0, commands: 0 })) console.log(l);
  if (a.unsaved.length) {
    console.log(c.yellow(`  ${plural(a.unsaved.length, 'file')} it changed are still uncommitted:`));
    for (const f of a.unsaved.slice(0, 8)) console.log(`    ${f}`);
  }
  if (!a.canResume) console.log(c.red('  The transcript is gone and there is no archived copy, so it cannot be resumed. A handoff still works.'));
}

