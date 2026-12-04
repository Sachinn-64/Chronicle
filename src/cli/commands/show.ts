import fs from 'node:fs';
import type { Command } from 'commander';
import { hasArchive } from '../../core/archive.js';
import type { CheckpointState } from '../../core/checkpoint.js';
import { gitStatus } from '../../core/git.js';
import { tildify } from '../../core/paths.js';
import { shellLine } from '../../core/terminal.js';
import { withChronicle } from '../context.js';
import { agentLabel, c, relativeTime, shortId, statusBadge } from '../format.js';
import { contextLines, field, section } from '../ui.js';

export function registerShow(program: Command): void {
  program
    .command('show')
    .description('Show what a session was doing, where it stopped, repo state and history')
    .argument('<session>', 'session id (prefix), native id, or part of the title')
    .option('--json', 'machine-readable output')
    .action(async (ref: string, opts: { json?: boolean }) => {
      await withChronicle(async (chronicle) => {
        const s = chronicle.manager.resolve(ref);
        const project = s.projectId ? chronicle.projects.get(s.projectId) : null;
        const events = chronicle.events.forSession(s.id, 15);
        const git = gitStatus(s.workingDirectory);
        const adapter = chronicle.adapters.get(s.agent);
        const context = await chronicle.context.get(s).catch(() => null);
        const checkpoints = chronicle.checkpoints.forSession<CheckpointState>(s.id, 5);
        const memories = s.projectId ? chronicle.memories.list({ projectId: s.projectId, limit: 8 }) : [];

        if (opts.json) {
          console.log(JSON.stringify({ session: s, project, git, context, checkpoints, memories, events }, null, 2));
          return;
        }

        console.log(`${c.bold(s.title ?? '(untitled)')}  ${statusBadge(s.status, s.activity)}`);
        console.log(field('id', `${s.id} ${c.dim('· native ' + s.nativeSessionId)}`));
        console.log(field('agent', agentLabel(s.agent)));
        if (s.status === 'active') console.log(field('process', `pid ${s.processId}${s.terminalId ? ` on ${s.terminalId}` : ''}`));
        else if (s.terminalId) console.log(field('last tty', s.terminalId));
        console.log(field('project', project ? `${project.name} ${c.dim(tildify(project.repositoryPath))}` : '—'));
        console.log(field('directory', tildify(s.workingDirectory) + (fs.existsSync(s.workingDirectory) ? '' : c.red(' (missing)'))));
        console.log(field('branch', s.gitBranch ?? '—'));
        console.log(field('prompts', String(s.messageCount)));
        console.log(field('started', s.startedAt ? `${new Date(s.startedAt).toLocaleString()} ${c.dim(`(${relativeTime(s.startedAt)})`)}` : '—'));
        console.log(field('last active', s.lastActivity ? `${new Date(s.lastActivity).toLocaleString()} ${c.dim(`(${relativeTime(s.lastActivity)})`)}` : '—'));
        const transcriptMissing = s.transcriptPath && !fs.existsSync(s.transcriptPath);
        console.log(
          field(
            'transcript',
            s.transcriptPath
              ? tildify(s.transcriptPath) + (transcriptMissing ? (hasArchive(s) ? c.yellow(' (deleted; archived copy kept)') : c.red(' (deleted)')) : '')
              : c.dim('none yet'),
          ),
        );
        if (s.archivePath && !transcriptMissing) console.log(field('archived', c.dim(`${tildify(s.archivePath)} (${relativeTime(s.archivedAt)})`)));

        if (context) {
          console.log(section('Context', `${context.counts.prompts} prompts · ${context.counts.toolCalls} tool calls`));
          for (const l of contextLines(context, { files: 10, commands: 5 })) console.log(l);
        }

        if (memories.length) {
          console.log(section('Project memory', `chronicle memory list -p ${project?.name ?? ''}`.trim()));
          for (const m of memories) console.log(`  ${c.yellow(m.kind.padEnd(10))} ${m.text}${m.projectId ? '' : c.dim('  (all projects)')}`);
        }

        if (checkpoints.length) {
          console.log(section('Checkpoints'));
          for (const cp of checkpoints) {
            const st = cp.state;
            const g = st.git ? `${st.git.branch ?? 'detached'}${st.git.head ? '@' + st.git.head.slice(0, 7) : ''}, ${st.git.dirtyFiles.length} dirty` : 'no git';
            console.log(`  ${c.dim(new Date(cp.createdAt).toLocaleString().padEnd(22))} ${cp.type.padEnd(14)} ${c.dim(g)}${st.note ? '  ' + st.note : ''}`);
          }
        }

        if (git) {
          console.log(section('Repository', 'current state'));
          console.log(field('branch', `${git.branch ?? '(detached)'}${git.head ? c.dim(' @ ' + git.head.slice(0, 10)) : ''}`));
          if (git.ahead || git.behind) console.log(field('upstream', `${git.ahead} ahead, ${git.behind} behind`));
          console.log(
            field(
              'changes',
              `${git.staged} staged, ${git.modified} modified, ${git.untracked} untracked` + (git.conflicted ? c.red(`, ${git.conflicted} conflicted`) : ''),
            ),
          );
          for (const f of git.files.slice(0, 10)) console.log(`    ${c.dim(f.code)} ${f.path}`);
          if (git.files.length > 10) console.log(c.dim(`    … ${git.files.length - 10} more`));
        }

        if (events.length) {
          console.log(section('History'));
          for (const e of events) {
            const detail = e.type === 'status_changed' && e.data ? `${e.data.from} → ${e.data.to}` : e.data ? JSON.stringify(e.data) : '';
            console.log(`  ${c.dim(new Date(e.createdAt).toLocaleString().padEnd(22))} ${e.type.padEnd(15)} ${c.dim(detail)}`);
          }
        }

        if (adapter?.capabilities.resumeNative && s.transcriptPath) {
          const cmd = adapter.resumeCommand(s);
          console.log(section('Next'));
          console.log(`  chronicle resume ${shortId(s.id)}${s.status === 'active' ? ' --fork' : ''}`);
          const other = s.agent === 'codex' ? 'claude' : 'codex';
          console.log(`  chronicle handoff ${shortId(s.id)} --to ${other}`);
          console.log(c.dim(`  # or: ${shellLine(cmd)}`));
        }
      });
    });
}
