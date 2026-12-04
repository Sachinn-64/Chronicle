import readline from 'node:readline';

/**
 * Minimal Model Context Protocol server over stdio: newline-delimited
 * JSON-RPC 2.0. Supports initialize, ping, tools/list and tools/call, which is
 * all Chronicle needs. stdout carries protocol messages only; logs go to stderr.
 */

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

export type ToolHandler = (name: string, args: Record<string, unknown>, client: { name: string | null }) => Promise<ToolResult>;

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface Request {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export function serve(
  info: ServerInfo,
  tools: ToolDef[],
  handle: ToolHandler,
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = { input: process.stdin, output: process.stdout },
): Promise<void> {
  const client: { name: string | null } = { name: null };
  const send = (msg: unknown) => io.output.write(JSON.stringify(msg) + '\n');
  const reply = (id: Request['id'], result: unknown) => send({ jsonrpc: '2.0', id, result });
  const fail = (id: Request['id'], code: number, message: string) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  const rl = readline.createInterface({ input: io.input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req: Request;
    try {
      req = JSON.parse(line) as Request;
    } catch {
      fail(null, -32700, 'Parse error');
      return;
    }
    const isNotification = req.id === undefined;
    const p = (async () => {
      try {
        switch (req.method) {
          case 'initialize': {
            const asked = String(req.params?.protocolVersion ?? '');
            const ci = req.params?.clientInfo as { name?: unknown } | undefined;
            client.name = typeof ci?.name === 'string' ? ci.name : null;
            reply(req.id, {
              protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: info.name, version: info.version },
              ...(info.instructions ? { instructions: info.instructions } : {}),
            });
            return;
          }
          case 'ping':
            if (!isNotification) reply(req.id, {});
            return;
          case 'tools/list':
            reply(req.id, { tools });
            return;
          case 'tools/call': {
            const name = String(req.params?.name ?? '');
            if (!tools.some((t) => t.name === name)) {
              fail(req.id, -32602, `Unknown tool: ${name}`);
              return;
            }
            const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
            try {
              reply(req.id, await handle(name, args, client));
            } catch (err) {
              reply(req.id, { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true });
            }
            return;
          }
          default:
            if (isNotification) return; // notifications/initialized, cancelled, ...
            fail(req.id, -32601, `Method not found: ${req.method}`);
        }
      } catch (err) {
        if (!isNotification) fail(req.id, -32603, (err as Error).message);
      }
    })();
    pending.add(p);
    void p.finally(() => pending.delete(p));
  });

  return new Promise((resolve) => {
    rl.on('close', () => {
      void Promise.all(pending).then(() => resolve());
    });
  });
}
