/**
 * Runs the `chronicle` binary. No `vscode` import: the binary path and options
 * are passed in, so this can be used from tests and scripts too.
 */
import { execFile } from 'node:child_process';
import * as os from 'node:os';
import {
  classifyFailure,
  cliErrorMessage,
  parseSessionDetails,
  parseSessionList,
  stripAnsi,
  type CliFailureKind,
  type Session,
  type SessionDetails,
} from './model';

export class ChronicleError extends Error {
  constructor(
    message: string,
    readonly kind: CliFailureKind,
    readonly stderr = '',
  ) {
    super(message);
    this.name = 'ChronicleError';
  }
}

export interface RunOptions {
  /** Path to the chronicle executable. "~/" is expanded. */
  binary: string;
  timeoutMs?: number;
}

export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? os.homedir() + p.slice(1) : p;
}

/**
 * Run `chronicle <args>` without a shell and return stdout.
 * Runs from the home directory so the result does not depend on the workspace.
 */
export function runChronicle(args: string[], opts: RunOptions): Promise<string> {
  const binary = expandHome(opts.binary.trim() || 'chronicle');
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        cwd: os.homedir(),
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined },
        timeout: opts.timeoutMs ?? 20_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        const kind = classifyFailure({ errno: typeof e.code === 'string' ? e.code : undefined, killed: e.killed, stderr });
        let message: string;
        switch (kind) {
          case 'missing':
            message = `Could not run '${binary}'. Install it with 'npm install -g chronicle-dev' or set chronicle.path.`;
            break;
          case 'timeout':
            message = `'chronicle ${args.join(' ')}' did not finish in time.`;
            break;
          default:
            message = cliErrorMessage(stderr) || stripAnsi(e.message);
        }
        reject(new ChronicleError(message, kind, stripAnsi(stderr)));
      },
    );
  });
}

export async function listSessions(opts: RunOptions): Promise<Session[]> {
  return parseSessionList(await runChronicle(['list', '--json'], opts));
}

export async function showSession(id: string, opts: RunOptions): Promise<SessionDetails> {
  return parseSessionDetails(await runChronicle(['show', id, '--json'], opts));
}

/** The shell command `chronicle resume --print` would run. */
export async function printResumeCommand(id: string, fork: boolean, opts: RunOptions): Promise<string> {
  const out = await runChronicle(['resume', id, '--print', ...(fork ? ['--fork'] : [])], opts);
  return out.trim();
}
