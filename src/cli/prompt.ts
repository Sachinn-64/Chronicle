import readline from 'node:readline';
import { CliError } from './context.js';
import { c, truncate, visibleLength } from './format.js';

export function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export interface Choice<T> {
  label: string;
  value: T;
  hint?: string;
  /** Single key that picks this choice directly. */
  key?: string;
}

/**
 * Arrow-key menu. Enter picks, Esc/q/Ctrl-C cancels (returns null).
 * Choices with `key` can also be picked by pressing that key.
 */
export async function select<T>(title: string, choices: Array<Choice<T>>, opts: { initial?: number } = {}): Promise<T | null> {
  if (!interactive()) throw new CliError('This needs an interactive terminal.');
  if (!choices.length) return null;
  let idx = Math.min(opts.initial ?? 0, choices.length - 1);
  const out = process.stdout;
  const width = (out.columns || 100) - 4;
  let drawn = 0;

  const render = () => {
    if (drawn) out.write(`\u001b[${drawn}A`);
    const lines = [c.bold(title)];
    choices.forEach((ch, i) => {
      const key = ch.key ? c.dim(`[${ch.key}] `) : '';
      const label = truncate(`${key}${ch.label}${ch.hint ? '  ' + c.dim(ch.hint) : ''}`, width);
      lines.push(i === idx ? `${c.cyan('❯')} ${c.bold(label)}` : `  ${label}`);
    });
    lines.push(c.dim('  ↑/↓ move · enter select · esc cancel'));
    for (const l of lines) out.write(`\u001b[2K${l}\n`);
    drawn = lines.length;
  };

  return new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    out.write('\u001b[?25l');
    const finish = (v: T | null) => {
      process.stdin.off('keypress', onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      out.write('\u001b[?25h');
      resolve(v);
    };
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      if ((key.ctrl && key.name === 'c') || key.name === 'escape' || str === 'q') return finish(null);
      if (key.name === 'up' || str === 'k') idx = (idx - 1 + choices.length) % choices.length;
      else if (key.name === 'down' || str === 'j') idx = (idx + 1) % choices.length;
      else if (key.name === 'return') return finish(choices[idx]!.value);
      else {
        const hit = choices.find((ch) => ch.key && ch.key === str);
        if (hit) return finish(hit.value);
      }
      render();
    };
    process.stdin.on('keypress', onKey);
    render();
  });
}

export async function confirm(question: string, def = true): Promise<boolean> {
  if (!interactive()) return def;
  const answer = await ask(`${question} ${c.dim(def ? '[Y/n]' : '[y/N]')} `);
  if (!answer.trim()) return def;
  return /^y(es)?$/i.test(answer.trim());
}

export function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (a) => {
      rl.close();
      resolve(a);
    });
  });
}

/** Read a secret without echoing it. */
export function askSecret(question: string): Promise<string> {
  if (!interactive()) throw new CliError('A passphrase is needed. Set CHRONICLE_SYNC_PASSPHRASE or run this in a terminal.');
  return new Promise((resolve) => {
    process.stdout.write(question);
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = '';
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      if (key.ctrl && key.name === 'c') {
        cleanup();
        process.stdout.write('\n');
        process.exit(130);
      }
      if (key.name === 'return') {
        cleanup();
        process.stdout.write('\n');
        resolve(value);
      } else if (key.name === 'backspace') value = value.slice(0, -1);
      else if (str && visibleLength(str) === 1) value += str;
    };
    const cleanup = () => {
      process.stdin.off('keypress', onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };
    process.stdin.on('keypress', onKey);
  });
}
