import type { AgentId } from '../core/types.js';
import { ClaudeCodeAdapter } from './claude-code/index.js';
import { CodexAdapter } from './codex/index.js';
import type { AgentAdapter } from './types.js';

export class AdapterRegistry {
  private readonly adapters = new Map<AgentId, AgentAdapter>();

  constructor(adapters: AgentAdapter[] = []) {
    for (const a of adapters) this.register(a);
  }

  register(adapter: AgentAdapter): void {
    if (this.adapters.has(adapter.id)) throw new Error(`Adapter '${adapter.id}' is already registered`);
    this.adapters.set(adapter.id, adapter);
  }

  get(id: AgentId): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: AgentId): AgentAdapter {
    const a = this.adapters.get(id);
    if (!a) throw new Error(`No adapter registered for agent '${id}'`);
    return a;
  }

  all(): AgentAdapter[] {
    return [...this.adapters.values()];
  }
}

/** Adapters shipped with this build. Cursor is not supported yet. */
export function defaultRegistry(): AdapterRegistry {
  return new AdapterRegistry([new ClaudeCodeAdapter(), new CodexAdapter()]);
}
