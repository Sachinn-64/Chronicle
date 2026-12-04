import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chronicleHome, configPath } from './paths.js';

/**
 * User settings in ~/.chronicle/config.json. Every key has a default, so the
 * file only holds what the user changed (plus a generated machine id).
 */
export interface Config {
  'archive.enabled': boolean;
  'monitor.interval': number;
  'monitor.notify': boolean;
  'resume.newWindow': boolean;
  'terminal.app': 'auto' | 'Terminal' | 'iTerm' | 'WezTerm' | 'kitty';
  'sync.dir': string | null;
  'machine.id': string;
  'machine.name': string;
}

type Key = keyof Config;

interface KeySpec {
  description: string;
  parse(raw: string): unknown;
  default(): unknown;
}

const bool = (raw: string): boolean => {
  if (/^(true|yes|on|1)$/i.test(raw)) return true;
  if (/^(false|no|off|0)$/i.test(raw)) return false;
  throw new Error(`expected true or false, got '${raw}'`);
};

export const CONFIG_KEYS: Record<Key, KeySpec> = {
  'archive.enabled': {
    description: 'Keep a gzipped copy of every transcript in ~/.chronicle/archive',
    parse: bool,
    default: () => true,
  },
  'monitor.interval': {
    description: 'Seconds between checks in `chronicle monitor`',
    parse: (raw) => {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 5) throw new Error('expected a whole number of seconds, 5 or more');
      return n;
    },
    default: () => 30,
  },
  'monitor.notify': {
    description: 'Show desktop notifications from `chronicle monitor`',
    parse: bool,
    default: () => true,
  },
  'resume.newWindow': {
    description: 'Open resumed sessions in a new terminal window by default',
    parse: bool,
    default: () => false,
  },
  'terminal.app': {
    description: 'Terminal used for new windows: auto, Terminal, iTerm, WezTerm, kitty',
    parse: (raw) => {
      const ok = ['auto', 'Terminal', 'iTerm', 'WezTerm', 'kitty'];
      const hit = ok.find((o) => o.toLowerCase() === raw.toLowerCase());
      if (!hit) throw new Error(`expected one of ${ok.join(', ')}`);
      return hit;
    },
    default: () => 'auto',
  },
  'sync.dir': {
    description: 'Folder used by `chronicle sync` (e.g. a Dropbox, iCloud or git folder)',
    parse: (raw) => path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir())),
    default: () => null,
  },
  'machine.id': {
    description: 'Identifies this machine in synced data (generated)',
    parse: (raw) => raw,
    default: () => randomUUID(),
  },
  'machine.name': {
    description: 'Name shown for this machine in synced data',
    parse: (raw) => raw,
    default: () => os.hostname().replace(/\.local$/, ''),
  },
};

export function isConfigKey(k: string): k is Key {
  return Object.prototype.hasOwnProperty.call(CONFIG_KEYS, k);
}

export class ConfigStore {
  private values: Partial<Config> = {};

  constructor(readonly file: string = configPath(chronicleHome())) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) if (isConfigKey(k)) (this.values as Record<string, unknown>)[k] = v;
    } catch {
      /* missing or unreadable: defaults */
    }
  }

  get<K extends Key>(key: K): Config[K] {
    if (key in this.values) return this.values[key] as Config[K];
    const d = CONFIG_KEYS[key].default() as Config[K];
    // Generated identity must be stable, so persist it the first time it's read.
    if (key === 'machine.id') this.setValue(key, d);
    return d;
  }

  isSet(key: Key): boolean {
    return key in this.values;
  }

  /** Parse and store a raw string value. Throws with a readable message. */
  set(key: Key, raw: string): Config[Key] {
    const v = CONFIG_KEYS[key].parse(raw) as Config[Key];
    this.setValue(key, v);
    return v;
  }

  unset(key: Key): void {
    delete this.values[key];
    this.save();
  }

  all(): Array<{ key: Key; value: unknown; isDefault: boolean; description: string }> {
    return (Object.keys(CONFIG_KEYS) as Key[]).map((key) => ({
      key,
      value: this.get(key),
      isDefault: !this.isSet(key),
      description: CONFIG_KEYS[key].description,
    }));
  }

  private setValue<K extends Key>(key: K, v: Config[K]): void {
    this.values[key] = v;
    this.save();
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.values, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
