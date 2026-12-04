import { snapshot } from './checkpoint.js';
import type { Chronicle } from './chronicle.js';
import { AGENT_NAMES } from './handoff.js';
import type { Session } from './types.js';

export interface MonitorEvent {
  kind: 'crash' | 'exit' | 'started' | 'conflict' | 'same-branch' | 'indexed' | 'archived' | 'error';
  message: string;
  sessionIds?: string[];
}

/** Most sessions indexed per tick, so one tick never takes long. */
const INDEX_PER_TICK = 15;

/**
 * One pass of the background assistant: refresh the registry, notice crashes,
 * warn when two running sessions edit the same files, and keep the search
 * index and archive warm. It only reports; it never acts on a session.
 */
export class Monitor {
  /** Warnings already raised, so each is shown once. */
  private seen = new Set<string>();

  constructor(private readonly chronicle: Chronicle) {}

  async tick(): Promise<MonitorEvent[]> {
    const c = this.chronicle;
    const out: MonitorEvent[] = [];
    const reports = await c.manager.syncAll();

    for (const r of reports) {
      for (const e of r.errors) out.push({ kind: 'error', message: `[${r.agent}] ${e}` });
      if (r.archived) out.push({ kind: 'archived', message: `archived ${r.archived} transcript(s) from ${r.agent}` });
      for (const t of r.transitions) {
        const s = c.sessions.get(t.sessionId);
        if (!s) continue;
        const label = `${AGENT_NAMES[s.agent]} · ${s.title ?? '(untitled)'}`;
        if (t.to === 'interrupted') {
          const ctx = await c.context.get(s).catch(() => null);
          c.checkpoints.add(s.id, 'crash', snapshot(s, ctx, 'state when the crash was detected'));
          out.push({ kind: 'crash', message: `${label} stopped unexpectedly. Run 'chronicle recover' to bring it back.`, sessionIds: [s.id] });
        } else if (t.from === 'active') {
          out.push({ kind: 'exit', message: `${label} exited.`, sessionIds: [s.id] });
        } else if (t.to === 'active') {
          out.push({ kind: 'started', message: `${label} is running${s.terminalId ? ' in ' + s.terminalId : ''}.`, sessionIds: [s.id] });
        }
      }
    }

    out.push(...(await this.conflicts()));

    // Keep search fast: index a few changed sessions each tick.
    const stale = c.sessions.list().filter((s) => s.status !== 'active');
    let indexed = 0;
    for (const s of stale) {
      if (indexed >= INDEX_PER_TICK) break;
      if (await c.context.refresh(s).catch(() => false)) indexed++;
    }
    if (indexed) out.push({ kind: 'indexed', message: `indexed ${indexed} session(s) for search` });
    return out;
  }

  /** Running sessions in the same project that touch the same files, or share a branch. */
  private async conflicts(): Promise<MonitorEvent[]> {
    const c = this.chronicle;
    const out: MonitorEvent[] = [];
    const active = c.sessions.list({ statuses: ['active'] });
    const byProject = new Map<string, Session[]>();
    for (const s of active) {
      if (!s.projectId) continue;
      byProject.set(s.projectId, [...(byProject.get(s.projectId) ?? []), s]);
    }
    for (const [pid, group] of byProject) {
      if (group.length < 2) continue;
      const project = c.projects.get(pid)?.name ?? '?';
      const files = new Map<string, Set<string>>();
      for (const s of group) {
        const ctx = await c.context.get(s).catch(() => null);
        files.set(s.id, new Set(ctx?.filesChanged ?? []));
      }
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i]!;
          const b = group[j]!;
          const shared = [...files.get(a.id)!].filter((f) => files.get(b.id)!.has(f) && sameDir(a, b));
          const pair = [a.id, b.id].sort().join(':');
          if (shared.length) {
            const key = `conflict:${pair}:${shared.sort().join(',')}`;
            if (!this.seen.has(key)) {
              this.seen.add(key);
              out.push({
                kind: 'conflict',
                message: `Two running sessions in ${project} are editing the same files: ${shared.slice(0, 3).join(', ')}${shared.length > 3 ? ` (+${shared.length - 3})` : ''}`,
                sessionIds: [a.id, b.id],
              });
            }
          } else if (a.gitBranch && a.gitBranch === b.gitBranch && a.workingDirectory === b.workingDirectory) {
            const key = `branch:${pair}`;
            if (!this.seen.has(key)) {
              this.seen.add(key);
              out.push({
                kind: 'same-branch',
                message: `Two running sessions share ${project} on branch ${a.gitBranch} in the same checkout.`,
                sessionIds: [a.id, b.id],
              });
            }
          }
        }
      }
    }
    return out;
  }
}

/** Relative file names only collide when both sessions work in the same checkout. */
function sameDir(a: Session, b: Session): boolean {
  return a.workingDirectory === b.workingDirectory;
}
