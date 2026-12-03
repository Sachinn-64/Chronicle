import fs from 'node:fs';
import type { Command } from 'commander';
import { gitStatus } from '../../core/git.js';
import { tildify } from '../../core/paths.js';
import { withChronicle } from '../context.js';
import { agentLabel, c, relativeTime, statusBadge } from '../format.js';
import { shellQuote } from './resume.js';

export function registerShow(program: Command): void {
  program
    .command('show')
    .description('Show details, repository state and history for one session')
    .argument('<session>', 'session id (prefix), native id, or part of the title')
    .option('--json', 'machine-readable output')
    .action(async (ref: string, opts: { json?: boolean }) => {
      await withChronicle((chronicle) => {
        const s = chronicle.manager.resolve(ref);
        const project = s.projectId ? chronicle.projects.get(s.projectId) : null;
        const events = chronicle.events.forSession(s.id, 15);
        const git = gitStatus(s.workingDirectory);
        const adapter = chronicle.adapters.get(s.agent);

        if (opts.json) {
          console.log(JSON.stringify({ session: s, project, git, events }, null, 2));
          return;
        }

        const field = (k: string, v: string) => console.log(`  ${c.dim(k.padEnd(12))} ${v}`);
        console.log(c.bold(s.title ?? '(untitled)'));
        field('id', s.id);
        field('native id', s.nativeSessionId);
        field('agent', agentLabel(s.agent));
        field('status', statusBadge(s.status, s.activity));
        if (s.status === 'active') field('process', `pid ${s.processId}${s.terminalId ? ` on ${s.terminalId}` : ''}`);
        else if (s.terminalId) field('last tty', s.terminalId);
        field('project', project ? `${project.name} ${c.dim(tildify(project.repositoryPath))}` : '—');
        field('directory', tildify(s.workingDirectory) + (fs.existsSync(s.workingDirectory) ? '' : c.red(' (missing)')));
        field('branch', s.gitBranch ?? '—');
        field('prompts', String(s.messageCount));
        field('started', s.startedAt ? `${new Date(s.startedAt).toLocaleString()} ${c.dim(`(${relativeTime(s.startedAt)})`)}` : '—');
        field('last active', s.lastActivity ? `${new Date(s.lastActivity).toLocaleString()} ${c.dim(`(${relativeTime(s.lastActivity)})`)}` : '—');
        field('transcript', s.transcriptPath ? tildify(s.transcriptPath) : c.dim('none yet'));

        if (git) {
          console.log(`\n${c.bold('Repository')} ${c.dim('(current state)')}`);
          field('branch', `${git.branch ?? '(detached)'}${git.head ? c.dim(' @ ' + git.head.slice(0, 10)) : ''}`);
          if (git.ahead || git.behind) field('upstream', `${git.ahead} ahead, ${git.behind} behind`);
          field(
            'changes',
            `${git.staged} staged, ${git.modified} modified, ${git.untracked} untracked` +
              (git.conflicted ? c.red(`, ${git.conflicted} conflicted`) : ''),
          );
          for (const f of git.files.slice(0, 10)) console.log(`    ${c.dim(f.code)} ${f.path}`);
          if (git.files.length > 10) console.log(c.dim(`    … ${git.files.length - 10} more`));
        }

        if (events.length) {
          console.log(`\n${c.bold('History')}`);
          for (const e of events) {
            const detail =
              e.type === 'status_changed' && e.data ? `${e.data.from} → ${e.data.to}` : e.data ? JSON.stringify(e.data) : '';
            console.log(`  ${c.dim(new Date(e.createdAt).toLocaleString().padEnd(22))} ${e.type.padEnd(15)} ${c.dim(detail)}`);
          }
        }

        if (adapter?.capabilities.resumeNative && s.transcriptPath) {
          const cmd = adapter.resumeCommand(s);
          console.log(`\n${c.bold('Resume')}`);
          console.log(`  chronicle resume ${s.id.slice(0, 8)}`);
          console.log(c.dim(`  # or: cd ${shellQuote(cmd.cwd)} && ${[cmd.command, ...cmd.args].map(shellQuote).join(' ')}`));
        }
      });
    });
}
