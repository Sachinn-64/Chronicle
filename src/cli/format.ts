import type { SessionStatus } from '../core/types.js';

const useColor = (): boolean =>
  !process.env.NO_COLOR && (process.env.FORCE_COLOR != null || Boolean(process.stdout.isTTY));

const wrap = (open: number, close: number) => (s: string) =>
  useColor() ? `\u001b[${open}m${s}\u001b[${close}m` : s;

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
};

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*m/g;
export const visibleLength = (s: string): number => [...s.replace(ANSI_RE, '')].length;

export function shortId(id: string): string {
  return id.slice(0, 8);
}

const STATUS_STYLE: Record<SessionStatus, { icon: string; color: (s: string) => string }> = {
  active: { icon: '●', color: c.green },
  paused: { icon: '○', color: c.gray },
  interrupted: { icon: '!', color: c.red },
  recoverable: { icon: '↺', color: c.yellow },
  completed: { icon: '✓', color: c.blue },
  unknown: { icon: '?', color: c.dim },
};

export function statusBadge(status: SessionStatus, activity?: string | null): string {
  const st = STATUS_STYLE[status];
  const label = status === 'active' && activity ? `${status} (${activity})` : status;
  return st.color(`${st.icon} ${label}`);
}

export function agentLabel(agent: string): string {
  switch (agent) {
    case 'claude-code':
      return c.magenta('Claude');
    case 'codex':
      return c.cyan('Codex');
    case 'cursor':
      return c.blue('Cursor');
    default:
      return agent;
  }
}

export function relativeTime(ts: number | null, now = Date.now()): string {
  if (ts == null) return '—';
  const diff = now - ts;
  const abs = Math.abs(diff);
  const units: Array<[number, string]> = [
    [365 * 86_400_000, 'y'],
    [30 * 86_400_000, 'mo'],
    [7 * 86_400_000, 'w'],
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
  ];
  for (const [ms, label] of units) {
    if (abs >= ms) return `${Math.floor(abs / ms)}${label} ${diff >= 0 ? 'ago' : 'from now'}`;
  }
  return 'just now';
}

export function truncate(s: string, n: number): string {
  if (visibleLength(s) <= n) return s;
  return [...s].slice(0, Math.max(0, n - 1)).join('') + '…';
}

/** Render rows as an aligned table. Cells may contain ANSI colour codes. */
export function table(headers: string[], rows: string[][], opts: { indent?: number } = {}): string {
  const widths = headers.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ''))));
  const pad = ' '.repeat(opts.indent ?? 0);
  const line = (cells: string[]) =>
    pad +
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell + ' '.repeat(widths[i]! - visibleLength(cell))))
      .join('  ')
      .trimEnd();
  return [line(headers.map((h) => c.dim(h))), ...rows.map(line)].join('\n');
}
