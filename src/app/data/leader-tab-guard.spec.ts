// @vitest-environment node
/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryFS, PGlite, protocol } from '@electric-sql/pglite';
import { PGliteWorker, worker } from '@electric-sql/pglite/worker';
import {
  type TabChannelScope,
  guardLeaderTabChannels,
  syncOnlyWhenAsked,
} from './leader-tab-guard';
import { PgliteDatabase } from './database';

const { serialize } = protocol;

interface Message {
  type?: unknown;
  callId?: unknown;
  method?: unknown;
}

function asMessage(data: unknown): Message | null {
  return typeof data === 'object' && data !== null ? (data as Message) : null;
}

/** BroadcastChannel inside one process: a post reaches every other open channel of that name, as a task. */
class FakeBroadcastChannel extends EventTarget {
  static readonly open = new Set<FakeBroadcastChannel>();
  /** Posts made on a channel that was already closed. They threw, as in a browser, and reached no one. */
  static readonly lost: { channel: string; type: unknown; callId: unknown }[] = [];
  /** RPC calls dispatched on a channel that no tab posted: what the guard handed PGlite on its own. */
  static readonly injected: { channel: string; method: unknown }[] = [];
  onmessage: ((e: MessageEvent) => unknown) | null = null;
  #closed = false;
  #delivering = false;

  constructor(readonly name: string) {
    super();
    FakeBroadcastChannel.open.add(this);
    this.addEventListener('message', (e) => this.onmessage?.(e as MessageEvent));
  }

  static reset(): void {
    FakeBroadcastChannel.open.clear();
    FakeBroadcastChannel.lost.length = 0;
    FakeBroadcastChannel.injected.length = 0;
  }

  postMessage(data: unknown): void {
    if (this.#closed) {
      const m = asMessage(data);
      FakeBroadcastChannel.lost.push({ channel: this.name, type: m?.type, callId: m?.callId });
      throw new DOMException(
        "Failed to execute 'postMessage' on 'BroadcastChannel': Channel is closed",
        'InvalidStateError',
      );
    }
    for (const other of FakeBroadcastChannel.open) {
      if (other === this || other.name !== this.name) continue;
      setTimeout(() => {
        if (FakeBroadcastChannel.open.has(other)) other.#deliver(data);
      });
    }
  }

  override dispatchEvent(event: Event): boolean {
    const m = asMessage((event as MessageEvent<unknown>).data);
    if (!this.#delivering && m?.type === 'rpc-call') {
      FakeBroadcastChannel.injected.push({ channel: this.name, method: m.method });
    }
    return super.dispatchEvent(event);
  }

  close(): void {
    this.#closed = true;
    FakeBroadcastChannel.open.delete(this);
  }

  #deliver(data: unknown): void {
    this.#delivering = true;
    try {
      this.dispatchEvent(new MessageEvent('message', { data }));
    } finally {
      this.#delivering = false;
    }
  }
}

/** Exclusive Web Locks: a request holds its lock until its callback's promise settles; waiters go in order. */
class FakeLocks {
  readonly #queues = new Map<string, (() => void)[]>();

  request(name: string, callback: () => unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const queue = this.#queues.get(name) ?? [];
      this.#queues.set(name, queue);
      const grant = () =>
        setTimeout(() => {
          void Promise.resolve()
            .then(callback)
            .then(resolve, reject)
            .finally(() => {
              queue.shift();
              queue[0]?.();
            });
        });
      queue.push(grant);
      if (queue.length === 1) grant();
    });
  }
}

const settle = () => new Promise((r) => setTimeout(r, 50));

function nextMessage(
  channel: FakeBroadcastChannel,
  match: (m: Message) => boolean,
): Promise<Message> {
  return new Promise((resolve) => {
    const listener = (e: Event) => {
      const m = asMessage((e as MessageEvent<unknown>).data);
      if (m === null || !match(m)) return;
      channel.removeEventListener('message', listener);
      resolve(m);
    };
    channel.addEventListener('message', listener);
  });
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms),
    ),
  ]);
}

/** Says whether `p` is still pending after the leader has had time to answer it. */
async function stillWaiting(p: Promise<unknown>): Promise<boolean> {
  return (
    (await Promise.race([p.then(() => 'answered'), settle().then(() => 'waiting')])) === 'waiting'
  );
}

