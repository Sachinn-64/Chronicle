import type { Chronicle } from '../core/chronicle.js';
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

/** Project ids whose name or path contains `needle` (case-insensitive). */
export function matchProjects(chronicle: Chronicle, needle: string): Set<string> {
  const n = needle.toLowerCase();
  const matched = chronicle.projects
    .list()
    .filter((p) => p.name.toLowerCase().includes(n) || p.repositoryPath.toLowerCase().includes(n));
  if (!matched.length) throw new CliError(`No project matches '${needle}'. See 'chronicle projects'.`);
  return new Set(matched.map((p) => p.id));
}
