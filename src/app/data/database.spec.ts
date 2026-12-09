// @vitest-environment node
import { PGlite, type Transaction } from '@electric-sql/pglite';
import {
  Database,
  DatabaseClosedError,
  DatabaseLike,
  PgliteDatabase,
  SyncablePGlite,
  Tx,
  inTransaction,
  watchLeaderNow,
} from './database';

/**
 * PGlite also syncs internally after statements, so spying on the instance would count those.
 * This proxy records only the calls PgliteDatabase itself makes.
 */
function tracked(pg: PGlite, log: string[]): SyncablePGlite {
  return new Proxy(pg, {
    get(target, prop) {
      if (prop === 'syncToFs') {
        return async () => {
          log.push('sync');
          await target.syncToFs();
        };
      }
      if (prop === 'transaction') {
        return async <T>(fn: (tx: Transaction) => Promise<T>) => {
          const r = await target.transaction(fn);
          log.push('commit');
          return r;
        };
      }
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

describe('PgliteDatabase', () => {
  let pg: PGlite;
  let db: PgliteDatabase;
  let log: string[];

  beforeAll(async () => {
    pg = await PGlite.create();
  });
  afterAll(() => pg.close());
  beforeEach(async () => {
    log = [];
    db = new PgliteDatabase(tracked(pg, log));
    await pg.exec('drop table if exists t; create table t (x int primary key);');
  });

  it('save commits the transaction and then syncs to the filesystem', async () => {
    const result = await db.save(async (t) => {
      await t.query('insert into t values ($1)', [1]);
      log.push('fn');
      return 'done';
    });
    expect(result).toBe('done');
    expect(log).toEqual(['fn', 'commit', 'sync']);
    expect(await db.query('select x from t')).toEqual([{ x: 1 }]);
  });

  it('save rolls back everything when the function throws, and does not sync', async () => {
    await expect(
      db.save(async (t) => {
        await t.query('insert into t values (1)');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(log).toEqual([]);
    expect(await db.query('select x from t')).toEqual([]);
  });

  it('exec runs multi-statement SQL and syncs', async () => {
    await db.exec('insert into t values (1); insert into t values (2);');
    expect(log).toEqual(['sync']);
    expect(await db.query<{ n: number }>('select count(*)::int as n from t')).toEqual([{ n: 2 }]);
  });

  it('listen delegates to the open database and its unsubscribe stops notifications', async () => {
    const heard: string[] = [];
    const notify = (payload: string) => pg.query(`select pg_notify('facturador_sync', $1)`, [payload]);
    const stopDb = await db.listen('facturador_sync', () => heard.push('PgliteDatabase'));
    const app = new Database();
    await expect(app.listen('facturador_sync', () => undefined)).rejects.toBeInstanceOf(DatabaseClosedError);
    app.openWith(db);
    const stopApp = await app.listen('facturador_sync', () => heard.push('Database'));

    await notify('1');
    await vi.waitFor(() => expect([...heard].sort()).toEqual(['Database', 'PgliteDatabase']));
    await stopApp();
    await notify('2');
    await vi.waitFor(() => expect(heard.filter((h) => h === 'PgliteDatabase')).toHaveLength(2));
    await stopDb();
    await notify('3');
    await new Promise((r) => setTimeout(r, 20));
    expect(heard.sort()).toEqual(['Database', 'PgliteDatabase', 'PgliteDatabase']);
    // Listening is no write: nothing synced to the filesystem.
    expect(log).toEqual([]);

    // A database that cannot listen (a test double) says so, rather than never hearing anything.
    app.openWith({ query: async () => [], exec: async () => undefined, save: (fn) => fn({ query: async () => [], exec: async () => undefined }) });
    await expect(app.listen('facturador_sync', () => undefined)).rejects.toBeInstanceOf(TypeError);
  });

  it('inTransaction lets repositories compose inside one save()', async () => {
    await expect(
      db.save(async (t) => {
        const inner: DatabaseLike = inTransaction(t);
        await inner.save((t2) => t2.query('insert into t values (1)'));
        expect(await inner.query('select x from t')).toEqual([{ x: 1 }]);
        throw new Error('abort outer');
      }),
    ).rejects.toThrow('abort outer');
    expect(await db.query('select x from t')).toEqual([]);
  });
});

describe('watchLeaderNow', () => {
  it("keeps the worker's leader-now from the moment the worker exists (PGliteWorker 0.6.1 listens too late)", () => {
    const worker = new EventTarget();
    const onLeader = vi.fn();
    const watch = watchLeaderNow(worker, onLeader);
    worker.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' } }));
    worker.dispatchEvent(new MessageEvent('message', { data: null }));
    expect(watch.seen).toBe(false);
    expect(onLeader).not.toHaveBeenCalled();

    worker.dispatchEvent(new MessageEvent('message', { data: { type: 'leader-now' } }));
    worker.dispatchEvent(new MessageEvent('message', { data: { type: 'leader-now' } }));
    expect(watch.seen).toBe(true);
    expect(onLeader).toHaveBeenCalledTimes(1);

    watch.stop();
    const later = watchLeaderNow(worker);
    later.stop();
    worker.dispatchEvent(new MessageEvent('message', { data: { type: 'leader-now' } }));
    expect(later.seen).toBe(false);
  });
});

describe('Database', () => {
  function fakeDb(): DatabaseLike & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async query<T>(sql: string) {
        calls.push(`query:${sql}`);
        return [] as T[];
      },
      async exec(sql: string) {
        calls.push(`exec:${sql}`);
      },
      async save<T>(fn: (tx: Tx) => Promise<T>) {
        calls.push('save');
        return fn({ query: async <U>() => [] as U[], exec: async () => undefined });
      },
    };
  }

  it('rejects every call until it is opened', async () => {
    const d = new Database();
    expect(d.ready()).toBe(false);
    expect(d.isLeader()).toBe(false);
    await expect(d.query('select 1')).rejects.toBeInstanceOf(DatabaseClosedError);
    await expect(d.exec('select 1')).rejects.toBeInstanceOf(DatabaseClosedError);
    await expect(d.save(async () => 1)).rejects.toBeInstanceOf(DatabaseClosedError);
  });

  it('openWith delegates to the given database and close() detaches it', async () => {
    const d = new Database();
    const inner = fakeDb();
    d.openWith(inner);
    expect(d.ready()).toBe(true);
    expect(d.isLeader()).toBe(true);
    await d.query('select 1');
    await d.exec('select 2');
    expect(await d.save(async () => 42)).toBe(42);
    expect(inner.calls).toEqual(['query:select 1', 'exec:select 2', 'save']);

    await d.close();
    expect(d.ready()).toBe(false);
    await expect(d.query('select 1')).rejects.toBeInstanceOf(DatabaseClosedError);
  });

  it('releases the database when the page enters the back/forward cache', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const d = new Database();
    vi.unstubAllGlobals();
    d.openWith(fakeDb());
    const hide = new Event('pagehide');
    Object.defineProperty(hide, 'persisted', { value: false });
    target.dispatchEvent(hide);
    expect(d.ready()).toBe(true);
    const cached = new Event('pagehide');
    Object.defineProperty(cached, 'persisted', { value: true });
    target.dispatchEvent(cached);
    expect(d.ready()).toBe(false);
  });

  it('close() waits for an in-flight save and the save completes', async () => {
    const d = new Database();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    d.openWith({
      query: async () => [],
      exec: async () => undefined,
      save: async <T>(fn: (tx: Tx) => Promise<T>) => {
        await gate;
        return fn({ query: async <U>() => [] as U[], exec: async () => undefined });
      },
    });
    const saving = d.save(async () => 'done');
    let closed = false;
    const closing = d.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    release();
    await closing;
    await expect(saving).resolves.toBe('done');
    expect(closed).toBe(true);
  });

  it('close() gives up on a stuck operation after the drain timeout', async () => {
    vi.useFakeTimers();
    try {
      const d = new Database();
      d.openWith({ query: async () => [], exec: async () => undefined, save: () => new Promise(() => undefined) });
      void d.save(async () => 1);
      let closed = false;
      const closing = d.close().then(() => (closed = true));
      await vi.advanceTimersByTimeAsync(1900);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await closing;
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
