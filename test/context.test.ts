import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ConversationEvent } from '../src/adapters/types.js';
import { claudeConversation } from '../src/adapters/claude-code/transcript.js';
import { codexConversation, patchFiles, shellCommand } from '../src/adapters/codex/rollout.js';
import { ConfigStore } from '../src/core/config.js';
import { buildContext } from '../src/core/context-engine.js';
import { buildPackage, parseAgent, renderMarkdown } from '../src/core/handoff.js';
import { pickTerminal, newWindowInvocation, shellLine } from '../src/core/terminal.js';
import { serve } from '../src/mcp/protocol.js';
import { ChronicleTools, TOOLS } from '../src/mcp/tools.js';
import { toMatchExpression } from '../src/storage/context-repo.js';
import { FakeClaudeHome, openTestChronicle, tmpDir } from './helpers.js';

async function* lines(arr: object[]): AsyncIterable<string> {
  for (const o of arr) yield JSON.stringify(o);
}

async function collect(it: AsyncIterable<ConversationEvent>): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const at = '2026-12-04T10:00:00.000Z';

describe('Claude conversation reader', () => {
  it('yields prompts, replies, file edits, commands and to-dos; skips sidechains and compaction summaries', async () => {
    const events = await collect(
      claudeConversation(
        lines([
          { type: 'user', timestamp: at, message: { content: 'Add retries to the client' } },
          { type: 'user', timestamp: at, isCompactSummary: true, message: { content: 'This session is being continued…' } },
          { type: 'user', timestamp: at, isSidechain: true, message: { content: 'subagent prompt' } },
          {
            type: 'assistant',
            timestamp: at,
            message: {
              content: [
                { type: 'text', text: 'Adding retries.' },
                { type: 'tool_use', name: 'Edit', input: { file_path: '/repo/src/client.ts', old_string: 'a', new_string: 'b' } },
                { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
                { type: 'tool_use', name: 'Read', input: { file_path: '/repo/README.md' } },
                { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'write test', status: 'completed' }, { content: 'update docs', status: 'pending' }] } },
              ],
            },
          },
        ]),
      ),
    );
    expect(events.map((e) => e.kind)).toEqual(['prompt', 'tool', 'tool', 'tool', 'todos', 'reply']);
    expect(events[1]).toMatchObject({ name: 'Edit', files: ['/repo/src/client.ts'], command: null });
    expect(events[2]).toMatchObject({ name: 'Bash', files: [], command: 'npm test' });
    expect(events[3]).toMatchObject({ name: 'Read', files: [] }); // reads are not changes

    const ctx = buildContext(events, '/repo');
    expect(ctx).toMatchObject({
      objective: 'Add retries to the client',
      filesChanged: ['src/client.ts'],
      commands: ['npm test'],
      todos: [{ content: 'write test', status: 'completed' }, { content: 'update docs', status: 'pending' }],
      counts: { prompts: 1, replies: 1, toolCalls: 3 },
    });
    expect(ctx.lastReply?.text).toBe('Adding retries.');
  });
});

describe('Codex conversation reader', () => {
  it('reads prompts by history mode, replies, shell commands, patches and plans', async () => {
    const events = await collect(
      codexConversation(
        lines([
          { timestamp: at, type: 'session_meta', payload: { id: 'x', cwd: '/repo', history_mode: 'paginated' } },
          { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'ignored in paginated mode' } },
          { timestamp: at, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'fix lint' }] } } },
          { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context/>' }] } },
          { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm run lint'] }) } },
          { timestamp: at, type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: src/b.ts\n*** End Patch' } },
          { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'fix a', status: 'completed' }, { step: 'fix b', status: 'in_progress' }] }) } },
          { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Lint is clean.' }] } },
        ]),
      ),
    );
    const ctx = buildContext(events, '/repo');
    expect(ctx.objective).toBe('fix lint');
    expect(ctx.counts.prompts).toBe(1);
    expect(ctx.commands).toEqual(['npm run lint']);
    expect(ctx.filesChanged.sort()).toEqual(['src/a.ts', 'src/b.ts']);
    expect(ctx.todos).toEqual([{ content: 'fix a', status: 'completed' }, { content: 'fix b', status: 'in_progress' }]);
    expect(ctx.lastReply?.text).toBe('Lint is clean.');
    expect(patchFiles('*** Delete File: x\n*** Update File: y\n*** Move to: z')).toEqual(['x', 'y', 'z']);
    expect(shellCommand(['ls', '-la'])).toBe('ls -la');
    expect(shellCommand('make')).toBe('make');
  });
});