/**
 * An in-memory filesystem whose sync to disk takes 30 ms, as IndexedDB's does. PGlite awaits it after every protocol
 * call, so a call that awaits it outlasts the tasks in which the leader hands the lock to the next tab.
 */
class SlowMemoryFS extends MemoryFS {
  override async syncToFs(relaxedDurability?: boolean): Promise<void> {
    await new Promise((r) => setTimeout(r, 30));
    await super.syncToFs(relaxedDurability);
  }
}

/**
 * Runs PGlite 0.6.1's real leader code (`worker()` of db.worker.ts), here in the test, on the PGlite `create` builds:
 * by default an in-memory one whose sync to disk is as slow as IndexedDB's.
 */
async function startLeader(
  id: string,
  create: () => Promise<PGlite> = () => PGlite.create({ fs: new SlowMemoryFS() }),
): Promise<PGlite> {
  const toPage: Message[] = [];
  let onInit: ((e: { data: unknown }) => void) | undefined;
  vi.stubGlobal('postMessage', (m: Message) => toPage.push(m));
  vi.stubGlobal('addEventListener', (type: string, listener: (e: { data: unknown }) => void) => {
    if (type === 'message') onInit = listener;
  });
  let pg: Promise<PGlite> | undefined;
  void worker({ init: () => (pg = create()) });
  onInit?.({ data: { type: 'init', options: { id } } });
  await vi.waitFor(() => expect(toPage.some((m) => m.type === 'leader-now')).toBe(true));
  if (!pg) throw new Error('the leader did not build PGlite');
  return pg;
}

/** A page's side of PGliteWorker: holds its tab-close lock, says it is here, and makes RPCs on its tab channel. */
async function openTab(locks: FakeLocks, leaderId: string, tabId: string) {
  let releaseCloseLock: (() => void) | undefined;
  void locks.request(
    `pglite-tab-close:${tabId}`,
    () => new Promise<void>((r) => (releaseCloseLock = r)),
  );
  const broadcast = new FakeBroadcastChannel(`pglite-broadcast:${leaderId}`);
  const channel = new FakeBroadcastChannel(`pglite-tab:${tabId}`);
  const connected = nextMessage(channel, (m) => m.type === 'connected');
  broadcast.postMessage({ type: 'tab-here', id: tabId });
  await connected;
  let calls = 0;
  const rpc = (method: string, ...args: unknown[]): Promise<Message> => {
    const callId = `${tabId}-${++calls}`;
    const answer = nextMessage(channel, (m) => m.callId === callId);
    channel.postMessage({ type: 'rpc-call', callId, method, args });
    return answer;
  };
  return {
    rpc,
    /** The callId of the last RPC this tab made. */
    get lastCallId(): string {
      return `${tabId}-${calls}`;
    },
    /**
     * One statement, with the RPCs PGliteWorker's exec() makes for it: under the query lock, the query and then a
     * Sync, each in its own `execProtocolStream` call. (The `syncToFs` call it makes outside a transaction is left
     * out.) Returns the answer to the query.
     */
    async exec(sql: string): Promise<Message> {
      await rpc('_acquireQueryLock');
      try {
        await rpc('_handleBlob');
        const answer = await rpc('execProtocolStream', serialize.query(sql));
        await rpc('execProtocolStream', serialize.sync());
        await rpc('_cleanupBlob');
        await rpc('_getWrittenBlob');
        return answer;
      } finally {
        await rpc('_releaseQueryLock');
      }
    },
    /** What closing the page does: its channels close and its tab-close lock is released. */
    close() {
      broadcast.close();
      channel.close();
      releaseCloseLock?.();
    },
  };
}

type Tab = Awaited<ReturnType<typeof openTab>>;

