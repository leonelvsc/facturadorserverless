import { Service, Signal, signal } from '@angular/core';
import type { PGliteInterface } from '@electric-sql/pglite';
import { PGliteWorker } from '@electric-sql/pglite/worker';
import { migrate } from './migrations';
import type { Workspace } from './models';

export interface Tx {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs one or more statements without parameters (e.g. a backup's DDL and INSERTs) inside the transaction. */
  exec(sql: string): Promise<void>;
}

/**
 * The only database surface the app uses. Reads go through `query`; every write goes through
 * `save` (one transaction, then a sync to IndexedDB); `exec` is for DDL and also syncs.
 */
export interface DatabaseLike {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  save<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export class DatabaseClosedError extends Error {
  constructor() {
    super('The database is not open');
    this.name = 'DatabaseClosedError';
  }
}

/** The database worker could not start (e.g. the /pglite/ assets did not load). */
export class DatabaseOpenError extends Error {
  constructor(message: string) {
    super(`Could not open the database: ${message}`);
    this.name = 'DatabaseOpenError';
  }
}

/**
 * A DatabaseLike bound to an open transaction, so repositories can be composed atomically
 * inside one save(): `db.save(tx => { const t = inTransaction(tx); ... new ProductRepo(t) ... })`.
 * Its save() and exec() run in the outer transaction; the outer save() does the sync.
 */
export function inTransaction(tx: Tx): DatabaseLike {
  return {
    query: <T>(sql: string, params?: unknown[]) => tx.query<T>(sql, params),
    exec: (sql: string) => tx.exec(sql),
    save: <T>(fn: (t: Tx) => Promise<T>) => fn(tx),
  };
}

export type SyncablePGlite = PGliteInterface & { syncToFs(): Promise<void> };

/** A database that delivers Postgres notifications (LISTEN/NOTIFY): PgliteDatabase, and Database through it. */
interface Listening {
  listen(channel: string, onNotify: () => void): Promise<() => Promise<void>>;
}

const canListen = (db: DatabaseLike): db is DatabaseLike & Listening => typeof (db as Partial<Listening>).listen === 'function';

const DRAIN_TIMEOUT_MS = 2000;

/** DatabaseLike over a PGlite (in-memory in tests) or a PGliteWorker (the app). */
export class PgliteDatabase implements DatabaseLike {
  constructor(private readonly pg: SyncablePGlite) {}

  async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return (await this.pg.query<T>(sql, params)).rows;
  }

  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
    await this.pg.syncToFs();
  }

  /**
   * Durability rule (spec §5.3): the transaction commits, then we wait for the flush to IndexedDB. This syncToFs() is
   * what persists the transaction; the app's leader also syncs its COMMIT, under the transaction lock
   * (syncOnlyWhenAsked in leader-tab-guard.ts).
   */
  async save<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const result = await this.pg.transaction((tx) =>
      fn({
        query: async <U>(sql: string, params?: unknown[]) => (await tx.query<U>(sql, params)).rows,
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
      }),
    );
    await this.pg.syncToFs();
    return result;
  }

  /**
   * Calls `onNotify` for each NOTIFY on `channel` (the payload is not passed on); the function it resolves to stops
   * that. PGlite's own listen, or PGliteWorker's: the leader's PGlite runs the LISTEN, and every tab hears its NOTIFYs,
   * whichever tab's write raised them. Not a write: nothing is synced.
   */
  async listen(channel: string, onNotify: () => void): Promise<() => Promise<void>> {
    const unlisten = await this.pg.listen(channel, () => onNotify());
    return () => unlisten();
  }
}

/** What watchLeaderNow saw. */
export interface LeaderWatch {
  /** The worker said it won the leader election. */
  readonly seen: boolean;
  stop(): void;
}

/**
 * Listens to a PGlite worker for its `leader-now` message from the moment the worker exists. PGliteWorker 0.6.1
 * only starts listening for it after the awaits of its own setup, so a worker that wins the election at once (the
 * usual case for a lone tab) can send it too early: that tab then believes forever that another tab leads, and no
 * tab runs the sync. A worker only ever becomes leader, never stops being one.
 */
export function watchLeaderNow(worker: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>, onLeader: () => void = () => undefined): LeaderWatch {
  let seen = false;
  const listener = (e: Event): void => {
    const data: unknown = (e as MessageEvent<unknown>).data;
    if (seen || typeof data !== 'object' || data === null || (data as { type?: unknown }).type !== 'leader-now') return;
    seen = true;
    onLeader();
  };
  worker.addEventListener('message', listener);
  return {
    get seen() {
      return seen;
    },
    stop: () => worker.removeEventListener('message', listener),
  };
}

/**
 * The app's database: PGlite in a worker (db.worker.ts) shared by every tab of the same
 * workspace through PGliteWorker leader election.
 */
