import os from 'node:os';
import path from 'node:path';

/**
 * Root directory for Chronicle data. Override with CHRONICLE_HOME
 * (used by tests and for running isolated instances).
 */
export function chronicleHome(): string {
  const override = process.env.CHRONICLE_HOME;
  if (override && override.trim() !== '') return path.resolve(override);
  return path.join(os.homedir(), '.chronicle');
}

export function databasePath(home = chronicleHome()): string {
  return path.join(home, 'chronicle.db');
}

export function configPath(home = chronicleHome()): string {
  return path.join(home, 'config.json');
}

/** Replace the user's home directory prefix with `~` for display. */
export function tildify(p: string): string {
  const home = os.homedir();
  if (p === home) return '~';
  if (p.startsWith(home + path.sep)) return '~' + p.slice(home.length);
  return p;
}
