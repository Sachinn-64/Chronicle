import { execFileSync, spawn } from 'node:child_process';
import type { ResumeCommand } from '../adapters/types.js';
import type { Config } from './config.js';
import { findExecutable } from './process.js';

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `cd <dir> && <command…>` as one shell line. */
export function shellLine(cmd: ResumeCommand): string {
  return `cd ${shellQuote(cmd.cwd)} && ${[cmd.command, ...cmd.args].map(shellQuote).join(' ')}`;
}

type App = Exclude<Config['terminal.app'], 'auto'> | 'linux';

/** Which terminal to open: the configured one, else the one we're running in. */
export function pickTerminal(setting: Config['terminal.app'], env: NodeJS.ProcessEnv = process.env, platform = process.platform): App | null {
  if (setting !== 'auto') return setting;
  if (platform === 'darwin') {
    if (env.TERM_PROGRAM === 'iTerm.app') return 'iTerm';
    if (env.TERM_PROGRAM === 'WezTerm') return 'WezTerm';
    if (env.TERM === 'xterm-kitty') return 'kitty';
    return 'Terminal';
  }
  if (platform === 'linux') {
    if (env.TERM_PROGRAM === 'WezTerm') return 'WezTerm';
    if (env.TERM === 'xterm-kitty') return 'kitty';
    return 'linux';
  }
  return null;
}

const appleString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** The program and arguments that open `line` in a new window of `app`. */
export function newWindowInvocation(app: App, line: string, cwd: string): { command: string; args: string[] } | null {
  const shell = process.env.SHELL || '/bin/zsh';
  switch (app) {
    case 'Terminal':
      return {
        command: 'osascript',
        args: ['-e', `tell application "Terminal" to do script ${appleString(line)}`, '-e', 'tell application "Terminal" to activate'],
      };
    case 'iTerm':
      return {
        command: 'osascript',
        args: [
          '-e',
          'tell application "iTerm" to create window with default profile',
          '-e',
          `tell application "iTerm" to tell current session of current window to write text ${appleString(line)}`,
          '-e',
          'tell application "iTerm" to activate',
        ],
      };
    case 'WezTerm':
      return { command: 'wezterm', args: ['start', '--cwd', cwd, '--', shell, '-lc', `${line}; exec ${shell}`] };
    case 'kitty':
      return { command: 'kitty', args: ['--directory', cwd, shell, '-lc', `${line}; exec ${shell}`] };
    case 'linux':
      if (findExecutable('gnome-terminal')) {
        return { command: 'gnome-terminal', args: [`--working-directory=${cwd}`, '--', shell, '-lc', `${line}; exec ${shell}`] };
      }
      if (findExecutable('konsole')) return { command: 'konsole', args: ['--workdir', cwd, '-e', shell, '-lc', `${line}; exec ${shell}`] };
      if (findExecutable('x-terminal-emulator')) return { command: 'x-terminal-emulator', args: ['-e', shell, '-lc', `${line}; exec ${shell}`] };
      if (findExecutable('xterm')) return { command: 'xterm', args: ['-e', shell, '-lc', `${line}; exec ${shell}`] };
      return null;
  }
}

/** Open the command in a new terminal window. Throws if no terminal is available. */
export function openInNewWindow(cmd: ResumeCommand, setting: Config['terminal.app']): string {
  const app = pickTerminal(setting);
  const inv = app && newWindowInvocation(app, shellLine(cmd), cmd.cwd);
  if (!app) throw new Error(`Opening a new terminal window isn't supported on ${process.platform}. Run it without -w.`);
  if (!inv) {
    throw new Error(
      app === 'linux'
        ? "No terminal found to open a new window (looked for gnome-terminal, konsole, x-terminal-emulator and xterm). Run it without -w, or set 'chronicle config set terminal.app WezTerm' or 'kitty'."
        : `Can't open a ${app} window.`,
    );
  }
  if (inv.command === 'osascript') {
    execFileSync(inv.command, inv.args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 });
  } else {
    spawn(inv.command, inv.args, { detached: true, stdio: 'ignore' }).unref();
  }
  return app === 'linux' ? inv.command : app;
}
