import { AmbiguousSessionError, SessionNotFoundError } from '../core/session-manager.js';
import { NotInitializedError, Chronicle } from '../core/chronicle.js';
import { c, relativeTime, shortId } from './format.js';

export class CliError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
    this.name = 'CliError';
  }
}

/**
 * Open the chronicle, refresh the registry from all adapters, run `fn`, close.
 * `sync: false` skips the refresh for commands that don't need it.
 */
export async function withChronicle<T>(fn: (chronicle: Chronicle) => Promise<T> | T, opts: { sync?: boolean } = {}): Promise<T> {
  const chronicle = Chronicle.open();
  try {
    if (opts.sync !== false) {
      const reports = await chronicle.manager.syncAll();
      for (const r of reports) for (const e of r.errors) process.stderr.write(c.yellow(`warning: [${r.agent}] ${e}\n`));
    }
    return await fn(chronicle);
  } finally {
    chronicle.close();
  }
}

/** Uniform error presentation for all commands. */
export function handleError(err: unknown): never {
  if (err instanceof AmbiguousSessionError) {
    process.stderr.write(c.red(`error: ${err.message}\n`));
    for (const s of err.candidates.slice(0, 10)) {
      process.stderr.write(
        `  ${c.bold(shortId(s.id))}  ${s.title ?? c.dim('(untitled)')}  ${c.dim(relativeTime(s.lastActivity))}\n`,
      );
    }
    process.exit(1);
  }
  if (err instanceof SessionNotFoundError || err instanceof NotInitializedError || err instanceof CliError) {
    process.stderr.write(c.red(`error: ${err.message}\n`));
    process.exit(err instanceof CliError ? err.exitCode : 1);
  }
  const e = err as Error;
  process.stderr.write(c.red(`error: ${e?.message ?? String(err)}\n`));
  if (process.env.CHRONICLE_DEBUG && e?.stack) process.stderr.write(c.dim(e.stack + '\n'));
  process.exit(1);
}
