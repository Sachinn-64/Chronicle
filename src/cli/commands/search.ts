import type { Command } from 'commander';
import type { Session } from '../../core/types.js';
import { withChronicle } from '../context.js';
import { c, relativeTime } from '../format.js';
import { matchProjects, parseAgentOption, parsePositiveInt } from '../options.js';
import { highlight, plural, progress, sessionLine } from '../ui.js';

interface SearchOptions {
  project?: string;
  agent?: string;
  limit?: string;
  json?: boolean;
}

export function registerSearch(program: Command): void {
  program
    .command('search')
    .description('Search every conversation and your project memory')
    .argument('<query...>', 'words to find (all must match; the last one can be a prefix)')
    .option('-p, --project <name>', 'only sessions in this project (name or path substring)')
    .option('-a, --agent <agent>', 'only sessions of this agent (claude or codex)')
    .option('-n, --limit <n>', 'maximum sessions to show', '10')
    .option('--json', 'machine-readable output')
    .action(async (words: string[], opts: SearchOptions) => {
      await withChronicle(async (chronicle) => {
        const query = words.join(' ');
        const limit = parsePositiveInt(opts.limit ?? '10', '--limit');
        const projectIds = opts.project ? [...matchProjects(chronicle, opts.project)] : undefined;
        let sessions = chronicle.sessions.list({ agent: parseAgentOption(opts.agent) });
        if (projectIds) sessions = sessions.filter((s) => s.projectId && projectIds.includes(s.projectId));

        // Index anything new or changed since the last search.
        const bar = opts.json ? null : progress('Indexing conversations');
        await chronicle.context.refreshAll(sessions, (done, total) => bar?.update(done, total));
        bar?.stop();

        const hits = chronicle.contexts.search(query, { sessionIds: sessions.map((s) => s.id), limit: 400 });
        const byId = new Map(sessions.map((s) => [s.id, s]));
        const grouped = new Map<string, { session: Session; hits: typeof hits }>();
        for (const h of hits) {
          const s = byId.get(h.sessionId);
          if (!s) continue;
          const g = grouped.get(s.id) ?? { session: s, hits: [] };
          g.hits.push(h);
          grouped.set(s.id, g);
        }
        const results = [...grouped.values()].slice(0, limit);
        const projectFilter = projectIds ? projectIds : undefined;
        const memories = chronicle.memories
          .list({ query, limit: 20 })
          .filter((m) => !projectFilter || m.projectId == null || projectFilter.includes(m.projectId));

        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                query,
                sessions: results.map((r) => ({
                  session: { id: r.session.id, agent: r.session.agent, title: r.session.title, status: r.session.status, workingDirectory: r.session.workingDirectory },
                  matches: r.hits.length,
                  snippets: r.hits.slice(0, 3).map((h) => ({ role: h.role, at: h.at, text: h.snippet.replace(/[\u0001\u0002]/g, '') })),
                })),
                memories,
              },
              null,
              2,
            ),
          );
          return;
        }

        if (!results.length && !memories.length) {
          console.log(c.dim(`Nothing found for "${query}".`));
          return;
        }
        const projects = new Map(chronicle.projects.list().map((p) => [p.id, p.name]));
        if (memories.length) {
          console.log(c.bold(`Project memory`) + c.dim(`  ${plural(memories.length, 'match', 'matches')}`));
          for (const m of memories.slice(0, 5)) {
            console.log(`  ${c.yellow(m.kind.padEnd(10))} ${highlightWords(m.text, query)} ${c.dim(m.projectId ? '· ' + (projects.get(m.projectId) ?? '') : '· all projects')}`);
          }
          console.log();
        }
        for (const r of results) {
          console.log(sessionLine(r.session, { project: projects.get(r.session.projectId ?? '') }));
          for (const h of r.hits.slice(0, 3)) {
            const who = h.role === 'user' ? c.cyan('you') : c.magenta(r.session.agent === 'codex' ? 'codex' : 'claude');
            console.log(`  ${who.padEnd(6)} ${highlight(h.snippet)} ${c.dim(relativeTime(h.at))}`);
          }
          if (r.hits.length > 3) console.log(c.dim(`         … ${r.hits.length - 3} more matches`));
          console.log();
        }
        if (grouped.size > results.length) console.log(c.dim(`${grouped.size - results.length} more sessions match. Use -n to see more.`));
        else console.log(c.dim(`Resume one with 'chronicle resume <id>'.`));
      });
    });
}

function highlightWords(text: string, query: string): string {
  let out = text.replace(/\s+/g, ' ');
  for (const w of query.split(/\s+/).filter(Boolean)) {
    const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    out = out.replace(re, (m) => c.bold(c.yellow(m)));
  }
  return out;
}
