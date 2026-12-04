import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { Chronicle } from '../../core/chronicle.js';
import { tildify } from '../../core/paths.js';
import { findExecutable } from '../../core/process.js';
import { serve } from '../../mcp/protocol.js';
import { ChronicleTools, INSTRUCTIONS, TOOLS } from '../../mcp/tools.js';
import { CliError } from '../context.js';
import { c } from '../format.js';

const NAME = 'chronicle';

/** How an agent should start the server: `chronicle mcp`, or node + this script if chronicle isn't on PATH. */
function serverCommand(): { command: string; args: string[] } {
  if (findExecutable('chronicle')) return { command: 'chronicle', args: ['mcp'] };
  const script = fileURLToPath(new URL('../index.js', import.meta.url));
  if (script.endsWith('.js')) return { command: process.execPath, args: [script, 'mcp'] };
  throw new CliError("Install the CLI first (npm install -g chronicle-dev) so agents can start 'chronicle mcp'.");
}

function codexConfig(): string {
  const home = process.env.CODEX_HOME?.trim() ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
  return path.join(home, 'config.toml');
}

const tomlString = (s: string) => JSON.stringify(s);

function codexBlock(cmd: { command: string; args: string[] }): string {
  return `\n[mcp_servers.${NAME}]\ncommand = ${tomlString(cmd.command)}\nargs = [${cmd.args.map(tomlString).join(', ')}]\n`;
}

const CODEX_HEADER = new RegExp(`^\\[mcp_servers\\.${NAME}\\]\\s*$`, 'm');

export function claudeInstalled(): boolean | null {
  if (!findExecutable('claude')) return null;
  try {
    execFileSync('claude', ['mcp', 'get', NAME], { stdio: 'ignore', timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

export function codexInstalled(): boolean | null {
  const file = codexConfig();
  if (!fs.existsSync(path.dirname(file))) return null;
  return fs.existsSync(file) && CODEX_HEADER.test(fs.readFileSync(file, 'utf8'));
}

type Target = 'claude' | 'codex';

function targets(agent: string | undefined): Target[] {
  const a = (agent ?? 'all').toLowerCase();
  if (a === 'all') return ['claude', 'codex'];
  if (a === 'claude' || a === 'claude-code') return ['claude'];
  if (a === 'codex') return ['codex'];
  throw new CliError(`Unknown agent '${agent}'. Use claude, codex or all.`);
}

export function registerMcp(program: Command): void {
  const mcp = program
    .command('mcp')
    .description('MCP server so Claude Code and Codex can search sessions and share project memory')
    .action(async () => {
      // Serve over stdio. Agents start this; it isn't meant to be run by hand.
      const chronicle = Chronicle.open({ create: true });
      const tools = new ChronicleTools(chronicle);
      try {
        await serve({ name: 'chronicle', version: program.version() ?? '0.0.0', instructions: INSTRUCTIONS }, TOOLS, (n, a, cl) => tools.call(n, a, cl));
      } finally {
        chronicle.close();
      }
    });

  mcp
    .command('install')
    .description('Add the Chronicle MCP server to Claude Code and/or Codex')
    .option('-a, --agent <agent>', 'claude, codex or all', 'all')
    .option('--print', 'show what would be changed without changing it')
    .action((opts: { agent?: string; print?: boolean }) => {
      const cmd = serverCommand();
      for (const t of targets(opts.agent)) {
        if (t === 'claude') {
          const args = ['mcp', 'add', '--scope', 'user', NAME, '--', cmd.command, ...cmd.args];
          if (opts.print) {
            console.log(`${c.bold('Claude Code')}: claude ${args.join(' ')}`);
            continue;
          }
          const state = claudeInstalled();
          if (state === null) console.log(`${c.yellow('!')} Claude Code: 'claude' not found on PATH; skipped.`);
          else if (state) console.log(`${c.green('✓')} Claude Code: already installed.`);
          else {
            execFileSync('claude', args, { stdio: ['ignore', 'ignore', 'inherit'], timeout: 30_000 });
            console.log(`${c.green('✓')} Claude Code: added (user scope). New sessions will see the chronicle_* tools.`);
          }
        } else {
          const file = codexConfig();
          const block = codexBlock(cmd);
          if (opts.print) {
            console.log(`${c.bold('Codex')}: append to ${tildify(file)}:${c.dim(block)}`);
            continue;
          }
          const state = codexInstalled();
          if (state === null) console.log(`${c.yellow('!')} Codex: no ${tildify(path.dirname(file))} folder; skipped.`);
          else if (state) console.log(`${c.green('✓')} Codex: already installed.`);
          else {
            fs.appendFileSync(file, block);
            console.log(`${c.green('✓')} Codex: added [mcp_servers.${NAME}] to ${tildify(file)}.`);
          }
        }
      }
    });

  mcp
    .command('uninstall')
    .description('Remove the Chronicle MCP server from Claude Code and/or Codex')
    .option('-a, --agent <agent>', 'claude, codex or all', 'all')
    .action((opts: { agent?: string }) => {
      for (const t of targets(opts.agent)) {
        if (t === 'claude') {
          if (!claudeInstalled()) {
            console.log(c.dim('Claude Code: not installed.'));
            continue;
          }
          execFileSync('claude', ['mcp', 'remove', '--scope', 'user', NAME], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 30_000 });
          console.log(`${c.green('✓')} Claude Code: removed.`);
        } else {
          const file = codexConfig();
          if (!codexInstalled()) {
            console.log(c.dim('Codex: not installed.'));
            continue;
          }
          // Remove our table: its header up to the next table header or end of file.
          const src = fs.readFileSync(file, 'utf8');
          const out = src.replace(new RegExp(`\\n?\\[mcp_servers\\.${NAME}\\][\\s\\S]*?(?=\\n\\[|$)`), '');
          fs.writeFileSync(file, out);
          console.log(`${c.green('✓')} Codex: removed from ${tildify(file)}.`);
        }
      }
    });

  mcp
    .command('status')
    .description('Show where the MCP server is installed')
    .action(() => {
      const show = (name: string, v: boolean | null) =>
        console.log(`${v ? c.green('✓') : v === null ? c.dim('–') : c.yellow('○')} ${name}: ${v ? 'installed' : v === null ? 'agent not found' : 'not installed'}`);
      show('Claude Code', claudeInstalled());
      show('Codex', codexInstalled());
      console.log(c.dim(`\nTools: ${TOOLS.map((t) => t.name).join(', ')}`));
    });
}
