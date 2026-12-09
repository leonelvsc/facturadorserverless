import { type PGlite, protocol } from '@electric-sql/pglite';

/** The part of a worker's global scope that guardLeaderTabChannels replaces. */
export interface TabChannelScope {
  BroadcastChannel: typeof BroadcastChannel;
}

/** PGlite names the channel the leader uses to answer each tab `pglite-tab:<tabId>`. */
const TAB_CHANNEL = 'pglite-tab:';

const ACQUIRE_TRANSACTION_LOCK = '_acquireTransactionLock';
const RELEASE_TRANSACTION_LOCK = '_releaseTransactionLock';

/** PGlite's lock RPCs, each with the RPC that gives the lock back. */
const RELEASES = new Map([
  [ACQUIRE_TRANSACTION_LOCK, RELEASE_TRANSACTION_LOCK],
  ['_acquireQueryLock', '_releaseQueryLock'],
]);

interface RpcMessage {
  type?: unknown;
  callId?: unknown;
  method?: unknown;
}

function asRpc(data: unknown): RpcMessage | null {
  return typeof data === 'object' && data !== null ? (data as RpcMessage) : null;
}

/**
 * The protocol message that ends a closed tab's transaction, whatever its last statement left half done: ROLLBACK,
 * Sync, ROLLBACK, Sync. The first ROLLBACK covers every case but one: if the tab closed after an error in the middle
 * of an extended-protocol statement, Postgres ignores everything until a Sync, so a Sync and a second ROLLBACK follow.
 * A ROLLBACK with no transaction open is only a warning. PGlite runs the four in one go.
 */
function rollbackMessage(): Uint8Array {
  const { query, sync } = protocol.serialize;
  const parts = [query('ROLLBACK'), sync(), query('ROLLBACK'), sync()];
  const message = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    message.set(p, offset);
    offset += p.length;
  }
  return message;
}

/**
 * Works around two bugs in PGlite 0.6.1's leader worker that a closing tab triggers. One can hang every tab of the
 * workspace; the other can commit the closed tab's half-done transaction.
 *
 * The leader's `worker()` serves each tab on a BroadcastChannel `pglite-tab:<tabId>`, with one RPC API per tab.
 * Before every query or transaction, a tab takes the leader's locks (`_acquireTransactionLock`, then
 * `_acquireQueryLock`) and gives them back with the matching `_release…` RPC. In 0.6.1 every query takes the
 * transaction lock first, so the tab that holds it is the only one running statements. When a tab closes, its
 * `pglite-tab-close:<tabId>` lock is freed, and PGlite cleans up: first it closes the tab's channel, then, in a later
 * task, it releases the locks the tab holds at that moment.
 *
 * Hang: PGlite does not cancel a lock request that the tab made and is still waiting for. It grants that lock later,
 * to a tab that is gone. Its answer fails, because `postMessage` on the closed channel throws "Channel is closed" (the
 * error in the console), and no one ever sends the release. From then on every query of every tab waits forever: the
 * open tabs stop answering, and a new tab never gets through `migrate()`, so its page stays blank. A tab that has
 * just started usually still has a query waiting for the lock, so closing it is enough to cause this.
 *
 * Commit: if the tab holds the transaction lock when it closes, it may be in the middle of a transaction (a reload in
 * the middle of `Database.save()`). PGlite's cleanup starts `exec('ROLLBACK')` without awaiting it and then releases
 * the lock. But `exec()` waits for the same lock, behind every request already queued, so the next tab's
 * `transaction()` runs first, inside the closed tab's transaction: its BEGIN is only a warning, and its COMMIT
 * commits the closed tab's partial writes too. If that transaction had failed, the next tab's save fails instead.
 *
 * PGlite looks BroadcastChannel up in the global scope each time it opens a channel. So this replaces it, in the
 * worker's own scope, with a subclass. On a `pglite-tab:` channel, the subclass remembers which method each incoming
 * RPC called, and whether the tab holds the transaction lock: from the answer to its `_acquireTransactionLock` until
 * its `_releaseTransactionLock` arrives.
 * - If an answer cannot be posted because the channel is closed, the tab is gone, so the answer is dropped. If that
 *   answer granted a lock, the subclass hands PGlite the matching release RPC on that channel, as the tab would have
 *   sent it. The tab never ran anything under a lock granted after it closed, so there is nothing to roll back.
 * - When PGlite closes the channel of a tab that holds the transaction lock, the subclass hands PGlite an
 *   `execProtocolRaw` RPC with a ROLLBACK on that channel. It takes no lock, and PGlite runs the ROLLBACK right away,
 *   while the closed tab still holds the lock, so no other tab can be in a transaction then. PGlite's own late
 *   ROLLBACK then finds no transaction open and only warns. A tab that does not hold the lock is never rolled back:
 *   the open transaction, if any, belongs to the tab that holds it.
 * - After the ROLLBACK, the RPC awaits PGlite's sync to disk, which can outlast the lock: by then the next tab may be
 *   in the middle of a statement. So the RPC must not touch PGlite's state after that await. `execProtocolRaw` only
 *   returns the bytes it already has. `execProtocol` would read and reset PGlite's current-query state then, and so
 *   take the next tab's answer: its rows, or its error.
 *
 * One case is left, in PGlite itself: if the tab closes while one of its own protocol calls still awaits the sync to
 * disk, that call resets the current-query state the same way when it wakes up. The next tab's first protocol message
 * (a BEGIN or a Parse in this app) can then lose its answer, which only matters if that message fails. db.worker.ts
 * also applies syncOnlyWhenAsked, so the protocol calls the app's tabs make no longer await a sync, and the app does
 * not hit this case.
 */
