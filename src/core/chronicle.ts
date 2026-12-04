import fs from 'node:fs';
import { defaultRegistry, type AdapterRegistry } from '../adapters/registry.js';
import { openDatabase, type DB } from '../storage/db.js';
import { EventRepository, ProjectRepository, SessionRepository } from '../storage/repositories.js';
import { ContextRepository } from '../storage/context-repo.js';
import { CheckpointRepository, MemoryRepository, PackageRepository } from '../storage/records.js';
import { ConfigStore } from './config.js';
import { ContextEngine } from './context-engine.js';
import { configPath, databasePath, chronicleHome } from './paths.js';
import { ProjectResolver } from './project-resolver.js';
import { SessionManager } from './session-manager.js';

export class NotInitializedError extends Error {
  constructor(readonly home: string) {
    super(`Chronicle is not initialised (no database in ${home}). Run 'chronicle init' first.`);
    this.name = 'NotInitializedError';
  }
}

export interface ChronicleOptions {
  home?: string;
  adapters?: AdapterRegistry;
  resolver?: ProjectResolver;
  /** Create the database if missing (used by `chronicle init`). */
  create?: boolean;
}

/** Composition root: one open database plus the services built on it. */
export class Chronicle {
  readonly projects: ProjectRepository;
  readonly sessions: SessionRepository;
  readonly events: EventRepository;
  readonly manager: SessionManager;
  readonly config: ConfigStore;
  readonly contexts: ContextRepository;
  readonly context: ContextEngine;
  readonly memories: MemoryRepository;
  readonly checkpoints: CheckpointRepository;
  readonly packages: PackageRepository;

  private constructor(
    readonly home: string,
    readonly db: DB,
    readonly adapters: AdapterRegistry,
    readonly resolver: ProjectResolver,
  ) {
    this.config = new ConfigStore(configPath(home));
    this.projects = new ProjectRepository(db);
    this.sessions = new SessionRepository(db);
    this.events = new EventRepository(db);
    this.contexts = new ContextRepository(db);
    this.context = new ContextEngine(adapters, this.contexts);
    this.memories = new MemoryRepository(db);
    this.checkpoints = new CheckpointRepository(db);
    this.packages = new PackageRepository(db);
    this.manager = new SessionManager(adapters, this.projects, this.sessions, this.events, resolver, {
      home,
      archive: this.config.get('archive.enabled'),
    });
  }

  static isInitialized(home = chronicleHome()): boolean {
    return fs.existsSync(databasePath(home));
  }

  static open(opts: ChronicleOptions = {}): Chronicle {
    const home = opts.home ?? chronicleHome();
    if (!opts.create && !Chronicle.isInitialized(home)) throw new NotInitializedError(home);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const db = openDatabase(databasePath(home));
    return new Chronicle(home, db, opts.adapters ?? defaultRegistry(), opts.resolver ?? new ProjectResolver());
  }

  /** The tracked project for a directory, created if needed. */
  projectFor(dir: string) {
    return this.projects.upsert(this.resolver.resolve(dir));
  }

  close(): void {
    this.db.close();
  }
}