describe('guardLeaderTabChannels', () => {
  const leaders: PGlite[] = [];

  /** The leader of a workspace, guarded as db.worker.ts guards it, with a table `t` to write to. */
  async function startGuardedLeader(id: string) {
    const locks = new FakeLocks();
    vi.stubGlobal('navigator', { locks });
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    guardLeaderTabChannels(globalThis as unknown as TabChannelScope);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pg = await startLeader(id);
    leaders.push(pg);
    await pg.exec('create table t (v text)');
    return {
      pg,
      errors,
      open: (tabId: string) => openTab(locks, id, tabId),
      rows: async () =>
        (await within(pg.query<{ v: string }>('select v from t order by v'), 2000)).rows,
    };
  }

  afterEach(() => {
    // While a lock is stuck close() never returns, so it is not awaited.
    for (const pg of leaders.splice(0)) if (!pg.closed) void pg.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    FakeBroadcastChannel.reset();
  });

  it('is written for PGlite 0.6.1, whose leader internals it depends on', async () => {
    const pkg = JSON.parse(
      await readFile(join(process.cwd(), 'node_modules/@electric-sql/pglite/package.json'), 'utf8'),
    ) as { version: string };
    expect(pkg.version).toBe('0.6.1');
  });

  it('gives back a lock PGlite grants to a tab that already closed, so the tabs opened later still start', async () => {
    const { pg, errors, open } = await startGuardedLeader('facturador-late-transaction-lock');
    const a = await open('a');
    const c = await open('c');
    // Every query takes the transaction lock first. A holds it; C's request waits in the leader.
    expect(await a.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
    void c.rpc('_acquireTransactionLock');
    await settle();
    // C closes while it waits: PGlite's tab-close cleanup runs now, when C holds nothing yet.
    c.close();
    await settle();
    // A lets go, so PGlite grants the lock to C, which is gone and will never give it back.
    expect(await a.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });
    await settle();
    expect(FakeBroadcastChannel.lost).toContainEqual({
      channel: 'pglite-tab:c',
      type: 'rpc-return',
      callId: 'c-1',
    });
    expect(FakeBroadcastChannel.injected).toEqual([
      { channel: 'pglite-tab:c', method: '_releaseTransactionLock' },
    ]);

    const d = await open('d');
    expect(await within(d.rpc('_acquireTransactionLock'), 2000)).toMatchObject({
      type: 'rpc-return',
    });
    expect(await d.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });
    expect(errors).not.toHaveBeenCalled();
    await pg.close(); // close() takes the transaction lock too
  }, 20_000);

  it('gives back a query lock PGlite grants to a tab that already closed', async () => {
    const { pg, errors, open } = await startGuardedLeader('facturador-late-query-lock');
    const a = await open('a');
    const c = await open('c');
    expect(await a.rpc('_acquireQueryLock')).toMatchObject({ type: 'rpc-return' });
    void c.rpc('_acquireQueryLock');
    await settle();
    c.close();
    await settle();
    expect(await a.rpc('_releaseQueryLock')).toMatchObject({ type: 'rpc-return' });
    await settle();
    expect(FakeBroadcastChannel.lost).toContainEqual({
      channel: 'pglite-tab:c',
      type: 'rpc-return',
      callId: 'c-1',
    });
    expect(FakeBroadcastChannel.injected).toEqual([
      { channel: 'pglite-tab:c', method: '_releaseQueryLock' },
    ]);

    const d = await open('d');
    expect(await within(d.rpc('_acquireQueryLock'), 2000)).toMatchObject({ type: 'rpc-return' });
    expect(await d.rpc('_releaseQueryLock')).toMatchObject({ type: 'rpc-return' });
    expect(errors).not.toHaveBeenCalled();
    await pg.close(); // close() takes the query lock too
  }, 20_000);

  /** C's save() in the middle of its transaction: BEGIN, then part of its changes. */
  async function writePart(c: Tab): Promise<void> {
    await c.exec('BEGIN');
    await c.exec("insert into t values ('C partial')");
  }

  /** What C did under the transaction lock before it closed. */
  const unfinished: [string, (c: Tab) => Promise<unknown>][] = [
    ['in the middle of its transaction', writePart],
    [
      'after an error aborted its transaction',
      async (c) => {
        await writePart(c);
        await c.exec('select 1/0');
      },
    ],
    [
      // PGliteWorker's query() sends Parse, Describe, Bind, Describe, Execute, then Sync, one call each.
      'after an error in the middle of a statement, before its Sync',
      async (c) => {
        await writePart(c);
        await c.rpc('_acquireQueryLock');
        await c.rpc('_handleBlob');
        await c.rpc('execProtocolStream', serialize.parse({ text: 'selec 1' }));
      },
    ],
    [
      // Without a transaction too: Postgres rolls back a statement whose Sync never came.
      'in the middle of a single statement, before its Sync',
      async (c) => {
        await c.rpc('_acquireQueryLock');
        await c.rpc('_handleBlob');
        for (const message of [
          serialize.parse({ text: "insert into t values ('C partial')" }),
          serialize.describe({ type: 'S' }),
          serialize.bind(),
          serialize.describe({ type: 'P' }),
          serialize.execute(),
        ]) {
          expect(await c.rpc('execProtocolStream', message)).toMatchObject({ type: 'rpc-return' });
        }
      },
    ],
  ];

  it.each(unfinished)(
    'rolls back the work of a tab that closes holding the lock (%s) before the next tab gets the lock',
    async (_, leaveUnfinished) => {
      const { pg, open, rows } = await startGuardedLeader('facturador-rollback');
      const a = await open('a');
      const c = await open('c');
      // Every query and transaction of C takes the transaction lock first.
      expect(await c.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
      await leaveUnfinished(c);
      // A's save() asks for the lock and waits behind C.
      const aLock = a.rpc('_acquireTransactionLock');
      expect(await stillWaiting(aLock)).toBe(true);

      c.close();
      expect(await within(aLock, 2000)).toMatchObject({ type: 'rpc-return' });
      for (const sql of ['BEGIN', "insert into t values ('A')", 'COMMIT']) {
        expect(await a.exec(sql)).toMatchObject({ type: 'rpc-return' });
      }
      expect(await a.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });

      expect(await rows()).toEqual([{ v: 'A' }]);
      expect(FakeBroadcastChannel.injected).toEqual([
        { channel: 'pglite-tab:c', method: 'execProtocolRaw' },
      ]);
      await pg.close();
    },
    20_000,
  );

  it.each([
    [
      'a select gets its rows',
      'select id from u',
      {
        type: 'rpc-return',
        result: expect.arrayContaining([
          expect.objectContaining({ name: 'dataRow', fields: ['1'] }),
        ]),
      },
    ],
    [
      'an insert that fails gets its error',
      'insert into u values (1)',
      { type: 'rpc-error', error: { message: expect.stringContaining('duplicate key') } },
    ],
  ])(
    'leaves the next tab the answer to its first statement while the rollback still syncs to disk (%s)',
    async (_, sql, answer) => {
      const { pg, open, rows } = await startGuardedLeader('facturador-rollback-answer');
      await pg.exec('create table u (id int primary key); insert into u values (1)');
      const a = await open('a');
      const c = await open('c');
      expect(await c.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
      await writePart(c);
      const aLock = a.rpc('_acquireTransactionLock');
      expect(await stillWaiting(aLock)).toBe(true);

      // The rollback's sync to disk is still running when A gets the lock and sends its first statement.
      c.close();
      expect(await within(aLock, 2000)).toMatchObject({ type: 'rpc-return' });
      expect(await a.exec(sql)).toMatchObject(answer);
      expect(await a.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });

      expect(await rows()).toEqual([]);
      expect(FakeBroadcastChannel.injected).toEqual([
        { channel: 'pglite-tab:c', method: 'execProtocolRaw' },
      ]);
      await pg.close();
    },
    20_000,
  );

  it('rolls back a tab that closes holding the lock with another request for it queued, then gives back the lock PGlite grants that request', async () => {
    const { pg, open, rows } = await startGuardedLeader('facturador-rollback-queued');
    const a = await open('a');
    const c = await open('c');
    expect(await c.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
    await writePart(c);
    // Another query of C's page asks for the lock, then A's save() does.
    const cAgain = c.rpc('_acquireTransactionLock');
    const cAgainId = c.lastCallId;
    expect(await stillWaiting(cAgain)).toBe(true);
    const aLock = a.rpc('_acquireTransactionLock');
    expect(await stillWaiting(aLock)).toBe(true);

    c.close();
    expect(await within(aLock, 2000)).toMatchObject({ type: 'rpc-return' });
    for (const sql of ['BEGIN', "insert into t values ('A')", 'COMMIT']) {
      expect(await a.exec(sql)).toMatchObject({ type: 'rpc-return' });
    }
    expect(await a.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });

    expect(await rows()).toEqual([{ v: 'A' }]);
    expect(FakeBroadcastChannel.lost).toContainEqual({
      channel: 'pglite-tab:c',
      type: 'rpc-return',
      callId: cAgainId,
    });
    expect(FakeBroadcastChannel.injected).toEqual([
      { channel: 'pglite-tab:c', method: 'execProtocolRaw' },
      { channel: 'pglite-tab:c', method: '_releaseTransactionLock' },
    ]);
    await pg.close();
  }, 20_000);

  it.each([
    ['while it waits for the lock', true],
    ['while it is idle', false],
  ])(
    'rolls nothing back when a tab that does not hold the lock closes (%s): the open transaction of another tab stays intact',
    async (_, waiting) => {
      const { pg, open, rows } = await startGuardedLeader('facturador-no-rollback');
      const a = await open('a');
      const c = await open('c');
      // C saves once, so it has held the lock and given it back.
      expect(await c.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
      for (const sql of ['BEGIN', "insert into t values ('C saved')", 'COMMIT']) await c.exec(sql);
      expect(await c.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });
      // A's save() is half done.
      expect(await a.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
      await a.exec('BEGIN');
      await a.exec("insert into t values ('A1')");
      if (waiting) expect(await stillWaiting(c.rpc('_acquireTransactionLock'))).toBe(true);

      c.close();
      await settle();
      expect(pg.isInTransaction()).toBe(true);
      expect(FakeBroadcastChannel.injected).toEqual([]);
      expect(await a.exec("insert into t values ('A2')")).toMatchObject({ type: 'rpc-return' });
      expect(await a.exec('COMMIT')).toMatchObject({ type: 'rpc-return' });
      expect(await a.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });

      expect(await rows()).toEqual([{ v: 'A1' }, { v: 'A2' }, { v: 'C saved' }]);
      // A waiting C is granted the lock after A, and the guard gives it back; nothing else is sent for C.
      expect(FakeBroadcastChannel.injected).toEqual(
        waiting ? [{ channel: 'pglite-tab:c', method: '_releaseTransactionLock' }] : [],
      );
      await pg.close();
    },
    20_000,
  );

  it('quiets only the tab channels: a closed channel of another kind still throws', () => {
    const scope = { BroadcastChannel: FakeBroadcastChannel as unknown as typeof BroadcastChannel };
    guardLeaderTabChannels(scope);
    const broadcast = new scope.BroadcastChannel('pglite-broadcast:x');
    broadcast.close();
    expect(() => broadcast.postMessage({ type: 'leader-here' })).toThrow(/Channel is closed/);

    const tab = new scope.BroadcastChannel('pglite-tab:x');
    tab.close();
    expect(() =>
      tab.postMessage({ type: 'rpc-return', callId: 'x-1', result: null }),
    ).not.toThrow();
  });
});

