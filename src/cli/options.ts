import path from 'node:path';
import type { Chronicle } from '../core/chronicle.js';
import { parseAgent } from '../core/handoff.js';
import type { AgentId, Session } from '../core/types.js';
import { CliError } from './context.js';

const UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** Parse a duration like `30m`, `12h`, `7d` or `2w` into milliseconds. */
export function parseDuration(input: string): number {
  const m = /^\s*(\d+)\s*([mhdw])\s*$/i.exec(input);
  if (!m || Number(m[1]) <= 0) {
    throw new CliError(`Invalid duration '${input}'. Use a number and a unit, e.g. 30m, 12h, 7d, 2w.`);
  }
  return Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!;
}

/** Parse a positive whole number option such as --limit or --days. */
export function parsePositiveInt(input: string, name: string): number {
  const n = Number(input);
  if (!Number.isInteger(n) || n < 1) throw new CliError(`${name} must be a whole number of 1 or more, got '${input}'.`);
  return n;
}

/** Parse an --agent filter: claude / claude-code / codex. */
export function parseAgentOption(input: string | undefined): AgentId | undefined {
  if (input === undefined) return undefined;
  const agent = parseAgent(input);
  if (!agent) throw new CliError(`Unknown agent '${input}'. Use claude or codex.`);
  return agent;
}

/** Project ids whose name or path contains `needle` (case-insensitive). */
export function matchProjects(chronicle: Chronicle, needle: string): Set<string> {
  const n = needle.toLowerCase();
  const matched = chronicle.projects
    .list()
    .filter((p) => p.name.toLowerCase().includes(n) || p.repositoryPath.toLowerCase().includes(n));
  if (!matched.length) throw new CliError(`No project matches '${needle}'. See 'chronicle projects'.`);
  return new Set(matched.map((p) => p.id));
}

/**
 * The session the user most likely means when they don't name one: a running
 * session in this directory, else in this project, most recent first.
 */
export function currentSession(chronicle: Chronicle, cwd: string = process.cwd()): Session {
  const here = path.resolve(cwd);
  const running = chronicle.sessions.list({ statuses: ['active'] });
  const inside = (dir: string) => here === dir || here.startsWith(dir + path.sep);
  const exact = running.filter((s) => s.workingDirectory === here);
  if (exact.length) return exact[0]!;
  const sameProject = running.filter((s) => {
    const p = s.projectId ? chronicle.projects.get(s.projectId) : null;
    return inside(s.workingDirectory) || (p && inside(p.repositoryPath));
  });
  if (sameProject.length) return sameProject[0]!;
  throw new CliError("No running session in this directory. Pass a session id (see 'chronicle status').");
}

/** Resolve an explicit reference, or fall back to the current session. */
export function sessionOrCurrent(chronicle: Chronicle, ref: string | undefined): Session {
  return ref ? chronicle.manager.resolve(ref) : currentSession(chronicle);
}