export function guardLeaderTabChannels(scope: TabChannelScope): void {
  const Native = scope.BroadcastChannel;
  scope.BroadcastChannel = class GuardedBroadcastChannel extends Native {
    /** callId → method of the RPCs this channel received that PGlite has not answered yet. */
    readonly #unanswered = new Map<string, string>();
    /** The tab was granted the transaction lock and has not asked to release it. */
    #holdsTransactionLock = false;

    constructor(name: string) {
      super(name);
      if (!name.startsWith(TAB_CHANNEL)) return;
      // Added before PGlite's own listener, so the method is known by the time PGlite answers.
      this.addEventListener('message', (e) => {
        const rpc = asRpc(e.data);
        if (
          rpc?.type === 'rpc-call' &&
          typeof rpc.callId === 'string' &&
          typeof rpc.method === 'string'
        ) {
          this.#unanswered.set(rpc.callId, rpc.method);
          if (rpc.method === RELEASE_TRANSACTION_LOCK) this.#holdsTransactionLock = false;
        }
      });
    }

    override postMessage(message: unknown): void {
      const rpc = asRpc(message);
      const callId = typeof rpc?.callId === 'string' ? rpc.callId : null;
      const method = callId === null ? undefined : this.#unanswered.get(callId);
      if (callId !== null) this.#unanswered.delete(callId);
      try {
        super.postMessage(message);
      } catch (e) {
        const closed = e instanceof DOMException && e.name === 'InvalidStateError';
        if (!closed || !this.name.startsWith(TAB_CHANNEL)) throw e;
        const release =
          rpc?.type === 'rpc-return' && method !== undefined ? RELEASES.get(method) : undefined;
        if (release !== undefined) this.#call(`${callId}:released`, release, []);
        return;
      }
      if (rpc?.type === 'rpc-return' && method === ACQUIRE_TRANSACTION_LOCK) {
        this.#holdsTransactionLock = true;
      }
    }

    override close(): void {
      const rollBack = this.#holdsTransactionLock;
      this.#holdsTransactionLock = false;
      super.close();
      if (rollBack) this.#call(`${this.name}:rollback`, 'execProtocolRaw', [rollbackMessage()]);
    }

    /** Hands PGlite an RPC on this channel, as if the tab had sent it. */
    #call(callId: string, method: string, args: unknown[]): void {
      this.dispatchEvent(
        new MessageEvent('message', { data: { type: 'rpc-call', callId, method, args } }),
      );
    }
  };
}

/**
 * Works around a third bug in PGlite 0.6.1's leader worker, one that makes every statement of every tab slow.
 *
 * PGliteWorker's query(), exec() and transaction() send each protocol message of a statement to the leader as its own
 * `execProtocolStream` RPC (Parse, Describe, Bind, Describe, Execute, Sync; or Query, Sync), and ask for no sync to
 * disk (`syncToFs: false`). They sync once, with a `syncToFs` RPC, after a statement that runs outside a transaction,
 * and Database.save() and exec() sync after theirs. But the RPC carries only the message, so the leader's
 * `execProtocolStream` falls back to its default and syncs the database files to IndexedDB after every message. That
 * takes about 15 ms each time in Chrome, so about 120 ms per statement. In the demo, turning sync on with its first
 * cycle took 13 to 16 s, and the e2e gives it 15 s.
 *
 * This makes the PGlite that `worker()` serves skip that sync when the caller gave no `syncToFs`, as the tab asked,
 * with one exception: a COMMIT.
 * - A COMMIT still syncs, and the tab awaits it while it holds the transaction lock. Otherwise, a page that closed
 *   between its COMMIT and save()'s `syncToFs` would leave that commit only in the leader's memory, until some tab
 *   synced. A COMMIT is a lone simple Query whose text is `COMMIT` (any case, an optional `;`), as transaction() sends
 *   it. That costs one more sync per save().
 * - Every sync a tab asks for still runs, and the tab awaits it. save()'s `syncToFs` is the one Database.save() relies
 *   on to persist the transaction before it resolves; the COMMIT sync persists it earlier, under the lock.
 * - An explicit `syncToFs` is kept. PGlite's own calls in the leader always pass one, so they don't change.
 * - The other RPCs don't change either: the guard's `execProtocolRaw` rollback still syncs.
 */
export function syncOnlyWhenAsked(pg: PGlite): PGlite {
  const stream = pg.execProtocolStream.bind(pg);
  pg.execProtocolStream = (message, options = {}) =>
    stream(message, { ...options, syncToFs: options.syncToFs ?? isCommit(message) });
  return pg;
}

const COMMIT = /^\s*commit\s*;?\s*$/i;

/** A lone simple Query message ('Q', its length counting itself, the text, a NUL) whose text is a COMMIT. */
function isCommit(message: Uint8Array): boolean {
  if (message.length < 6 || message[0] !== 0x51 || message[message.length - 1] !== 0) return false;
  const length = new DataView(message.buffer, message.byteOffset, message.byteLength).getInt32(1);
  return (
    length === message.length - 1 && COMMIT.test(new TextDecoder().decode(message.subarray(5, -1)))
  );
}
