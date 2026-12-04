import { execFile } from 'node:child_process';
import { findExecutable } from './process.js';

/** Best-effort desktop notification. Never throws. */
export function notify(title: string, message: string): void {
  try {
    if (process.platform === 'darwin') {
      const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      execFile('osascript', ['-e', `display notification ${q(message)} with title ${q(title)}`], { timeout: 10_000 }, () => {});
    } else if (process.platform === 'linux' && findExecutable('notify-send')) {
      execFile('notify-send', ['--app-name=Chronicle', title, message], { timeout: 10_000 }, () => {});
    }
  } catch {
    /* notifications are optional */
  }
}
