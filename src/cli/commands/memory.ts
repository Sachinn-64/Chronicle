import type { Command } from 'commander';
import type { Chronicle } from '../../core/chronicle.js';
import { MEMORY_KINDS, type Memory, type MemoryKind } from '../../storage/records.js';
import { CliError, withChronicle } from '../context.js';
import { c, relativeTime } from '../format.js';
import { matchProjects } from '../options.js';
import { plural } from '../ui.js';

const KIND_HELP = MEMORY_KINDS.join(', ');

function parseKind(k: string | undefined): MemoryKind {
  const kind = (k ?? 'note').toLowerCase();
  if (!(MEMORY_KINDS as readonly string[]).includes(kind)) throw new CliError(`Unknown kind '${k}'. Use one of: ${KIND_HELP}.`);
  return kind as MemoryKind;
}

/** --project, else the project of the current directory. */
function projectId(chronicle: Chronicle, opt: string | undefined): string {
  if (opt) {
    const ids = [...matchProjects(chronicle, opt)];
    if (ids.length > 1) throw new CliError(`'${opt}' matches ${ids.length} projects. Be more specific.`);
    return ids[0]!;
  }
  return chronicle.projectFor(process.cwd()).id;
}

function resolveMemory(chronicle: Chronicle, ref: string): Memory {
  const hits = chronicle.memories.findByPrefix(ref.toLowerCase());
  if (!hits.length) throw new CliError(`No memory matches '${ref}'.`);
  if (hits.length > 1) throw new CliError(`'${ref}' matches ${hits.length} memories. Use more of the id.`);
  return hits[0]!;
}

export function registerMemory(program: Command): void {
  const memory = program
    .command('memory')
    .alias('mem')
    .description('Project memory shared by every session and agent: decisions, conventions, known issues, notes');

  memory
    .command('add')
    .description('Remember something about this project')
    .argument('<text...>', 'what to remember')
    .option('-k, --kind <kind>', `one of ${KIND_HELP}`, 'note')
    .option('-p, --project <name>', 'project (default: the one you are in)')
    .option('-g, --global', 'applies to every project')
    .action(async (words: string[], opts: { kind?: string; project?: string; global?: boolean }) => {
      await withChronicle(
        (chronicle) => {
          const m = chronicle.memories.add({
            projectId: opts.global ? null : projectId(chronicle, opts.project),
            kind: parseKind(opts.kind),
            text: words.join(' '),
            sourceAgent: 'user',
            originMachine: chronicle.config.get('machine.id'),
          });
          const where = m.projectId ? chronicle.projects.get(m.projectId)?.name : 'all projects';
          console.log(`${c.green('✓')} Remembered ${c.yellow(m.kind)} ${c.dim(m.id.slice(0, 8))} for ${c.bold(where ?? '?')}`);
        },
        { sync: false },
      );
    });

  memory
    .command('list', { isDefault: true })
    .alias('ls')
    .description('Show project memory')
    .option('-p, --project <name>', 'project (default: the one you are in)')
    .option('-a, --all', 'every project')
    .option('-k, --kind <kind>', `only one kind: ${KIND_HELP}`)
    .option('-q, --query <words>', 'only memories containing these words')
    .option('--json', 'machine-readable output')
    .action(async (opts: { project?: string; all?: boolean; kind?: string; query?: string; json?: boolean }) => {
      await withChronicle(
        (chronicle) => {
          const pid = opts.all ? undefined : projectId(chronicle, opts.project);
          const list = chronicle.memories.list({ projectId: pid, kinds: opts.kind ? [parseKind(opts.kind)] : undefined, query: opts.query });
          if (opts.json) {
            console.log(JSON.stringify(list, null, 2));
            return;
          }
          const projects = new Map(chronicle.projects.list().map((p) => [p.id, p.name]));
          const title = pid ? projects.get(pid) : 'All projects';
          console.log(`${c.bold(title ?? '?')} ${c.dim(plural(list.length, 'memory', 'memories'))}`);
          if (!list.length) {
            console.log(c.dim(`  Nothing yet. Add one: chronicle memory add -k decision "We use WAL mode because…"`));
            return;
          }
          for (const kind of MEMORY_KINDS) {
            const group = list.filter((m) => m.kind === kind);
            if (!group.length) continue;
            console.log(`\n  ${c.yellow(kind)}`);
            for (const m of group) {
              const where = m.projectId == null ? c.dim(' (all projects)') : !pid ? c.dim(` · ${projects.get(m.projectId) ?? '?'}`) : '';
              const by = m.sourceAgent && m.sourceAgent !== 'user' ? c.dim(` · by ${m.sourceAgent}`) : '';
              console.log(`  ${c.dim(m.id.slice(0, 8))}  ${m.text}${where}${by} ${c.dim(relativeTime(m.updatedAt))}`);
            }
          }
        },
        { sync: false },
      );
    });

  memory
    .command('edit')
    .description('Change a memory')
    .argument('<id>', 'memory id (prefix)')
    .argument('[text...]', 'new text')
    .option('-k, --kind <kind>', `new kind: ${KIND_HELP}`)
    .action(async (id: string, words: string[], opts: { kind?: string }) => {
      await withChronicle(
        (chronicle) => {
          const m = resolveMemory(chronicle, id);
          chronicle.memories.update(m.id, { text: words.length ? words.join(' ') : undefined, kind: opts.kind ? parseKind(opts.kind) : undefined });
          console.log(`${c.green('✓')} Updated ${c.dim(m.id.slice(0, 8))}`);
        },
        { sync: false },
      );
    });

  memory
    .command('rm')
    .alias('forget')
    .description('Forget a memory')
    .argument('<id>', 'memory id (prefix)')
    .action(async (id: string) => {
      await withChronicle(
        (chronicle) => {
          const m = resolveMemory(chronicle, id);
          chronicle.memories.remove(m.id);
          console.log(`${c.green('✓')} Forgot ${c.dim(m.id.slice(0, 8))} ${c.dim(m.text.slice(0, 60))}`);
        },
        { sync: false },
      );
    });

  memory
    .command('export')
    .description('Print project memory as Markdown (e.g. to paste into CLAUDE.md or AGENTS.md)')
    .option('-p, --project <name>', 'project (default: the one you are in)')
    .action(async (opts: { project?: string }) => {
      await withChronicle(
        (chronicle) => {
          const pid = projectId(chronicle, opts.project);
          console.log(memoryMarkdown(chronicle.memories.list({ projectId: pid })));
        },
        { sync: false },
      );
    });
}

export function memoryMarkdown(list: Memory[]): string {
  const titles: Record<MemoryKind, string> = {
    decision: 'Decisions',
    convention: 'Conventions',
    issue: 'Known issues',
    note: 'Notes',
    todo: 'To-dos',
  };
  const out = ['## Project memory (from Chronicle)'];
  for (const kind of MEMORY_KINDS) {
    const group = list.filter((m) => m.kind === kind);
    if (!group.length) continue;
    out.push('', `### ${titles[kind]}`, '', ...group.map((m) => `- ${m.text}`));
  }
  if (out.length === 1) out.push('', '_Nothing saved yet._');
  return out.join('\n');
}