/**
 * An in-memory filesystem that notes in `log` when each sync to disk starts and when it ends. A sync takes 15 ms, as
 * IndexedDB's does, so a caller that does not await it moves on before its end.
 */
class LoggedMemoryFS extends MemoryFS {
  readonly log: string[] = [];

  override async syncToFs(relaxedDurability?: boolean): Promise<void> {
    this.log.push('sync start');
    await new Promise((r) => setTimeout(r, 15));
    await super.syncToFs(relaxedDurability);
    this.log.push('sync end');
  }
}

/** The text of a message that is one simple Query ('Q', length, text, NUL); null for anything else. */
function queryText(message: Uint8Array): string | null {
  if (message[0] !== 0x51 || message.length < 6) return null;
  const length = new DataView(message.buffer, message.byteOffset, message.byteLength).getInt32(1);
  if (length !== message.length - 1) return null;
  return new TextDecoder().decode(message.subarray(5, message.length - 1));
}

/**
 * Whether `log` shows a sync to disk that started after `after` and ended before `before`: what makes the work done
 * at `after` durable by `before`. Syncs never overlap (PGlite runs them one at a time), so each start pairs with the
 * next end.
 */
function syncedBetween(log: string[], after: string, before: string): boolean {
  const from = log.indexOf(after);
  const to = log.indexOf(before);
  const start = log.indexOf('sync start', from);
  const end = log.indexOf('sync end', start);
  return from !== -1 && to !== -1 && start !== -1 && end !== -1 && end < to;
}

