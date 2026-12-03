import fs from 'node:fs';
import { defaultRegistry, type AdapterRegistry } from '../adapters/registry.js';
import { openDatabase, type DB } from '../storage/db.js';
import { EventRepository, ProjectRepository, SessionRepository } from '../storage/repositories.js';
import { databasePath, chronicleHome } from './paths.js';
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

  private constructor(
    readonly home: string,
    readonly db: DB,
    readonly adapters: AdapterRegistry,
    resolver: ProjectResolver,
  ) {
    this.projects = new ProjectRepository(db);
    this.sessions = new SessionRepository(db);
    this.events = new EventRepository(db);
    this.manager = new SessionManager(adapters, this.projects, this.sessions, this.events, resolver);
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

  close(): void {
    this.db.close();
  }
}
