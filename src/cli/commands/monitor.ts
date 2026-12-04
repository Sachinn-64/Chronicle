import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { Chronicle } from '../../core/chronicle.js';
import { Monitor, type MonitorEvent } from '../../core/monitor.js';
import { notify } from '../../core/notify.js';
import { chronicleHome, tildify } from '../../core/paths.js';
import { findExecutable } from '../../core/process.js';
import { CliError } from '../context.js';
import { c } from '../format.js';
import { parsePositiveInt } from '../options.js';

const LABEL = 'dev.chronicle.monitor';
const NOTIFY_KINDS = new Set<MonitorEvent['kind']>(['crash', 'conflict', 'same-branch']);

function logFile(): string {
  return path.join(chronicleHome(), 'monitor.log');
}

function plistFile(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

function unitFile(): string {
  return path.join(os.homedir(), '.config', 'systemd', 'user', 'chronicle-monitor.service');
}

/** Absolute program + args that run `chronicle monitor --quiet` without a shell. */
function daemonCommand(): string[] {
  const bin = findExecutable('chronicle');
  if (bin) return [fs.realpathSync(bin), 'monitor', '--quiet'];
  const script = fileURLToPath(new URL('../index.js', import.meta.url));
  if (!script.endsWith('.js')) throw new CliError('Build Chronicle first (npm run build) or install it with npm install -g chronicle-dev.');
  return [process.execPath, script, 'monitor', '--quiet'];
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plist(args: string[]): string {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  if (process.env.CHRONICLE_HOME) env.CHRONICLE_HOME = process.env.CHRONICLE_HOME;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(logFile())}</string>
  <key>StandardErrorPath</key><string>${xml(logFile())}</string>
</dict>
</plist>
`;
}

function systemdUnit(args: string[]): string {
  const q = (s: string) => (/[\s"\\]/.test(s) ? JSON.stringify(s) : s);
  return `[Unit]
Description=Chronicle session monitor

[Service]
ExecStart=${args.map(q).join(' ')}
Environment=PATH=${process.env.PATH ?? '/usr/bin:/bin'}
${process.env.CHRONICLE_HOME ? `Environment=CHRONICLE_HOME=${process.env.CHRONICLE_HOME}\n` : ''}Restart=on-failure
StandardOutput=append:${logFile()}
StandardError=append:${logFile()}

[Install]
WantedBy=default.target
`;
}

const uid = () => (process.getuid ? process.getuid() : 0);

function launchdLoaded(): boolean {
  try {
    execFileSync('launchctl', ['print', `gui/${uid()}/${LABEL}`], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function systemdActive(): boolean {
  try {
    execFileSync('systemctl', ['--user', 'is-active', '--quiet', 'chronicle-monitor.service'], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export function registerMonitor(program: Command): void {
  const monitor = program
    .command('monitor')
    .description('Watch sessions in the background: crash alerts, conflict warnings, archiving and indexing')
    .option('-i, --interval <seconds>', 'seconds between checks (default: monitor.interval setting)')
    .option('--once', 'run one check and exit')
    .option('--quiet', 'only log notable events (used by the background service)')
    .action(async (opts: { interval?: string; once?: boolean; quiet?: boolean }) => {
      const chronicle = Chronicle.open();
      const m = new Monitor(chronicle);
      const interval = (opts.interval ? parsePositiveInt(opts.interval, '--interval') : chronicle.config.get('monitor.interval')) * 1000;
      const notifyOn = chronicle.config.get('monitor.notify');
      const stamp = () => new Date().toLocaleTimeString();
      const log = (e: MonitorEvent) => {
        const color = e.kind === 'crash' || e.kind === 'error' ? c.red : e.kind === 'conflict' || e.kind === 'same-branch' ? c.yellow : c.dim;
        console.log(`${c.dim(stamp())} ${color(e.kind.padEnd(11))} ${e.message}`);
        if (notifyOn && NOTIFY_KINDS.has(e.kind)) notify(e.kind === 'crash' ? 'Session crashed' : 'Chronicle', e.message);
      };
      let stopping = false;
      const stop = () => {
        stopping = true;
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      if (!opts.quiet) {
        console.log(`${c.bold('Chronicle monitor')} ${c.dim(`checking every ${interval / 1000}s · Ctrl-C to stop`)}`);
      }
      try {
        do {
          try {
            const events = await m.tick();
            for (const e of events) if (!opts.quiet || e.kind !== 'indexed') log(e);
            if (!opts.quiet && !events.length && opts.once) console.log(c.dim('Nothing to report.'));
          } catch (err) {
            log({ kind: 'error', message: (err as Error).message });
          }
          if (opts.once) break;
          for (let waited = 0; waited < interval && !stopping; waited += 250) await new Promise((r) => setTimeout(r, 250));
        } while (!stopping);
      } finally {
        chronicle.close();
      }
    });

  monitor
    .command('install')
    .description('Run the monitor in the background at login (macOS launchd or Linux systemd)')
    .option('--print', 'show the service file instead of installing it')
    .action((opts: { print?: boolean }) => {
      const args = daemonCommand();
      fs.mkdirSync(chronicleHome(), { recursive: true, mode: 0o700 });
      if (process.platform === 'darwin') {
        const body = plist(args);
        if (opts.print) return void console.log(`${c.dim('# ' + tildify(plistFile()))}\n${body}`);
        fs.mkdirSync(path.dirname(plistFile()), { recursive: true });
        if (launchdLoaded()) execFileSync('launchctl', ['bootout', `gui/${uid()}/${LABEL}`], { stdio: 'ignore' });
        fs.writeFileSync(plistFile(), body);
        execFileSync('launchctl', ['bootstrap', `gui/${uid()}`, plistFile()], { stdio: ['ignore', 'ignore', 'inherit'] });
        console.log(`${c.green('✓')} Monitor installed and running. ${c.dim(`Log: ${tildify(logFile())}`)}`);
      } else if (process.platform === 'linux') {
        const body = systemdUnit(args);
        if (opts.print) return void console.log(`${c.dim('# ' + tildify(unitFile()))}\n${body}`);
        if (!findExecutable('systemctl')) {
          throw new CliError("systemd isn't available here (no 'systemctl'). Run 'chronicle monitor' in a terminal, or start it from your own init system with 'chronicle monitor --quiet'.");
        }
        fs.mkdirSync(path.dirname(unitFile()), { recursive: true });
        fs.writeFileSync(unitFile(), body);
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
        execFileSync('systemctl', ['--user', 'enable', '--now', 'chronicle-monitor.service'], { stdio: 'inherit' });
        console.log(`${c.green('✓')} Monitor installed and running. ${c.dim(`Log: ${tildify(logFile())}`)}`);
      } else {
        throw new CliError(`Background service isn't supported on ${process.platform}. Run 'chronicle monitor' in a terminal instead.`);
      }
    });

  monitor
    .command('uninstall')
    .description('Stop and remove the background monitor')
    .action(() => {
      if (process.platform === 'darwin') {
        if (launchdLoaded()) execFileSync('launchctl', ['bootout', `gui/${uid()}/${LABEL}`], { stdio: 'ignore' });
        fs.rmSync(plistFile(), { force: true });
      } else if (process.platform === 'linux') {
        if (fs.existsSync(unitFile()) && findExecutable('systemctl')) {
          execFileSync('systemctl', ['--user', 'disable', '--now', 'chronicle-monitor.service'], { stdio: 'ignore' });
          fs.rmSync(unitFile(), { force: true });
          execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
        }
      }
      console.log(`${c.green('✓')} Monitor removed.`);
    });

  monitor
    .command('status')
    .description('Is the background monitor running?')
    .action(() => {
      const running = process.platform === 'darwin' ? launchdLoaded() : process.platform === 'linux' ? systemdActive() : false;
      console.log(running ? `${c.green('●')} running in the background` : `${c.dim('○')} not running ${c.dim("(chronicle monitor install)")}`);
      if (fs.existsSync(logFile())) {
        const lines = fs.readFileSync(logFile(), 'utf8').trimEnd().split('\n').slice(-8);
        console.log(c.dim(`\nLast log lines (${tildify(logFile())}):`));
        for (const l of lines) console.log('  ' + l);
      }
    });
}

export function monitorRunning(): boolean {
  return process.platform === 'darwin' ? launchdLoaded() : process.platform === 'linux' ? systemdActive() : false;
}