describe('context engine, search and memory', () => {
  it('indexes transcripts, searches them and caches context until the file changes', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'Why did we switch to WAL mode?', reply: 'Because readers must not block the writer.' }] });
    claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'unrelated', reply: 'ok' }] });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    expect(await chronicle.context.refreshAll(chronicle.sessions.list())).toBe(2);
    expect(await chronicle.context.refreshAll(chronicle.sessions.list())).toBe(0); // cached

    const s = chronicle.sessions.findByNative('claude-code', id)!;
    const hits = chronicle.contexts.search('readers block');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: s.id, role: 'assistant' });
    expect(hits[0]!.snippet).toContain('\u0001readers\u0002');
    expect(chronicle.contexts.search('wal mod')).toHaveLength(1); // last word is a prefix
    expect(chronicle.contexts.search('"unbalanced (query')).toEqual([]); // no FTS syntax errors
    expect(toMatchExpression('a "b" c')).toBe('"a" "b" "c"*');

    const p = chronicle.projects.list()[0]!;
    const m = chronicle.memories.add({ projectId: p.id, kind: 'decision', text: 'Use WAL mode', sourceAgent: 'user' });
    chronicle.memories.add({ projectId: null, kind: 'convention', text: 'Plain sentences in docs' });
    expect(chronicle.memories.list({ projectId: p.id }).map((x) => x.text).sort()).toEqual(['Plain sentences in docs', 'Use WAL mode']);
    expect(chronicle.memories.list({ projectId: p.id, includeGlobal: false })).toHaveLength(1);
    expect(chronicle.memories.list({ query: 'wal' })).toHaveLength(1);
    chronicle.memories.remove(m.id);
    expect(chronicle.memories.list({ projectId: p.id, includeGlobal: false })).toHaveLength(0);
    expect(chronicle.memories.all().find((x) => x.id === m.id)?.deletedAt).not.toBeNull(); // kept for sync
  });

  it('builds a handoff package and renders it as a prompt', async () => {
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'Add pagination', reply: 'Done with page 1, page 2 next.' }] });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', id)!;
    const context = await chronicle.context.get(s);
    const pkg = buildPackage({
      session: s,
      project: chronicle.projects.get(s.projectId!),
      target: 'codex',
      context,
      memories: [chronicle.memories.add({ projectId: s.projectId, kind: 'decision', text: 'Cursor-based pagination' })],
      note: 'finish page 2',
    });
    expect(pkg).toMatchObject({ format: 'chronicle.context/v1', target: { agent: 'codex' }, note: 'finish page 2' });
    const md = renderMarkdown(pkg);
    expect(md).toMatch(/^# Handoff from Claude Code/);
    for (const part of ['## Task', 'Add pagination', '## Where the previous agent stopped', '> Done with page 1', 'Cursor-based pagination', 'finish page 2']) {
      expect(md).toContain(part);
    }
    expect(renderMarkdown(pkg, 'reference')).not.toContain('Handoff from');
    expect(parseAgent('claude')).toBe('claude-code');
    expect(parseAgent('Codex')).toBe('codex');
    expect(parseAgent('gemini')).toBeNull();
  });
});