describe('syncOnlyWhenAsked', () => {
  const leaders: PGlite[] = [];
  /** As db.worker.ts builds the leader's PGlite. */
  const relaxedDurability = false;

  /**
   * The leader's PGlite as db.worker.ts builds it, on a LoggedMemoryFS, passed through syncOnlyWhenAsked. `log` also
   * notes `ran COMMIT` when a COMMIT has run in Postgres.
   */
  async function createAppPGlite(fs: LoggedMemoryFS): Promise<PGlite> {
    const pg = await PGlite.create({ fs, relaxedDurability });
    const run = pg.execProtocolRawSync.bind(pg);
    pg.execProtocolRawSync = (message) => {
      const result = run(message);
      if (queryText(message)?.trim().toUpperCase() === 'COMMIT') fs.log.push('ran COMMIT');
      return result;
    };
    return syncOnlyWhenAsked(pg);
  }

  /** The leader as db.worker.ts builds it, guarded too, with a table `t`; the tabs are this spec's fake ones. */
  async function startAppLeader(id: string) {
    const locks = new FakeLocks();
    vi.stubGlobal('navigator', { locks });
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    guardLeaderTabChannels(globalThis as unknown as TabChannelScope);
    const fs = new LoggedMemoryFS();
    const pg = await startLeader(id, () => createAppPGlite(fs));
    leaders.push(pg);
    await pg.exec('create table t (v text)');
    fs.log.length = 0;
    return {
      pg,
      log: fs.log,
      open: (tabId: string) => openTab(locks, id, tabId),
      rows: async () =>
        (await within(pg.query<{ v: string }>('select v from t order by v'), 2000)).rows,
    };
  }

  /**
   * The app for real: a page's PGliteWorker talking, through a fake Worker, to PGlite 0.6.1's `worker()` running the
   * leader as db.worker.ts builds it (guarded too), with a table `t`.
   */
  async function startApp(id: string) {
    vi.stubGlobal('navigator', { locks: new FakeLocks() });
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    guardLeaderTabChannels(globalThis as unknown as TabChannelScope);
    const toLeader: ((e: { data: unknown }) => void)[] = [];
    const page = Object.assign(new EventTarget(), {
      postMessage: (data: unknown) =>
        setTimeout(() => {
          for (const listener of toLeader.splice(0)) listener({ data });
        }),
      terminate: () => undefined,
    });
    vi.stubGlobal('postMessage', (data: unknown) =>
      setTimeout(() => page.dispatchEvent(new MessageEvent('message', { data }))),
    );
    vi.stubGlobal('addEventListener', (type: string, listener: (e: { data: unknown }) => void) => {
      if (type === 'message') toLeader.push(listener);
    });
    const fs = new LoggedMemoryFS();
    let leader: Promise<PGlite> | undefined;
    void worker({ init: () => (leader = createAppPGlite(fs)) });
    const tab = await PGliteWorker.create(page as unknown as Worker, { id });
    await vi.waitFor(() => expect(leader).toBeDefined());
    leaders.push(await (leader as Promise<PGlite>));
    const db = new PgliteDatabase(tab);
    await db.exec('create table t (v text)');
    fs.log.length = 0;
    return { tab, db, log: fs.log };
  }

  /**
   * Database.save() of one row, with the RPCs PGliteWorker makes for it, noting each step in `log` before it runs:
   * the transaction lock; BEGIN, which PGliteWorker runs before it counts itself in the transaction, so a `syncToFs`
   * follows it; a parameterized insert, one `execProtocolStream` per message as tx.query() sends them; COMMIT; the
   * lock back; then save()'s own `syncToFs`. Returns every answer.
   */
  async function save(tab: Tab, log: string[], value: string): Promise<Message[]> {
    const answers: Message[] = [];
    const call = async (method: string, ...args: unknown[]) => {
      answers.push(await tab.rpc(method, ...args));
    };
    const statement = async (messages: Uint8Array[], syncs: boolean) => {
      await call('_acquireQueryLock');
      await call('_handleBlob');
      for (const message of [...messages, serialize.sync()])
        await call('execProtocolStream', message);
      await call('_cleanupBlob');
      if (syncs) await call('syncToFs');
      await call('_getWrittenBlob');
      await call('_releaseQueryLock');
    };
    await call('_acquireTransactionLock');
    log.push('BEGIN');
    await statement([serialize.query('BEGIN')], true);
    log.push('insert');
    await statement(
      [
        serialize.parse({ text: 'insert into t values ($1)' }),
        serialize.describe({ type: 'S' }),
        serialize.bind({ values: [value] }),
        serialize.describe({ type: 'P' }),
        serialize.execute(),
      ],
      false,
    );
    log.push('COMMIT');
    await statement([serialize.query('COMMIT')], false);
    await call('_releaseTransactionLock');
    log.push('save() syncs');
    await call('syncToFs');
    return answers;
  }

  afterEach(() => {
    for (const pg of leaders.splice(0)) if (!pg.closed) void pg.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    FakeBroadcastChannel.reset();
  });

  it("syncs a tab's save() to disk only where the tab asks or a COMMIT ran: after BEGIN, after COMMIT, after save()", async () => {
    const { pg, log, open, rows } = await startAppLeader('facturador-sync-when-asked');
    const a = await open('a');

    const answers = await save(a, log, 'A');

    expect(answers.filter((m) => m.type !== 'rpc-return')).toEqual([]);
    expect(log).toEqual([
      'BEGIN',
      'sync start',
      'sync end',
      'insert',
      'COMMIT',
      'ran COMMIT',
      'sync start',
      'sync end',
      'save() syncs',
      'sync start',
      'sync end',
    ]);
    expect(await rows()).toEqual([{ v: 'A' }]);
    await pg.close();
  }, 20_000);

  it('resolves a save() of the real PGliteWorker only after a sync to disk that started after its COMMIT has ended', async () => {
    const { tab, db, log } = await startApp('facturador-save-durable');

    await db.save(async (tx) => {
      await tx.query('insert into t values ($1)', ['A']);
    });
    log.push('save() resolved');

    expect(syncedBetween(log, 'ran COMMIT', 'save() resolved')).toBe(true);
    expect(await db.query('select v from t')).toEqual([{ v: 'A' }]);
    await tab.close();
  }, 20_000);

  it('puts the COMMIT of a tab that closes before its save() syncs on disk, with no later request', async () => {
    const { pg, log, open, rows } = await startAppLeader('facturador-sync-orphaned-commit');
    const c = await open('c');
    expect(await c.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
    await c.exec('BEGIN');
    await c.exec("insert into t values ('C saved')");
    expect(await c.exec('COMMIT')).toMatchObject({ type: 'rpc-return' });
    expect(await c.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });

    // The page closes before save() sends its syncToFs: no tab asks for anything after this.
    log.push('C closes');
    c.close();
    await settle();

    expect(syncedBetween(log, 'ran COMMIT', 'C closes')).toBe(true);
    expect(log.slice(log.indexOf('C closes'))).toEqual(['C closes']);
    expect(FakeBroadcastChannel.injected).toEqual([]);
    expect(await rows()).toEqual([{ v: 'C saved' }]);
    await pg.close();
  }, 20_000);

  it('keeps every sync choice the leader makes itself: exec() syncs once at the end, an explicit syncToFs is kept, a COMMIT included', async () => {
    const { pg, log, rows } = await startAppLeader('facturador-sync-in-leader');

    await pg.exec("insert into t values ('L')");
    expect(log).toEqual(['sync start', 'sync end']);
    await pg.execProtocolStream(serialize.query('select 1'), { syncToFs: true });
    expect(log).toEqual(['sync start', 'sync end', 'sync start', 'sync end']);
    log.length = 0;
    // transaction() runs its BEGIN outside the transaction (one sync), its COMMIT with an explicit syncToFs: false.
    await pg.transaction(async (tx) => {
      await tx.query('insert into t values ($1)', ['M']);
    });
    expect(log).toEqual(['sync start', 'sync end', 'ran COMMIT']);
    expect(await rows()).toEqual([{ v: 'L' }, { v: 'M' }]);
    await pg.close();
  }, 20_000);

  it('still syncs the rollback of a tab that closes in the middle of its transaction before the next tab gets the lock', async () => {
    const { pg, log, open, rows } = await startAppLeader('facturador-sync-rollback');
    const a = await open('a');
    const c = await open('c');
    expect(await c.rpc('_acquireTransactionLock')).toMatchObject({ type: 'rpc-return' });
    await c.exec('BEGIN');
    await c.exec("insert into t values ('C partial')");
    const aLock = a.rpc('_acquireTransactionLock');
    expect(await stillWaiting(aLock)).toBe(true);
    log.length = 0;

    log.push('C closes');
    c.close();
    expect(await within(aLock, 2000)).toMatchObject({ type: 'rpc-return' });
    expect(log.slice(0, 2)).toEqual(['C closes', 'sync start']);
    expect(await a.rpc('_releaseTransactionLock')).toMatchObject({ type: 'rpc-return' });
    expect((await save(a, [], 'A')).filter((m) => m.type !== 'rpc-return')).toEqual([]);

    expect(await rows()).toEqual([{ v: 'A' }]);
    expect(FakeBroadcastChannel.injected).toEqual([
      { channel: 'pglite-tab:c', method: 'execProtocolRaw' },
    ]);
    await pg.close();
  }, 20_000);
});
