import type { Command } from 'commander';
import { snapshot } from '../../core/checkpoint.js';
import { CliError, withChronicle } from '../context.js';
import { c, shortId, statusBadge } from '../format.js';
import { sessionOrCurrent } from '../options.js';

export function registerSave(program: Command): void {
  program
    .command('save')
    .alias('checkpoint')
    .description('Save a checkpoint of a session: its context and the repository state')
    .argument('[session]', 'session id, native id or title (default: the running session in this directory)')
    .option('-m, --note <text>', 'what this checkpoint is, e.g. "tests passing before refactor"')
    .option('--json', 'machine-readable output')
    .action(async (ref: string | undefined, opts: { note?: string; json?: boolean }) => {
      await withChronicle(async (chronicle) => {
        const s = sessionOrCurrent(chronicle, ref);
        const context = await chronicle.context.get(s).catch(() => null);
        const state = snapshot(s, context, opts.note ?? null);
        const cp = chronicle.checkpoints.add(s.id, 'manual', state);
        chronicle.events.record(s.id, 'checkpoint', { id: cp.id, note: opts.note ?? null });
        if (opts.json) {
          console.log(JSON.stringify(cp, null, 2));
          return;
        }
        const g = state.git;
        console.log(`${c.green('✓')} Saved checkpoint ${c.bold(cp.id.slice(0, 8))} for ${c.bold(shortId(s.id))} ${s.title ?? '(untitled)'}`);
        if (g) console.log(c.dim(`  ${g.branch ?? 'detached'}${g.head ? ' @ ' + g.head.slice(0, 10) : ''}, ${g.dirtyFiles.length} uncommitted file(s)`));
        if (context) console.log(c.dim(`  ${context.counts.prompts} prompts, ${context.filesChanged.length} files changed, ${context.todos.filter((t) => t.status !== 'completed').length} open to-dos`));
        console.log(c.dim(`  See it with 'chronicle show ${shortId(s.id)}'.`));
      });
    });

  program
    .command('done')
    .description('Mark a session as completed (or reopen it with --undo)')
    .argument('<session>', 'session id, native id or title')
    .option('--undo', 'mark it paused again')
    .action(async (ref: string, opts: { undo?: boolean }) => {
      await withChronicle((chronicle) => {
        const s = chronicle.manager.resolve(ref);
        if (s.status === 'active') throw new CliError(`Session ${shortId(s.id)} is still running. Finish it first.`);
        const to = opts.undo ? 'paused' : 'completed';
        if (s.status === to) {
          console.log(c.dim(`Already ${to}.`));
          return;
        }
        chronicle.sessions.updateRuntime(s.id, { status: to, processId: null, terminalId: s.terminalId, activity: null, endedAt: s.endedAt });
        chronicle.events.record(s.id, 'status_changed', { from: s.status, to, by: 'user' });
        console.log(`${statusBadge(to)}  ${c.bold(shortId(s.id))} ${s.title ?? '(untitled)'}`);
      });
    });
}