describe('MCP server', () => {
  it('answers initialize, lists tools and runs them', async () => {
    const claude = new FakeClaudeHome();
    claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'set up the database', reply: 'SQLite with WAL.' }] });
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    const tools = new ChronicleTools(chronicle, '/repos/app');
    const input = new PassThrough();
    const output = new PassThrough();
    const done = serve({ name: 'chronicle', version: 'test' }, TOOLS, (n, a, cl) => tools.call(n, a, cl), { input, output });
    const send = (o: object) => input.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chronicle_remember', arguments: { text: 'Migrations are forward-only', kind: 'convention' } } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'chronicle_project_memory', arguments: {} } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'chronicle_search', arguments: { query: 'database' } } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'chronicle_session_context', arguments: { session: 'no-such-session' } } });
    send({ jsonrpc: '2.0', id: 7, method: 'bogus' });
    input.end();
    await done;
    const replies = new Map<number, Record<string, any>>();
    for (const l of output.read()!.toString().trim().split('\n')) {
      const r = JSON.parse(l);
      replies.set(r.id, r);
    }
    expect(replies.get(1)!.result.protocolVersion).toBe('2025-06-18');
    expect(replies.get(2)!.result.tools.map((t: { name: string }) => t.name)).toContain('chronicle_remember');
    expect(replies.get(3)!.result.content[0].text).toMatch(/Saved convention/);
    expect(replies.get(4)!.result.content[0].text).toMatch(/Migrations are forward-only.*by codex/);
    expect(replies.get(5)!.result.content[0].text).toMatch(/set up the database/);
    expect(replies.get(6)!.result.isError).toBe(true);
    expect(replies.get(7)!.error.code).toBe(-32601);
  });
});

describe('config and terminals', () => {
  it('validates, stores and defaults settings', () => {
    const file = path.join(tmpDir(), 'config.json');
    const cfg = new ConfigStore(file);
    expect(cfg.get('monitor.interval')).toBe(30);
    cfg.set('monitor.interval', '60');
    cfg.set('archive.enabled', 'off');
    expect(() => cfg.set('monitor.interval', '2')).toThrow();
    expect(() => cfg.set('terminal.app', 'notepad')).toThrow();
    const again = new ConfigStore(file);
    expect(again.get('monitor.interval')).toBe(60);
    expect(again.get('archive.enabled')).toBe(false);
    const id = again.get('machine.id');
    expect(new ConfigStore(file).get('machine.id')).toBe(id); // generated once, then stable
    again.unset('monitor.interval');
    expect(new ConfigStore(file).get('monitor.interval')).toBe(30);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).not.toHaveProperty('monitor.interval');
  });

  it('picks a terminal and builds the command to open a window', () => {
    expect(pickTerminal('auto', { TERM_PROGRAM: 'iTerm.app' }, 'darwin')).toBe('iTerm');
    expect(pickTerminal('auto', {}, 'darwin')).toBe('Terminal');
    expect(pickTerminal('kitty', {}, 'darwin')).toBe('kitty');
    expect(pickTerminal('auto', {}, 'win32')).toBeNull();
    expect(pickTerminal('auto', {}, 'linux')).toBe('linux');
    expect(pickTerminal('auto', { TERM: 'xterm-kitty' }, 'linux')).toBe('kitty');
    expect(pickTerminal('auto', { TERM_PROGRAM: 'WezTerm' }, 'linux')).toBe('WezTerm');
    const line = shellLine({ command: 'claude', args: ['--resume', 'abc'], cwd: "/my repo/it's" });
    expect(line).toBe(`cd '/my repo/it'\\''s' && claude --resume abc`);
    const inv = newWindowInvocation('Terminal', line, '/x')!;
    expect(inv.command).toBe('osascript');
    expect(inv.args[1]).toContain('do script "cd ');
  });
});

