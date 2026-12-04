import type { SessionContext } from '../core/context-engine.js';
import type { Session } from '../core/types.js';
import { c, relativeTime, shortId, statusBadge, truncate, visibleLength } from './format.js';

/** Usable output width. */
export function termWidth(): number {
  const cols = process.stdout.columns || 100;
  return Math.max(60, Math.min(cols, 140));
}

export function plural(n: number, word: string, many = word + 's'): string {
  return `${n} ${n === 1 ? word : many}`;
}

/** Section heading: "◆ Title  note". */
export function section(title: string, note?: string): string {
  return `\n${c.cyan('◆')} ${c.bold(title)}${note ? '  ' + c.dim(note) : ''}`;
}

/** Aligned "key  value" line, indented. */
export function field(key: string, value: string, width = 12): string {
  return `  ${c.dim(key.padEnd(width))} ${value}`;
}

/** Word-wrap plain text to `width` columns. */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if (!line) line = word;
      else if (visibleLength(line) + 1 + visibleLength(word) <= width) line += ' ' + word;
      else {
        out.push(line);
        line = word;
      }
      while (visibleLength(line) > width) {
        out.push(line.slice(0, width));
        line = line.slice(width);
      }
    }
    out.push(line);
  }
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

/** Text quoted with a bar, wrapped, at most `maxLines` lines. */
export function quote(text: string, opts: { indent?: number; maxLines?: number } = {}): string {
  const indent = ' '.repeat(opts.indent ?? 2);
  const lines = wrapText(text, termWidth() - (opts.indent ?? 2) - 4);
  const max = opts.maxLines ?? 6;
  const shown = lines.slice(0, max);
  if (lines.length > max) shown.push(c.dim('…'));
  return shown.map((l) => `${indent}${c.dim('│')} ${l}`).join('\n');
}

/** Rounded box around lines, with an optional title in the top border. */
export function box(lines: string[], title?: string): string {
  const inner = Math.min(termWidth() - 4, Math.max(visibleLength(title ?? '') + 2, ...lines.map(visibleLength)));
  const fit = (l: string) => (visibleLength(l) > inner ? truncate(l, inner) : l);
  const top = title
    ? c.dim('╭─ ') + c.bold(title) + c.dim(' ' + '─'.repeat(Math.max(0, inner - visibleLength(title) - 1)) + '╮')
    : c.dim('╭' + '─'.repeat(inner + 2) + '╮');
  const body = lines.map((l) => {
    const f = fit(l);
    return c.dim('│ ') + f + ' '.repeat(inner - visibleLength(f)) + c.dim(' │');
  });
  return [top, ...body, c.dim('╰' + '─'.repeat(inner + 2) + '╯')].join('\n');
}

/** Highlight search matches marked with \u0001 … \u0002. */
export function highlight(snippet: string): string {
  return snippet
    .replace(/\s+/g, ' ')
    .replace(/\u0001([^\u0002]*)\u0002/g, (_, m: string) => c.bold(c.yellow(m)));
}

/** One-line session label: "26dcc804  Claude  title  ● active". */
export function sessionLine(s: Session, opts: { project?: string | null; width?: number } = {}): string {
  const title = s.title ? truncate(s.title, opts.width ?? 50) : c.dim('(untitled)');
  const agent = s.agent === 'codex' ? c.cyan('Codex ') : c.magenta('Claude');
  const proj = opts.project ? c.dim(` · ${opts.project}`) : '';
  return `${c.bold(shortId(s.id))}  ${agent}  ${title}${proj}  ${statusBadge(s.status, s.activity)}  ${c.dim(relativeTime(s.lastActivity))}`;
}

/** The "what was this and where did it stop" block used by show, recover and the TUI. */
export function contextLines(ctx: SessionContext, opts: { files?: number; commands?: number } = {}): string[] {
  const out: string[] = [];
  if (ctx.objective) {
    out.push(c.dim('  Started with'));
    out.push(quote(ctx.objective, { maxLines: 3 }));
  }
  const last = ctx.recentPrompts.at(-1);
  if (last && ctx.counts.prompts > 1) {
    out.push(c.dim(`  Last prompt ${last.at ? '(' + relativeTime(last.at) + ')' : ''}`));
    out.push(quote(last.text, { maxLines: 3 }));
  }
  if (ctx.lastReply) {
    out.push(c.dim(`  Where it stopped ${ctx.lastReply.at ? '(' + relativeTime(ctx.lastReply.at) + ')' : ''}`));
    out.push(quote(ctx.lastReply.text, { maxLines: 5 }));
  }
  const open = ctx.todos.filter((t) => t.status !== 'completed');
  if (ctx.todos.length) {
    out.push(c.dim(`  To-dos  ${ctx.todos.length - open.length}/${ctx.todos.length} done`));
    for (const t of ctx.todos.slice(0, 10)) {
      const mark = t.status === 'completed' ? c.green('✓') : t.status === 'in_progress' ? c.yellow('▸') : c.dim('○');
      out.push(`    ${mark} ${t.status === 'completed' ? c.dim(t.content) : t.content}`);
    }
  }
  const nFiles = opts.files ?? 8;
  if (ctx.filesChanged.length && nFiles > 0) {
    out.push(c.dim(`  Files changed  ${ctx.filesChanged.length}`));
    for (const f of ctx.filesChanged.slice(0, nFiles)) out.push(`    ${f}`);
    if (ctx.filesChanged.length > nFiles) out.push(c.dim(`    … ${ctx.filesChanged.length - nFiles} more`));
  }
  const nCmds = opts.commands ?? 4;
  if (ctx.commands.length && nCmds > 0) {
    out.push(c.dim('  Recent commands'));
    for (const cmd of ctx.commands.slice(-nCmds)) out.push(`    ${c.dim('$')} ${truncate(cmd.split('\n')[0]!, termWidth() - 8)}`);
  }
  return out;
}

/** Spinner with a counter on stderr. No-op when stderr isn't a terminal. */
export function progress(label: string): { update(done: number, total: number): void; stop(final?: string): void } {
  const tty = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  let text = label;
  const draw = () => tty && process.stderr.write(`\r\u001b[2K${c.cyan(frames[i++ % frames.length]!)} ${text}`);
  const timer = tty ? setInterval(draw, 80) : null;
  draw();
  return {
    update(done, total) {
      text = `${label} ${c.dim(`${done}/${total}`)}`;
    },
    stop(final) {
      if (timer) clearInterval(timer);
      if (tty) process.stderr.write('\r\u001b[2K');
      if (final) process.stderr.write(final + '\n');
    },
  };
}