@Service()
export class Database implements DatabaseLike {
  private readonly readyState = signal(false);
  private readonly leaderState = signal(false);
  readonly ready: Signal<boolean> = this.readyState.asReadonly();
  readonly isLeader: Signal<boolean> = this.leaderState.asReadonly();

  private inner: DatabaseLike | null = null;
  private worker: PGliteWorker | null = null;
  private stopLeaderWatch: (() => void) | null = null;
  /** Bumped by close(); lets an open() that was overtaken discard its worker. */
  private generation = 0;
  /** Operations dispatched and not yet settled; close() lets them finish before it ends the worker. */
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor() {
    if (typeof window === 'undefined') return;
    // A page kept in the back/forward cache keeps its worker, and with it the leader election lock:
    // every other tab on this workspace would hang until the browser evicts the cached page.
    // Release the database on the way in and reload on the way out.
    window.addEventListener('pagehide', (e) => {
      if (e.persisted) this.close().catch(() => undefined);
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) location.reload();
    });
  }

  async open(workspace: Workspace): Promise<void> {
    const closing = this.close(); // bumps the generation synchronously
    const generation = this.generation;
    await closing;
    const worker = new Worker(new URL('./db.worker', import.meta.url), { type: 'module' });
    let opened: PGliteWorker | null = null;
    const leaderNow = watchLeaderNow(worker, () => {
      if (opened !== null && this.worker === opened) this.leaderState.set(true);
    });
    const failed = new Promise<never>((_, reject) =>
      worker.addEventListener(
        'error',
        (e) => {
          e.preventDefault(); // handled here: open() rejects with it
          reject(new DatabaseOpenError(e.message || 'the database worker failed'));
        },
        { once: true },
      ),
    );
    failed.catch(() => undefined); // a crash after a successful start must not surface as an unhandled rejection
    let pg: PGliteWorker | undefined;
    const start = async () => {
      pg = await PGliteWorker.create(worker, {
        id: `facturador-${workspace}`,
        meta: { dataDir: `idb://facturador-${workspace}` },
      });
      // create() resolves before the leader has built PGlite; the first query is what waits for it,
      // so a failed init only shows up here (as the worker's 'error' event).
      const db = new PgliteDatabase(pg);
      await migrate(db);
      return { pg, db };
    };
    let started: { pg: PGliteWorker; db: PgliteDatabase };
    try {
      started = await Promise.race([start(), failed]);
    } catch (e) {
      if (pg) await pg.close();
      else worker.terminate();
      if (generation !== this.generation) return; // overtaken: a newer open()/close() owns the state
      throw e;
    }
    if (generation !== this.generation) {
      await started.pg.close();
      return;
    }
    const pgWorker = started.pg;
    opened = pgWorker;
    this.worker = pgWorker;
    const isLeader = () => pgWorker.isLeader || leaderNow.seen;
    this.leaderState.set(isLeader());
    const stopChange = pgWorker.onLeaderChange(() => this.leaderState.set(isLeader()));
    this.stopLeaderWatch = () => {
      stopChange();
      leaderNow.stop();
    };
    this.inner = started.db;
    this.readyState.set(true);
  }

  /** Tests: use an already-open database (e.g. an in-memory PgliteDatabase). */
  openWith(db: DatabaseLike): void {
    void this.close();
    this.inner = db;
    this.leaderState.set(true);
    this.readyState.set(true);
  }

  async close(): Promise<void> {
    this.generation++;
    this.readyState.set(false);
    this.leaderState.set(false);
    this.inner = null;
    this.stopLeaderWatch?.();
    this.stopLeaderWatch = null;
    const worker = this.worker;
    this.worker = null;
    await this.drain();
    await worker?.close();
  }

  async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.track(this.current().query<T>(sql, params));
  }

  async exec(sql: string): Promise<void> {
    return this.track(this.current().exec(sql));
  }

  async save<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.track(this.current().save(fn));
  }

  /**
   * PgliteDatabase.listen on the open database (DatabaseLike does not have it: only the app's database listens). A
   * TypeError when the database it was opened with cannot listen (a test double).
   */
  async listen(channel: string, onNotify: () => void): Promise<() => Promise<void>> {
    const inner = this.current();
    if (!canListen(inner)) throw new TypeError('This database does not deliver notifications');
    return this.track(inner.listen(channel, onNotify));
  }

  private track<T>(op: Promise<T>): Promise<T> {
    const settled = op.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight.add(settled);
    void settled.then(() => this.inFlight.delete(settled));
    return op;
  }

  /** Waits for in-flight operations, but never longer than DRAIN_TIMEOUT_MS so pagehide cannot hang. */
  private async drain(): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, DRAIN_TIMEOUT_MS)));
    await Promise.race([Promise.all([...this.inFlight]), timeout]);
    clearTimeout(timer);
  }

  private current(): DatabaseLike {
    if (!this.inner) throw new DatabaseClosedError();
    return this.inner;
  }
}