describe('sync', () => {
  it('encrypts, rejects a wrong passphrase, and merges memories between machines with conflict detection', async () => {
    const { decrypt, encrypt, pull, push, remoteSessions, WrongPassphraseError } = await import('../src/core/sync.js');
    const sealed = encrypt(Buffer.from('secret'), 'correct horse');
    expect(decrypt(sealed, 'correct horse').toString()).toBe('secret');
    expect(() => decrypt(sealed, 'wrong pass')).toThrow(WrongPassphraseError);

    const dir = tmpDir('chron-sync-');
    const a = new FakeClaudeHome();
    a.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'on machine A' }] });
    const ca = openTestChronicle(a);
    await ca.manager.syncAll();
    const b = new FakeClaudeHome();
    b.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'on machine B' }] });
    const cb = openTestChronicle(b);
    await cb.manager.syncAll();
    ca.config.set('machine.name', 'laptop');
    cb.config.set('machine.name', 'desktop');

    const pa = ca.projects.list()[0]!;
    const m = ca.memories.add({ projectId: pa.id, kind: 'decision', text: 'v1' });
    push(ca, dir, 'passphrase!');
    const [fromA] = pull(cb, dir, 'passphrase!');
    expect(fromA).toMatchObject({ machine: 'laptop', memoriesAdded: 1, sessions: 1, projectsCreated: 0 });
    expect(cb.memories.get(m.id)?.projectId).toBe(cb.projects.list()[0]!.id); // mapped onto B's project
    expect(remoteSessions(cb.db)[0]).toMatchObject({ machineName: 'laptop', title: 'on machine A' });

    // Both edit the same memory: newer wins, the other is kept as a note.
    await new Promise((r) => setTimeout(r, 5));
    cb.memories.update(m.id, { text: 'v2 from desktop' });
    await new Promise((r) => setTimeout(r, 5));
    ca.memories.update(m.id, { text: 'v3 from laptop' });
    push(ca, dir, 'passphrase!');
    const [again] = pull(cb, dir, 'passphrase!');
    expect(again!.conflicts).toHaveLength(1);
    expect(cb.memories.get(m.id)?.text).toBe('v3 from laptop');
    expect(cb.memories.list({ query: 'v2 from desktop' })).toHaveLength(1);

    // Deletions travel too.
    ca.memories.remove(m.id);
    push(ca, dir, 'passphrase!');
    const [third] = pull(cb, dir, 'passphrase!');
    expect(third!.memoriesDeleted).toBe(1);
    expect(() => pull(cb, dir, 'wrong passphrase')).toThrow(WrongPassphraseError);
  });
});

describe('recover', () => {
  it('marks a crashed session recoverable and keeps a crash checkpoint', async () => {
    const { analyse } = await import('../src/cli/commands/recover.js');
    const claude = new FakeClaudeHome();
    const id = claude.writeTranscript({ cwd: '/repos/app', turns: [{ prompt: 'refactor auth', reply: 'Halfway through.' }] });
    const pid = claude.startProcess(id, '/repos/app');
    const chronicle = openTestChronicle(claude);
    await chronicle.manager.syncAll();
    claude.crash(pid);
    await chronicle.manager.syncAll();
    const s = chronicle.sessions.findByNative('claude-code', id)!;
    expect(s.status).toBe('interrupted');

    const a = await analyse(chronicle, s);
    expect(a.canResume).toBe(true);
    expect(a.context?.objective).toBe('refactor auth');
    expect(chronicle.sessions.get(s.id)?.status).toBe('recoverable');
    expect(chronicle.checkpoints.forSession(s.id).map((c) => c.type)).toEqual(['crash']);
    await analyse(chronicle, chronicle.sessions.get(s.id)!);
    expect(chronicle.checkpoints.forSession(s.id)).toHaveLength(1); // only one crash checkpoint

    // Recoverable sticks across syncs until the session runs again.
    await chronicle.manager.syncAll();
    expect(chronicle.sessions.get(s.id)?.status).toBe('recoverable');
  });
});
