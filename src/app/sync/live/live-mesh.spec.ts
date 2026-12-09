import { toBase64 } from '../../crypto/pem';
import type { ApplyResult } from '../../data/repos/sync-apply';
import type { Snapshot } from '../../data/repos/sync-repo';
import type { RemoteEvent } from '../../data/repos/sync-apply';
import { signEvents, verifyEvents } from '../register-identity';
import { encryptBundle, generateGroupKey, openJson, sealJson } from '../sync-crypto';
import { type SyncKeys, bundleAadV2, deriveSyncKeys, signalAad } from '../sync-keys';
import type { HaveVector, OutgoingBundle, SignalKind, SyncEvent } from '../sync-types';
import { TEST_IDS, loadTestIdentities, testIdentity, testIdentityNow } from '../test-registers.spec-util';
import { LIVE_BATCH, MAX_EARLY_PER_ORIGIN, PUSH_DEBOUNCE_MS, UPSTREAM_LAG_MS } from './ebt';
import { type FakeLink, FakeLinkNetwork, type SentMessage } from './fake-link.spec-util';
import { MAX_MESSAGE_BYTES } from './frames';
import { advance, advanceUntil, settle, trackAsyncWork } from './live-clock.spec-util';
import type { LiveStatus, OriginHave } from './live-messages';
import {
  DIGEST_FIRST_MS,
  DIGEST_INTERVAL_MS,
  FAST_POLL_MS,
  HAVE_INTERVAL_MS,
  HELLO_INTERVAL_MS,
  HELLO_OFFER_MAX_AGE_MS,
  LiveMesh,
  type LivePeer,
  ONLINE_WINDOW_MS,
  PEER_FORGET_MS,
  PING_INTERVAL_MS,
  POLL_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  RESYNC_RETRY_MS,
  RETRY_BACKOFF_MS,
} from './live-mesh';
import { MemoryLiveLog, liveEvent } from './memory-live-log.spec-util';
import { MemorySignalHub } from './memory-signals';
import { CONNECT_TIMEOUT_MS } from './peer-link';
import { SIGNAL_MAX_AGE_MS, type SignalBody, openSignal, sealSignal } from './signal-guard';
import type { IncomingSignal, SignalTransport } from './signal-transport';
import { SNAPSHOT_IDLE_MS, type SnapshotSink } from './snapshot';

/**
 * The mesh on fake timers, one MemorySignalHub and one FakeLinkNetwork, with real keys: signals and bundles are sealed
 * and opened with the group's keys, so crypto.subtle (and the bundles' gzip) runs for real, outside the fake clock
 * (live-clock.spec-util.ts: settle, advance, advanceUntil). Each register's log is a MemoryLiveLog.
 */

const CUIT = '20111111112';
/** In ascending order: LOW offers to all of them, and ORIGIN is a register that is never online. */
const [LOW, A, B, C, D, OLD] = TEST_IDS;
const ORIGIN = TEST_IDS[11];
const NAMES: Readonly<Record<string, string>> = { [A]: 'Caja a', [B]: 'Caja b', [C]: 'Caja c', [D]: 'Caja d' };
const START = Date.UTC(2026, 11, 7, 12, 0, 0);
/** The longest from "the backoff allows it" to the offer: the peer's next hello, then this register's next poll. */
const HELLO_LAG_MS = HELLO_INTERVAL_MS + POLL_INTERVAL_MS + 2_000;
/** Long enough for every pair of started registers to link (a hello, a poll, the offer and the answer). */
const MESH_UP_MS = 40_000;

const statusOf = (name: string): LiveStatus => ({
  name,
  puntoVenta: 1,
  caja: null,
  lastInvoice: null,
  pending: 0,
  environment: 'homo',
  visible: true,
  version: '2026.12.07',
});

let keys: SyncKeys;
let groupKey: CryptoKey;
let hub: MemorySignalHub;
let network: FakeLinkNetwork;
let meshes: LiveMesh[];

/** One register: its mesh on the test's hub and network, with a log and a status the test can change. */
class Register {
  /** Date.now() of each poll of the signals route. */
  readonly polls: number[] = [];
  /** What onChange got last, and how many times it was called. */
  changed: LivePeer[] = [];
  changes = 0;
  /** What onApplied got, in order. */
  readonly applied: ApplyResult[] = [];
  readonly log: MemoryLiveLog;
  status: LiveStatus;
  /** What the mesh's status() does: by default a copy of `status`. */
  statusFn: () => Promise<LiveStatus> = async () => ({ ...this.status });
  /** With the resync option: what needed() answers (a finished resync clears it, as finishSnapshot does). */
  needsResync = false;
  /** With the resync option: what snapshot() returns, by default this log's coverage vector and nothing else. */
  snapshotFn: () => Promise<Snapshot> = async () => ({ from: this.id, vector: await this.log.have(), cursor: null, registerEvents: [], rows: [] });
  /** How many times snapshot() was called. */
  snapshots = 0;
  /** One per sink the mesh asked for: the calls it got, in order, and the vector its begin carried. */
  readonly sinks: { calls: string[]; vector: HaveVector }[] = [];
  /** How many times onDone was called. */
  resynced = 0;
  /** The sink's rows() rejects while this holds (a database that cannot write). */
  sinkFails = false;
  /** The sink's end() waits for this before it finishes (a slow finishSnapshot). */
  endGate: Promise<void> | null = null;
  readonly mesh: LiveMesh;
  /** How far this register's clock runs off the server's (the hub's) and the others'; a test may fix it midway. */
  clockMs: number;

  constructor(
    readonly id: string,
    opts: { net?: FakeLinkNetwork; transport?: SignalTransport; own?: number; resync?: boolean; clockMs?: number },
  ) {
    this.clockMs = opts.clockMs ?? 0;
    this.log = new MemoryLiveLog(id, opts.own ?? 1);
    this.status = statusOf(NAMES[id] ?? 'Caja');
    const inner = opts.transport ?? hub.transport();
    this.mesh = new LiveMesh({
      identity: testIdentityNow(id),
      env: 'homo',
      cuit: CUIT,
      groupKey,
      keys,
      signals: {
        send: (s) => inner.send(s),
        poll: (forId, after) => {
          this.polls.push(Date.now());
          return inner.poll(forId, after);
        },
      },
      linkFactory: (opts.net ?? network).factory,
      log: this.log,
      status: () => this.statusFn(),
      onChange: (peers) => {
        this.changed = peers;
        this.changes++;
      },
      onApplied: (r) => this.applied.push(r),
      // A register whose clock runs `clockMs` off the server's (the hub's) and the other registers'.
      now: () => Date.now() + this.clockMs,
      resync: opts.resync
        ? {
            needed: async () => this.needsResync,
            snapshot: () => {
              this.snapshots++;
              return this.snapshotFn();
            },
            fromName: () => this.status.name,
            sink: () => this.sink(),
            onDone: () => this.resynced++,
          }
        : undefined,
    });
    meshes.push(this.mesh);
  }

  /** A sink that records its calls and, at the end, raises this log's coverage to the vector, as finishSnapshot does. */
  private sink(): SnapshotSink {
    const rec = { calls: [] as string[], vector: {} as HaveVector };
    this.sinks.push(rec);
    return {
      begin: async (m) => {
        rec.calls.push(`begin:${m.rows}`);
        rec.vector = m.vector;
      },
      registers: async (events) => {
        rec.calls.push(`registers:${events.length}`);
      },
      rows: async (rows) => {
        rec.calls.push(`rows:${rows.length}`);
        if (this.sinkFails) throw new Error('The rows could not be written');
      },
      end: async () => {
        rec.calls.push('end');
        await this.endGate;
        for (const [origin, seq] of Object.entries(rec.vector)) if (origin !== this.id) this.log.raise(origin, seq);
        this.needsResync = false;
      },
    };
  }
}

const register = (id: string, opts: ConstructorParameters<typeof Register>[1] = {}) => new Register(id, opts);

/** A transport that hands every page's signals out again with the next page, as an overlapping cursor would. */
function redelivering(inner: SignalTransport): SignalTransport {
  let last: IncomingSignal[] = [];
  return {
    send: (s) => inner.send(s),
    poll: async (forId, after) => {
      const page = await inner.poll(forId, after);
      const signals = [...last, ...page.signals];
      last = page.signals;
      return { ...page, signals };
    },
  };
}

const stored = (kind: SignalKind, from?: string) => hub.stored.filter((s) => s.kind === kind && (from === undefined || s.from === from));
const peerOf = (r: Register, id: string): LivePeer | undefined => r.mesh.peers().find((p) => p.registerId === id);
const direct = (r: Register) => r.mesh.peers().filter((p) => p.direct).map((p) => p.registerId);
const linksOf = (id: string, net: FakeLinkNetwork = network): FakeLink[] => net.links().filter((l) => l.selfId === id);
const typeOf = (m: unknown): unknown => (typeof m === 'object' && m !== null ? (m as { type?: unknown }).type : undefined);
const messages = (from: string, to: string, type: string) => network.sent.filter((m) => m.from === from && m.to === to && typeOf(m.message) === type);
const salt = () => toBase64(crypto.getRandomValues(new Uint8Array(16)));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
type SentBundle = SentMessage & { bundle: OutgoingBundle };
/** The bundles among `list` (all sent messages unless said), with their routing fields. */
const bundlesIn = (list: readonly SentMessage[] = network.sent): SentBundle[] =>
  list.filter((m) => typeOf(m.message) === 'bundle').map((m) => ({ ...m, bundle: (m.message as { bundle: OutgoingBundle }).bundle }));
/** Bundles of `origin`'s events sent from `from` to `to`. */
const bundlesOf = (origin: string, from: string, to: string, list?: readonly SentMessage[]) =>
  bundlesIn(list).filter((m) => m.from === from && m.to === to && m.bundle.registerId === origin);
const ranges = (list: SentBundle[]) => list.map((m) => [m.bundle.fromSeq, m.bundle.toSeq]);
/** The origins of the last have `from` sent `to`. */
const lastHave = (from: string, to: string): OriginHave => (messages(from, to, 'have').at(-1)!.message as { origins: OriginHave }).origins;
const haveOf = (m: SentMessage): OriginHave => (m.message as { origins: OriginHave }).origins;

/**
 * `origin`'s events `seqs` (from..to, in order) as `origin` would sign and seal them for a live link, unless `opts` say
 * otherwise (`signer`: another register signs them in its name).
 */
async function seal(origin: string, seqs: number[], opts: { key?: CryptoKey; aad?: string; signer?: string } = {}): Promise<OutgoingBundle> {
  const fromSeq = seqs[0];
  const toSeq = seqs[seqs.length - 1];
  const events: SyncEvent[] = await signEvents(await testIdentity(opts.signer ?? origin), seqs.map((seq) => liveEvent(origin, seq)));
  const sealed = await encryptBundle(opts.key ?? keys.bundles, opts.aad ?? bundleAadV2('homo', CUIT, origin, fromSeq, toSeq), events);
  return { registerId: origin, fromSeq, toSeq, ...sealed };
}
const helloBody = (at = Date.now()): SignalBody => ({ kind: 'hello', session: crypto.randomUUID(), at });
const offerBody = (session: string): SignalBody => ({ kind: 'offer', session, at: Date.now(), sdp: `fake:${session}`, salt: salt() });

/**
 * Posts a signal as `from` would, sealed with `key` (the group's signals key unless said) under the AAD of `env`, and
 * signed by `from`, or by `signer` (null: not signed).
 */
async function post(
  kind: SignalKind,
  from: string,
  to: string | null,
  body: SignalBody,
  opts: { key?: CryptoKey; env?: 'homo' | 'prod'; signer?: string | null } = {},
): Promise<{ iv: string; ct: string }> {
  const signer = opts.signer === null ? undefined : await testIdentity(opts.signer ?? from);
  const sealed = await sealSignal(opts.key ?? keys.signals, signalAad(opts.env ?? 'homo', CUIT, from, to, kind), body, signer);
  await hub.transport().send({ from, to, kind, ...sealed });
  return sealed;
}

describe('LiveMesh', () => {
  beforeAll(async () => {
    await loadTestIdentities();
    groupKey = await generateGroupKey();
    keys = await deriveSyncKeys(groupKey);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    trackAsyncWork();
    hub = new MemorySignalHub();
    network = new FakeLinkNetwork();
    meshes = [];
  });

  afterEach(() => {
    for (const m of meshes) m.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends hello at start and every 30 s, polls every 10 s, and stops both on stop()', async () => {
    const a = register(A);
    a.mesh.start();
    await settle();
    expect(stored('hello', A)).toHaveLength(1);
    expect(a.polls).toEqual([START]);
    const [hello] = stored('hello', A);
    expect(hello.to).toBeNull();
    expect(await openSignal(keys.signals, signalAad('homo', CUIT, A, null, 'hello'), hello, 'hello')).toMatchObject({ kind: 'hello', at: START });

    await advance(HELLO_INTERVAL_MS);
    expect(stored('hello', A)).toHaveLength(2);
    expect(a.polls).toEqual([0, 1, 2, 3].map((n) => START + n * POLL_INTERVAL_MS));
    await advance(2 * HELLO_INTERVAL_MS);
    expect(stored('hello', A)).toHaveLength(4);
    expect(a.polls).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => START + n * POLL_INTERVAL_MS));

    a.mesh.stop();
    expect(vi.getTimerCount()).toBe(0);
    await advance(5 * 60_000);
    expect(hub.stored).toHaveLength(4);
    expect(a.polls).toHaveLength(10);
  });

  it('of two registers that hear each other, only the lower register id sends the offer; an offer from a higher id is ignored', async () => {
    const a = register(A);
    const b = register(B);
    // The higher id starts first: who offers does not depend on it.
    b.mesh.start();
    a.mesh.start();
    await advance(30_000);
    expect(stored('offer').map((s) => [s.from, s.to])).toEqual([[A, B]]);
    expect(stored('answer').map((s) => [s.from, s.to])).toEqual([[B, A]]);
    expect(direct(a)).toEqual([B]);
    expect(direct(b)).toEqual([A]);
    expect(a.changed.map((p) => [p.registerId, p.direct])).toEqual([[B, true]]);
    expect(b.changed.map((p) => [p.registerId, p.direct])).toEqual([[A, true]]);
    expect(network.links().map((l) => [l.selfId, l.role, l.state])).toEqual([
      [A, 'offerer', 'open'],
      [B, 'answerer', 'open'],
    ]);
    // Answers and ICE went to the link of their session.
    expect(network.links().map((l) => l.received.map((s) => s.kind))).toEqual([
      ['answer', 'ice'],
      ['offer', 'ice'],
    ]);

    // An offer from the higher id (an old or broken register) is not taken, and the link stays.
    await post('offer', B, A, offerBody(crypto.randomUUID()));
    await advance(30_000);
    expect(network.links()).toHaveLength(2);
    expect(direct(a)).toEqual([B]);
    expect(stored('answer')).toHaveLength(1);
  });

  it('three registers form three links (a full mesh)', async () => {
    const [c, a, b] = [register(C), register(A), register(B)];
    for (const r of [c, a, b]) r.mesh.start();
    await advance(40_000);
    expect(direct(a)).toEqual([B, C]);
    expect(direct(b)).toEqual([A, C]);
    expect(direct(c)).toEqual([A, B]);
    expect(stored('offer').map((s) => `${s.from}>${s.to}`).sort()).toEqual([`${A}>${B}`, `${A}>${C}`, `${B}>${C}`]);
    expect(network.links()).toHaveLength(6);
    expect(network.links().every((l) => l.state === 'open')).toBe(true);
    expect(network.errors).toEqual([]);
  });

  it('stop() closes every link, and nothing more is sent or signalled', async () => {
    const [a, b, c] = [register(A), register(B), register(C)];
    for (const r of [a, b, c]) r.mesh.start();
    await advance(40_000);
    expect(direct(a)).toEqual([B, C]);
    const signalled = hub.stored.filter((s) => s.from === A).length;
    const sent = network.sent.filter((m) => m.from === A).length;

    a.mesh.stop();
    expect(linksOf(A).map((l) => l.state)).toEqual(['closed', 'closed']);
    expect(a.mesh.peers().some((p) => p.direct)).toBe(false);
    await advance(3 * 60_000);
    expect(hub.stored.filter((s) => s.from === A)).toHaveLength(signalled);
    expect(network.sent.filter((m) => m.from === A)).toHaveLength(sent);
    expect(direct(b)).toEqual([C]);
    expect(direct(c)).toEqual([B]);
  });

  it('drops its own signals, signals that do not open with the signals key, signals older than 2 minutes, and a replayed offer of a closed session', async () => {
    const a = register(A, { transport: redelivering(hub.transport()) });
    a.mesh.start();
    await advance(POLL_INTERVAL_MS);
    // Its own hello came back from the route.
    expect(stored('hello', A)).toHaveLength(1);
    expect(a.mesh.peers()).toEqual([]);

    const other = await deriveSyncKeys(await generateGroupKey());
    await post('hello', LOW, null, helloBody(), { key: other.signals });
    await post('hello', LOW, null, helloBody(), { key: keys.bundles });
    await post('hello', LOW, null, helloBody(), { env: 'prod' });
    // Read at A's next poll, 10 s from now: by then 2 minutes and 1 ms old, or still that far ahead.
    const readAt = Date.now() + POLL_INTERVAL_MS;
    await post('hello', LOW, null, helloBody(readAt - SIGNAL_MAX_AGE_MS - 1));
    await post('hello', LOW, null, helloBody(readAt + SIGNAL_MAX_AGE_MS + 1));
    await advance(POLL_INTERVAL_MS);
    expect(a.mesh.peers()).toEqual([]);

    // A good hello is heard, at the time the server stored it; handed out again with the next page (same signal id), it
    // counts once.
    const saidAt = Date.now();
    await post('hello', LOW, null, helloBody(saidAt));
    await advance(POLL_INTERVAL_MS);
    const heardAt = peerOf(a, LOW)?.lastHelloAt;
    expect(heardAt).toBe(saidAt);
    await advance(POLL_INTERVAL_MS);
    expect(peerOf(a, LOW)?.lastHelloAt).toBe(heardAt);

    // LOW offers (session s1): A answers it. A new offer (s2) replaces that link and closes s1.
    const [s1, s2] = [crypto.randomUUID(), crypto.randomUUID()];
    const offer1 = await post('offer', LOW, A, offerBody(s1));
    await advance(POLL_INTERVAL_MS);
    const [first] = linksOf(A);
    expect(first).toMatchObject({ session: s1, role: 'answerer', peerId: LOW, state: 'connecting' });
    expect(stored('answer', A)).toHaveLength(1);
    const offer2 = await post('offer', LOW, A, offerBody(s2));
    await advance(2 * FAST_POLL_MS);
    expect(first.state).toBe('closed');
    expect(linksOf(A)).toHaveLength(2);
    const second = linksOf(A)[1];
    expect(second).toMatchObject({ session: s2, state: 'connecting' });
    expect(stored('answer', A)).toHaveLength(2);

    // Both offers again, as new signals with their original ciphertext: s1 is closed, s2 already answered.
    await hub.transport().send({ from: LOW, to: A, kind: 'offer', ...offer1 });
    await hub.transport().send({ from: LOW, to: A, kind: 'offer', ...offer2 });
    await advance(2 * FAST_POLL_MS);
    expect(linksOf(A)).toHaveLength(2);
    expect(second.received.filter((s) => s.kind === 'offer')).toHaveLength(1);
    expect(first.received).toHaveLength(1);
    expect(stored('answer', A)).toHaveLength(2);
    expect(network.errors).toEqual([]);
  });

  it("on open both sides send have with each origin's seq and held; have with the status goes again every 5 s", async () => {
    // A covers ORIGIN up to 3 (a snapshot) but holds none of its events.
    const a = register(A, { own: 5 });
    a.log.raise(ORIGIN, 3);
    const b = register(B, { own: 2 });
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    const [la] = linksOf(A);
    const [lb] = linksOf(B);
    expect([la.state, lb.state]).toEqual(['open', 'open']);

    const [fromA] = messages(A, B, 'have');
    const [fromB] = messages(B, A, 'have');
    expect(fromA.at).toBe(la.openedAt);
    expect(fromA.message).toEqual({
      type: 'have',
      origins: { [A]: { seq: 5, held: 5, want: false }, [ORIGIN]: { seq: 3, held: 0, want: false } },
      status: statusOf('Caja a'),
    });
    expect(fromB.at).toBe(lb.openedAt);
    expect(fromB.message).toEqual({ type: 'have', origins: { [B]: { seq: 2, held: 2, want: false } }, status: statusOf('Caja b') });
    expect(peerOf(b, A)?.status).toEqual(statusOf('Caja a'));
    expect(peerOf(a, B)?.status).toEqual(statusOf('Caja b'));

    // Every 5 s, as the log and the status are then: by now A has B's events, which it wants from B. ORIGIN is named
    // by both and held by neither: each wants it from the other, the only register that names it (nothing to send).
    a.status = { ...a.status, pending: 7 };
    a.log.append(1);
    const before = messages(A, B, 'have').length;
    await advance(4 * HAVE_INTERVAL_MS);
    const later = messages(A, B, 'have').slice(before);
    expect(later).toHaveLength(4);
    expect(later.slice(1).map((m, i) => m.at - later[i].at)).toEqual([HAVE_INTERVAL_MS, HAVE_INTERVAL_MS, HAVE_INTERVAL_MS]);
    expect(later[3].message).toEqual({
      type: 'have',
      origins: {
        [A]: { seq: 6, held: 6, want: false },
        [ORIGIN]: { seq: 3, held: 0, want: true },
        [B]: { seq: 2, held: 2, want: true },
      },
      status: { ...statusOf('Caja a'), pending: 7 },
    });
    expect(peerOf(b, A)?.status?.pending).toBe(7);
    expect(messages(B, A, 'have').length).toBeGreaterThanOrEqual(5);
  });

  it('ping every 5 s sets rttMs; 15 s without a pong closes the link and the peer is no longer direct; its next hello reconnects', async () => {
    const a = register(A);
    const b = register(B);
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    expect(direct(a)).toEqual([B]);
    await advance(PING_INTERVAL_MS + 2_000);
    const pings = messages(A, B, 'ping');
    expect(pings.length).toBeGreaterThanOrEqual(2);
    expect(pings.slice(-2).map((m) => m.at).reduce((x, y) => y - x)).toBe(PING_INTERVAL_MS);
    // The pong echoes the ping's time.
    const lastPing = pings[pings.length - 1].message as { t: number };
    expect(messages(B, A, 'pong').map((m) => m.message)).toContainEqual({ type: 'pong', t: lastPing.t });
    for (const [r, id] of [[a, B], [b, A]] as const) {
      const rtt = peerOf(r, id)?.rttMs;
      expect(rtt).toBeTypeOf('number');
      expect(rtt).toBeGreaterThanOrEqual(0);
      expect(rtt).toBeLessThan(100);
    }

    // B's messages stop reaching A: no pong for 15 s closes the link (on both sides).
    network.mute(B, A);
    const mutedAt = Date.now();
    await advance(10_000);
    expect(direct(a)).toEqual([B]);
    await advance(6_000);
    expect(direct(a)).toEqual([]);
    expect(direct(b)).toEqual([]);
    const [first] = linksOf(A);
    expect(first.state).toBe('closed');
    expect(first.closedAt! - mutedAt).toBeGreaterThan(10_000);
    expect(first.closedAt! - mutedAt).toBeLessThanOrEqual(PONG_TIMEOUT_MS + 100);
    expect(peerOf(a, B)?.rttMs).toBeNull();
    expect(a.changed.map((p) => [p.registerId, p.direct, p.rttMs])).toEqual([[B, false, null]]);

    // B's next hello brings a new offer at once: a link that had opened is not a failure.
    network.unmute(B, A);
    const offers = stored('offer', A).length;
    await advanceUntil(() => direct(a).length === 1, HELLO_LAG_MS + 5_000);
    expect(stored('offer', A)).toHaveLength(offers + 1);
    expect(direct(a)).toEqual([B]);
    expect(direct(b)).toEqual([A]);
  });

  it('a link that never opens backs off 30 s, 1 min, 2 min, 4 min, then 10 min before the next offer; an opened link resets it', async () => {
    network.block(A, B);
    const a = register(A);
    const b = register(B);
    a.mesh.start();
    b.mesh.start();
    const offersAt = () => stored('offer', A).map((s) => Date.parse(s.at));
    const offerers = () => linksOf(A).filter((l) => l.role === 'offerer');
    const gapAfter = (n: number) => offersAt()[n] - offerers()[n - 1].closedAt!;

    await advanceUntil(() => offersAt().length === 1, HELLO_LAG_MS);
    // Offers 2 to 6, each after the previous link failed: 30 s, 1, 2, 4 and 10 minutes.
    for (const [i, wait] of RETRY_BACKOFF_MS.entries()) {
      await advanceUntil(() => offersAt().length === i + 2, CONNECT_TIMEOUT_MS + wait + HELLO_LAG_MS);
      expect(gapAfter(i + 1)).toBeGreaterThanOrEqual(wait);
      expect(gapAfter(i + 1)).toBeLessThanOrEqual(wait + HELLO_LAG_MS);
    }
    // The sixth failure waits 10 minutes again (the last step repeats); this time the route is there.
    await advanceUntil(() => offerers()[5].state === 'closed', CONNECT_TIMEOUT_MS + 2_000);
    network.unblock(A, B);
    await advanceUntil(() => offersAt().length === 7, RETRY_BACKOFF_MS[4] + HELLO_LAG_MS);
    expect(gapAfter(6)).toBeGreaterThanOrEqual(RETRY_BACKOFF_MS[4]);
    expect(gapAfter(6)).toBeLessThanOrEqual(RETRY_BACKOFF_MS[4] + HELLO_LAG_MS);
    // B reads the offer at its next poll, A the answer within a second.
    await advanceUntil(() => direct(a).length === 1, POLL_INTERVAL_MS + 2 * FAST_POLL_MS);
    // The higher id never offered; no failed attempt ever opened.
    expect(stored('offer', B)).toHaveLength(0);
    expect(offerers().slice(0, 6).every((l) => l.openedAt === null)).toBe(true);

    // The open link reset the count: closed (an open link closing is no failure), the next hello offers again at
    // once; that attempt fails, and the one after waits 30 s, not 10 minutes.
    network.block(A, B);
    offerers()[6].close();
    const closedAt = Date.now();
    await advanceUntil(() => offersAt().length === 8, HELLO_LAG_MS);
    expect(offersAt()[7] - closedAt).toBeLessThanOrEqual(HELLO_LAG_MS);
    await advanceUntil(() => offersAt().length === 9, CONNECT_TIMEOUT_MS + RETRY_BACKOFF_MS[0] + HELLO_LAG_MS);
    expect(gapAfter(8)).toBeGreaterThanOrEqual(RETRY_BACKOFF_MS[0]);
    expect(gapAfter(8)).toBeLessThanOrEqual(RETRY_BACKOFF_MS[0] + HELLO_LAG_MS);
  });

  it('polls every second while a link is connecting, at most 30 s', async () => {
    // Links that stay connecting for 5 minutes, so the 30 s limit is the mesh's own.
    const slow = new FakeLinkNetwork({ connectTimeoutMs: 5 * 60_000 });
    slow.block(A, B);
    const a = register(A, { net: slow });
    const b = register(B, { net: slow });
    a.mesh.start();
    b.mesh.start();
    await advance(90_000);
    const [link] = linksOf(A, slow);
    expect(link.state).toBe('connecting');
    const t0 = link.createdAt;
    expect(a.polls.filter((t) => t <= t0)).toEqual([START, START + POLL_INTERVAL_MS]);

    const fast = a.polls.filter((t) => t > t0 && t <= t0 + 30_000);
    expect(fast.length).toBeGreaterThanOrEqual(29);
    expect(Math.max(...fast.map((t, i) => t - (i === 0 ? t0 : fast[i - 1])))).toBeLessThanOrEqual(FAST_POLL_MS);
    // Then every 10 s again, though the link is still connecting.
    const after = a.polls.filter((t) => t > t0 + 30_000 + FAST_POLL_MS && t <= t0 + 30_000 + FAST_POLL_MS + 3 * POLL_INTERVAL_MS);
    expect(after).toHaveLength(3);
  });

  it('a message parseLiveMessage refuses is ignored, never thrown', async () => {
    const a = register(A);
    const b = register(B);
    a.mesh.start();
    b.mesh.start();
    await advance(32_000);
    const [lb] = linksOf(B);
    expect(lb.state).toBe('open');
    const status = peerOf(a, B)?.status;
    const seenAt = peerOf(a, B)?.lastMessageAt;
    expect(seenAt).toBeTypeOf('number');
    const pongs = messages(A, B, 'pong').length;

    for (const junk of [
      'hola',
      null,
      42,
      [],
      {},
      { type: 'bye' },
      { type: 'have', origins: { 'not-a-uuid': { seq: 1, held: 1, want: false } }, status: null },
      { type: 'have', origins: { [B]: { seq: 1, held: 2, want: false } }, status: null },
      { type: 'have', origins: {}, status: { name: 'Caja rota' } },
      { type: 'ping', t: -1 },
      { type: 'pong', t: 'ya' },
    ]) {
      await lb.send(junk);
    }
    await advance(1_000);
    expect(network.errors).toEqual([]);
    expect(direct(a)).toEqual([B]);
    expect(peerOf(a, B)?.status).toEqual(status);
    expect(peerOf(a, B)?.lastMessageAt).toBe(seenAt);
    expect(messages(A, B, 'pong')).toHaveLength(pongs);

    // The link still works: a good ping gets its pong.
    await lb.send({ type: 'ping', t: 12_345 });
    await advance(1_000);
    expect(messages(A, B, 'pong').map((m) => m.message)).toContainEqual({ type: 'pong', t: 12_345 });
    expect(network.errors).toEqual([]);
  });

  it('forgets a register with no link that it has not heard from for 10 minutes', async () => {
    const a = register(A);
    a.mesh.start();
    await advance(POLL_INTERVAL_MS);
    // LOW says hello once and is never linked (A never offers to a lower id; LOW never offers).
    await post('hello', LOW, null, helloBody());
    await advance(POLL_INTERVAL_MS);
    expect(a.mesh.peers().map((p) => p.registerId)).toEqual([LOW]);
    const heardAt = peerOf(a, LOW)!.lastHelloAt!;

    // Still there 10 minutes after its hello; gone at the next check (each hello tick), and onChange says so.
    await advanceUntil(() => Date.now() >= heardAt + PEER_FORGET_MS, PEER_FORGET_MS);
    expect(a.mesh.peers().map((p) => p.registerId)).toEqual([LOW]);
    await advance(HELLO_INTERVAL_MS + 1_000);
    expect(a.mesh.peers()).toEqual([]);
    expect(a.changed).toEqual([]);
  });

  it("takes presence from the server's clock: a hello stored 50 s before the poll that reads it brings no offer; a fresh one does, whatever clock stamped it", async () => {
    const a = register(A);
    // B (a higher id: A is the one that offers) said hello 50 s before A starts: A's first poll reads it.
    const said = Date.now();
    await post('hello', B, null, helloBody(said));
    await advance(HELLO_OFFER_MAX_AGE_MS + 10_000);
    a.mesh.start();
    await settle();
    expect(peerOf(a, B)?.lastHelloAt).toBe(said);
    expect(stored('offer', A)).toEqual([]);
    expect(linksOf(A)).toEqual([]);

    // Stamped by a clock a minute behind, but stored now and read at the next poll: fresh, so A offers, and B was
    // there when the server stored it.
    const stamped = Date.now();
    await post('hello', B, null, helloBody(stamped - 60_000));
    await advance(POLL_INTERVAL_MS);
    expect(peerOf(a, B)?.lastHelloAt).toBe(stamped);
    expect(stored('offer', A)).toHaveLength(1);
  });

  it("without the server's time in the answer (an older function), a hello's age is judged on the latest server time the poll saw", async () => {
    const inner = hub.transport();
    const a = register(A, { transport: { send: (s) => inner.send(s), poll: async (f, after) => ({ ...(await inner.poll(f, after)), now: null }) } });
    const said = Date.now();
    await post('hello', B, null, helloBody(said));
    await advance(HELLO_OFFER_MAX_AGE_MS + 10_000);
    await post('hello', C, null, helloBody());
    a.mesh.start();
    await settle();
    // C's hello is the latest the poll saw: B's was stored 50 s before it, so it brings no offer; C's does.
    expect(peerOf(a, B)?.lastHelloAt).toBe(said);
    expect(stored('offer', A).length).toBe(1);
    expect(linksOf(A).map((l) => l.peerId)).toEqual([C]);
  });

  it("judges a hello's age on the server's clock: a register whose clock runs 90 s ahead still offers, links, and reads its peer online", async () => {
    // A (the lower id: the one that offers) runs 90 s ahead of B and of the server: B's hellos look 90 s old by A's clock.
    const a = register(A, { clockMs: 90_000 });
    const b = register(B);
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).includes(B) && direct(b).includes(A), MESH_UP_MS);
    expect(stored('offer', A)).toHaveLength(1);
    // Over the next minutes, each one's last hello from the other is never more than a hello and a poll old on its own
    // clock: online (within 60 s) all along.
    for (let i = 0; i < 12; i++) {
      await advance(POLL_INTERVAL_MS);
      const ageAtA = Date.now() + 90_000 - peerOf(a, B)!.lastHelloAt!;
      const ageAtB = Date.now() - peerOf(b, A)!.lastHelloAt!;
      for (const age of [ageAtA, ageAtB]) {
        expect(age).toBeGreaterThanOrEqual(0);
        expect(age).toBeLessThanOrEqual(HELLO_INTERVAL_MS + POLL_INTERVAL_MS + 1_000);
        expect(age).toBeLessThanOrEqual(ONLINE_WINDOW_MS);
      }
    }
    // 90 s is surely more than 30 s off: A says its clock seems off; B, whose clock is right, does not.
    expect(a.mesh.clockOff()).toBe(true);
    expect(b.mesh.clockOff()).toBe(false);
  });

  it("a register whose clock runs 3 minutes ahead still links (signals are sealed and judged on the server's time) and says its clock seems off until it is fixed", async () => {
    const a = register(A, { clockMs: 180_000 });
    const b = register(B);
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).includes(B) && direct(b).includes(A), MESH_UP_MS + HELLO_INTERVAL_MS);
    expect(a.mesh.clockOff()).toBe(true);
    expect(b.mesh.clockOff()).toBe(false);
    expect(a.changes).toBeGreaterThan(0);

    // The cashier fixes A's clock: the next poll measures it right, the hint goes, and the mesh says so.
    const before = a.changes;
    a.clockMs = 0;
    await advance(POLL_INTERVAL_MS + 1_000);
    expect(a.mesh.clockOff()).toBe(false);
    expect(a.changes).toBeGreaterThan(before);
  });

  it('a register whose clock is off already when its mesh starts says so at its first poll', async () => {
    const a = register(A, { clockMs: 120_000 });
    a.mesh.start();
    await settle();
    expect(a.mesh.clockOff()).toBe(true);
    expect(a.changes).toBeGreaterThan(0);
    // A new run reports it again.
    a.mesh.stop();
    const before = a.changes;
    a.mesh.start();
    await settle();
    expect(a.changes).toBeGreaterThan(before);
  });

  it('perfect clocks and a hello stored 119.5 s before the first poll reads it: no clock hint', async () => {
    const b = register(B);
    b.mesh.start();
    await settle();
    b.mesh.stop();
    await advance(119_500);
    const a = register(A);
    a.mesh.start();
    await settle();
    await advance(POLL_INTERVAL_MS);
    expect(a.mesh.clockOff()).toBe(false);
  });

  it("the first hello of a run is sealed with the server's time: a register 3 minutes off is not dropped at its first hello", async () => {
    const a = register(A, { clockMs: -180_000 });
    const b = register(B);
    b.mesh.start();
    await settle();
    a.mesh.start();
    await settle();
    await advance(POLL_INTERVAL_MS);
    // B heard A's very first hello: it was sealed after A's first poll measured the offset.
    expect(peerOf(b, A)).toBeDefined();
  });

  it('logs a signal refused for its time once per run, with a fixed label and nothing of the signal', async () => {
    const label = '[live] a signal was dropped: its time is more than 2 minutes from this clock';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const aged = () => warn.mock.calls.filter((c) => c[0] === label);
    const a = register(A);
    a.mesh.start();
    await advance(POLL_INTERVAL_MS);
    const oldAndAhead = async () => {
      const readAt = Date.now() + POLL_INTERVAL_MS;
      await post('hello', LOW, null, helloBody(readAt - SIGNAL_MAX_AGE_MS - 1));
      await post('hello', LOW, null, helloBody(readAt + SIGNAL_MAX_AGE_MS + 1));
      await advance(POLL_INTERVAL_MS);
    };
    await oldAndAhead();
    expect(aged()).toEqual([[label]]);
    await oldAndAhead();
    expect(aged()).toHaveLength(1);

    a.mesh.stop();
    a.mesh.start();
    await settle();
    await oldAndAhead();
    expect(aged()).toEqual([[label], [label]]);
    expect(a.mesh.peers()).toEqual([]);
  });

  it('stop() reports the peers once, none of them direct', async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    expect(direct(a)).toEqual([B]);
    const before = a.changes;

    a.mesh.stop();
    expect(a.changes).toBe(before + 1);
    expect(a.changed.map((p) => [p.registerId, p.direct, p.rttMs])).toEqual([[B, false, null]]);
    await advance(60_000);
    expect(a.changes).toBe(before + 1);
  });

  it('drops an answer or ICE batch from another register or for an unknown session, and an answer sent to an answerer', async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    const [la] = linksOf(A);
    const [lb] = linksOf(B);
    expect([la.role, lb.role, la.state, lb.state]).toEqual(['offerer', 'answerer', 'open', 'open']);
    const [ra, rb] = [la.received.length, lb.received.length];
    const answer = (session: string): SignalBody => ({ kind: 'answer', session, at: Date.now(), sdp: `fake:${session}`, salt: salt() });
    const ice = (session: string): SignalBody => ({ kind: 'ice', session, at: Date.now(), candidates: [] });

    // To A, the offerer: an answer and ICE of its session but from C, and ICE from B for a session A never had.
    await post('answer', C, A, answer(la.session));
    await post('ice', C, A, ice(la.session));
    await post('ice', B, A, ice(crypto.randomUUID()));
    // To B, the answerer of that session: an answer, which only an offerer takes.
    await post('answer', A, B, answer(lb.session));
    await advance(POLL_INTERVAL_MS + 1_000);
    expect(la.received).toHaveLength(ra);
    expect(lb.received).toHaveLength(rb);
    expect([la.state, lb.state]).toEqual(['open', 'open']);
    expect(network.errors).toEqual([]);
  });

  it('ignores an offer that carries a joiner id: pairing never comes through the mesh', async () => {
    const a = register(A);
    a.mesh.start();
    await advance(POLL_INTERVAL_MS);
    await post('offer', LOW, A, { ...offerBody(crypto.randomUUID()), joinerId: crypto.randomUUID() } as SignalBody);
    await advance(POLL_INTERVAL_MS);
    expect(linksOf(A)).toEqual([]);
    expect(stored('answer', A)).toEqual([]);
    // The same kind of offer without it is answered.
    await post('offer', LOW, A, offerBody(crypto.randomUUID()));
    await advance(POLL_INTERVAL_MS);
    expect(linksOf(A)).toHaveLength(1);
    expect(stored('answer', A)).toHaveLength(1);
  });

  it('polls every 10 s again once no link is connecting', async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    const [la] = linksOf(A);
    expect(la.state).toBe('open');
    // The fast timer noticed within a second that nothing connects any more.
    const from = Date.now();
    expect(from).toBeGreaterThan(la.openedAt! + 2 * FAST_POLL_MS);
    await advance(4 * POLL_INTERVAL_MS);
    const after = a.polls.filter((t) => t > from);
    expect(after).toHaveLength(4);
    expect(after.slice(1).map((t, i) => t - after[i])).toEqual([POLL_INTERVAL_MS, POLL_INTERVAL_MS, POLL_INTERVAL_MS]);
  });

  it('a pong outside its window leaves rttMs alone', async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    const [la] = linksOf(A);
    const rtt = peerOf(a, B)?.rttMs ?? null;
    // From the future, and from before the link opened: neither is the echo of a ping this link carried.
    la.onMessage!({ type: 'pong', t: Date.now() + 1 });
    la.onMessage!({ type: 'pong', t: la.openedAt! - 1 });
    expect(peerOf(a, B)?.rttMs ?? null).toBe(rtt);
    la.onMessage!({ type: 'pong', t: Date.now() - 7 });
    expect(peerOf(a, B)?.rttMs).toBe(7);
  });

  it('sends status null when status() throws or is malformed, logging it once until it recovers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const [a, b] = [register(A), register(B)];
    a.statusFn = async () => {
      throw new TypeError('caja');
    };
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    const lastStatus = () => (messages(A, B, 'have').at(-1)?.message as { status: unknown }).status;
    expect(messages(A, B, 'have').length).toBeGreaterThan(0);
    expect(lastStatus()).toBeNull();
    expect(peerOf(b, A)?.status).toBeNull();

    // A name longer than any register's: the peer would refuse the whole have, so it goes without a status.
    a.statusFn = async () => ({ ...statusOf('x'.repeat(101)) });
    await advance(HAVE_INTERVAL_MS);
    expect(lastStatus()).toBeNull();
    expect(warn.mock.calls.filter((c) => c[0] === '[live] status failed:')).toEqual([['[live] status failed:', { name: 'TypeError' }]]);

    a.statusFn = async () => statusOf('Caja a');
    // One more second: a message sent at the end of a step reaches the peer in the next one.
    await advance(HAVE_INTERVAL_MS + 1_000);
    expect(lastStatus()).toEqual(statusOf('Caja a'));
    expect(peerOf(b, A)?.status).toEqual(statusOf('Caja a'));
  });

  it('start() after stop() works: a hello at once, and the link comes back', async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advance(30_000);
    expect(direct(a)).toEqual([B]);
    a.mesh.stop();
    await advance(2_000);
    expect(direct(b)).toEqual([]);
    const hellos = stored('hello', A).length;

    a.mesh.start();
    await settle();
    expect(stored('hello', A)).toHaveLength(hellos + 1);
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, HELLO_LAG_MS);
    expect(linksOf(A).filter((l) => l.state === 'open')).toHaveLength(1);
    expect(network.errors).toEqual([]);
  });

  it('digests go 10 s after open and every 5 minutes; with equal have vectors the peer reads equal or different; with different vectors it stays unknown', async () => {
    const [a, b] = [register(A, { own: 2 }), register(B, { own: 3 })];
    const dataOf = () => [peerOf(a, B)?.data, peerOf(b, A)?.data];
    const both = (data: 'equal' | 'different') => () => dataOf().every((d) => d === data);
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, 30_000);
    const [la] = linksOf(A);
    const [lb] = linksOf(B);
    expect([la.state, lb.state]).toEqual(['open', 'open']);
    // Less than 10 s after the links opened: nothing is known yet; meanwhile the exchange brings each log the other's
    // events.
    expect(dataOf()).toEqual([null, null]);
    expect(messages(A, B, 'digest')).toEqual([]);

    await advance(DIGEST_FIRST_MS);
    expect(messages(A, B, 'digest').map((m) => m.at)).toEqual([la.openedAt! + DIGEST_FIRST_MS]);
    expect(messages(B, A, 'digest').map((m) => m.at)).toEqual([lb.openedAt! + DIGEST_FIRST_MS]);
    // What a digest carries: the sender's coverage and a hash per table (by default, each the hash of '').
    expect(messages(A, B, 'digest')[0].message).toEqual({ type: 'digest', have: { [A]: 2, [B]: 3 }, tables: await a.log.digest() });
    await advanceUntil(both('equal'), 2_000);

    // B's product table changes, but A covers events of ORIGIN that B lacks (a snapshot): the vectors differ, so
    // neither side compares, and both keep what they read last.
    b.log.setDigest({ ...(await b.log.digest()), product: 'f'.repeat(64) });
    a.log.raise(ORIGIN, 3);
    await advance(DIGEST_INTERVAL_MS);
    expect(messages(A, B, 'digest').map((m) => m.at)).toEqual([0, 1].map((n) => la.openedAt! + DIGEST_FIRST_MS + n * DIGEST_INTERVAL_MS));
    expect(messages(B, A, 'digest').map((m) => m.at)).toEqual([0, 1].map((n) => lb.openedAt! + DIGEST_FIRST_MS + n * DIGEST_INTERVAL_MS));
    await advance(2_000);
    expect(dataOf()).toEqual(['equal', 'equal']);

    // B covers them too: equal vectors, different tables.
    b.log.raise(ORIGIN, 3);
    await advance(DIGEST_INTERVAL_MS);
    expect(messages(A, B, 'digest')).toHaveLength(3);
    await advanceUntil(both('different'), 2_000);
    expect(a.changed.find((p) => p.registerId === B)?.data).toBe('different');

    // Repaired: equal again at the next digest.
    b.log.setDigest(await a.log.digest());
    await advance(DIGEST_INTERVAL_MS);
    await advanceUntil(both('equal'), 2_000);
    expect(network.errors).toEqual([]);
  });

  it("a register id that a recorded announcement replaced is out of the digest comparison and of the exchange: a register that turned sync off and on gets verdicts, and is never streamed its old id's log", async () => {
    // A turned sync off and on again: its old id OLD is in B's log (and in its coverage), not in A's (turning sync off
    // deleted A's log, and A never takes its own old events back). Both recorded A's announcement replacing OLD.
    const [a, b] = [register(A, { own: 2 }), register(B, { own: 3 })];
    b.log.put(OLD, range(1, 20));
    // Handed to A, they would be recorded nowhere (SyncRepo.applyRemote skips a former own id's events).
    for (const seq of range(1, 20)) a.log.refuse(OLD, seq);
    a.log.replace(OLD);
    b.log.replace(OLD);
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, 30_000);
    await advance(DIGEST_FIRST_MS);
    await advanceUntil(() => peerOf(a, B)?.data === 'equal' && peerOf(b, A)?.data === 'equal', 2_000);
    // A digest says nothing of OLD; A never wants OLD, and B never streams it.
    expect(messages(B, A, 'digest')[0].message).toMatchObject({ have: { [A]: 2, [B]: 3 } });
    await advance(2 * HAVE_INTERVAL_MS);
    expect(messages(A, B, 'have').some((m) => haveOf(m)[OLD]?.want === true)).toBe(false);
    expect(bundlesOf(OLD, B, A)).toEqual([]);
    expect(a.log.seqs(OLD)).toEqual([]);

    // Even asked for it (a peer that does not know OLD was replaced), B does not stream it.
    const c = register(C);
    c.mesh.start();
    await advanceUntil(() => direct(b).includes(C), MESH_UP_MS);
    await advance(2 * HAVE_INTERVAL_MS);
    expect(bundlesOf(OLD, B, C)).toEqual([]);
    expect(network.errors).toEqual([]);
  });

  it('the verdict is for connected registers: it goes when the link closes, and a compare that ends after the close sets nothing', async () => {
    const [a, b] = [register(A), register(B)];
    const dataOf = () => [peerOf(a, B)?.data, peerOf(b, A)?.data];
    const linked = () => direct(a).length === 1 && direct(b).length === 1;
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(linked, 30_000);
    await advance(DIGEST_FIRST_MS);
    await advanceUntil(() => dataOf().every((d) => d === 'equal'), 2_000);

    // The link closes: neither register is connected to the other, so neither says anything of the other's data (its
    // status stays, with "Sin conexión").
    linksOf(A)[0].close();
    await advanceUntil(() => direct(a).length === 0 && direct(b).length === 0, 2_000);
    expect(dataOf()).toEqual([null, null]);
    expect(peerOf(a, B)?.status).not.toBeNull();
    expect(a.changed.find((p) => p.registerId === B)?.data).toBeNull();

    // Linked again (B's next hello). A's reads are held: B's digest arrives, A's compare waits, and the link closes.
    await advanceUntil(linked, HELLO_LAG_MS + 5_000);
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    a.log.beforeDigest = async () => {
      reads++;
      await gate;
    };
    await advanceUntil(() => messages(B, A, 'digest').length === 2 && reads >= 2, DIGEST_FIRST_MS + 2_000);
    linksOf(A).at(-1)!.close();
    await advanceUntil(() => direct(a).length === 0, 2_000);
    release();
    await advance(2_000);
    expect(peerOf(a, B)?.data).toBeNull();
  });

  it("one compare per peer at a time: a digest that arrives while that peer's compare runs is dropped", async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, 30_000);
    // Each log holds the other's event: equal coverage. Still well before the first digest of either side.
    await advanceUntil(() => a.log.seqs(B).length === 1 && b.log.seqs(A).length === 1, 5_000);
    const [lb] = linksOf(B);
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    a.log.beforeDigest = async () => {
      reads++;
      await gate;
    };
    const digest = { type: 'digest', have: await b.log.have(), tables: await b.log.digest() };
    for (let i = 0; i < 3; i++) void lb.send(digest);
    await advance(1_000);
    // The first compare reads A's digest and waits; the two digests behind it are dropped.
    expect(reads).toBe(1);
    expect(peerOf(a, B)?.data).toBeNull();

    release();
    await advanceUntil(() => peerOf(a, B)?.data === 'equal', 2_000);
    expect(reads).toBe(1);
    // Once it ended, the next digest is compared.
    b.log.setDigest({ ...(await b.log.digest()), client: '0'.repeat(64) });
    void lb.send({ ...digest, tables: await b.log.digest() });
    await advanceUntil(() => peerOf(a, B)?.data === 'different', 2_000);
    expect(reads).toBe(2);
  });

  it('digests stop when the link closes', async () => {
    const [a, b] = [register(A), register(B)];
    const digests = () => messages(A, B, 'digest').length + messages(B, A, 'digest').length;
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, 30_000);
    await advance(DIGEST_FIRST_MS);
    expect(digests()).toBe(2);

    // The link closes and cannot open again: no digest goes on the closed link, nor anywhere else.
    network.block(A, B);
    linksOf(A)[0].close();
    await advanceUntil(() => direct(a).length === 0 && direct(b).length === 0, 2_000);
    await advance(2 * DIGEST_INTERVAL_MS);
    expect(digests()).toBe(2);
  });

  it('digests stop after stop(), and no digest timer is left', async () => {
    const [a, b] = [register(A), register(B)];
    const digests = () => messages(A, B, 'digest').length + messages(B, A, 'digest').length;
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, 30_000);
    await advance(DIGEST_FIRST_MS);
    expect(digests()).toBe(2);

    a.mesh.stop();
    b.mesh.stop();
    await advance(1_000);
    expect(vi.getTimerCount()).toBe(0);
    await advance(2 * DIGEST_INTERVAL_MS);
    expect(digests()).toBe(2);
  });

  it('a write between the reads of a digest skips that round, sending nothing and comparing nothing; the next round goes', async () => {
    const [a, b] = [register(A), register(B)];
    a.mesh.start();
    b.mesh.start();
    await advanceUntil(() => direct(a).length === 1 && direct(b).length === 1, 30_000);
    const [la] = linksOf(A);
    // A's log takes a local change while its digest is read: its coverage moved between the reads.
    let writes = 0;
    a.log.beforeDigest = () => {
      if (writes++ === 0) a.log.append(1);
    };
    await advance(DIGEST_FIRST_MS);
    expect(messages(A, B, 'digest')).toEqual([]);
    // B's digest reached A, which now covers an event of its own that B does not have yet: A compared nothing.
    expect(messages(B, A, 'digest')).toHaveLength(1);
    await advance(2_000);
    expect(peerOf(a, B)?.data).toBeNull();

    await advance(DIGEST_INTERVAL_MS);
    expect(messages(A, B, 'digest').map((m) => m.at)).toEqual([la.openedAt! + DIGEST_FIRST_MS + DIGEST_INTERVAL_MS]);
    await advanceUntil(() => peerOf(a, B)?.data === 'equal' && peerOf(b, A)?.data === 'equal', 2_000);
  });

  describe('the exchange (EBT)', () => {
    it('in a full mesh of three, each register wants every origin from that origin, and each event reaches each other register exactly once', async () => {
      const regs = [register(A, { own: 3 }), register(B, { own: 2 }), register(C, { own: 4 })];
      for (const r of regs) r.mesh.start();
      await advance(MESH_UP_MS);
      for (const r of regs) expect(direct(r)).toHaveLength(2);
      const holdsAll = () => regs.every((r) => regs.every((o) => r.log.seqs(o.id).length === o.log.seqs(o.id).length));
      await advanceUntil(holdsAll, 10_000);

      // Each register wants each origin from that origin: never its own, never through a third.
      for (const r of regs) {
        for (const p of regs.filter((x) => x !== r)) {
          const wanted = Object.entries(lastHave(r.id, p.id)).filter(([, e]) => e.want);
          expect(wanted.map(([origin]) => origin), `${r.id} from ${p.id}`).toEqual([p.id]);
        }
      }

      // Once the mesh is up, each new event goes in one bundle per other register, sent by its origin only.
      const mark = network.sent.length;
      regs[0].log.append(5);
      regs[0].mesh.localChange();
      regs[1].log.append(2);
      regs[1].mesh.localChange();
      await advanceUntil(holdsAll, 5_000);
      await advance(2 * HAVE_INTERVAL_MS);
      const later = bundlesIn(network.sent.slice(mark)).map((m) => [m.from, m.to, m.bundle.registerId, m.bundle.fromSeq, m.bundle.toSeq]);
      expect(later.sort()).toEqual(
        [
          [A, B, A, 4, 8],
          [A, C, A, 4, 8],
          [B, A, B, 3, 4],
          [B, C, B, 3, 4],
        ].sort(),
      );
      // From the start, every event reached every other register's log exactly once.
      for (const r of regs) {
        expect(r.log.duplicates()).toEqual([]);
        for (const o of regs.filter((x) => x !== r)) {
          for (const seq of o.log.seqs(o.id)) expect(r.log.delivered(o.id, seq), `${o.id}:${seq} on ${r.id}`).toBe(1);
        }
      }
      expect(regs.every((r) => r.applied.length > 0)).toBe(true);
      expect(network.errors).toEqual([]);
    });

    it("with the A–C link missing (network.block), C wants A from B and A's events reach C through B with no duplicates", async () => {
      network.block(A, C);
      const [a, b, c] = [register(A, { own: 3 }), register(B), register(C)];
      for (const r of [a, b, c]) r.mesh.start();
      await advance(MESH_UP_MS);
      expect(direct(c)).toEqual([B]);
      expect(direct(a)).toEqual([B]);

      a.log.append(600);
      a.mesh.localChange();
      await advanceUntil(() => c.log.seqs(A).length === 603, 30_000);
      expect(lastHave(C, B)[A].want).toBe(true);
      expect(messages(C, A, 'have')).toEqual([]);
      for (const seq of range(1, 603)) expect(c.log.delivered(A, seq)).toBe(1);
      expect(c.log.applies.filter((x) => x.origin === A).flatMap((x) => x.seqs)).toEqual(range(1, 603));
      // Only B ever sent C A's events, and it marked A as seen through B's link.
      const toC = bundlesIn().filter((m) => m.to === C && m.bundle.registerId === A);
      expect(toC.length).toBeGreaterThan(0);
      expect(toC.every((m) => m.from === B)).toBe(true);
      // B is marked seen at most once per 5 s, however many bundles came.
      const seenB = c.log.seen.filter((x) => x.registerId === B).map((x) => x.at);
      expect(seenB.length).toBeGreaterThan(0);
      expect(seenB.slice(1).every((t, i) => t - seenB[i] >= HAVE_INTERVAL_MS)).toBe(true);
      expect(toC.length).toBeGreaterThan(seenB.length);
      expect(network.errors).toEqual([]);
    });

    it("when C's upstream B stays behind D's held for A for more than 3 s, C moves its want for A to D, which streams from C's have; when A connects, C wants A from A", async () => {
      // B and D cannot connect, and A is not running: B and D hold A's first 5 events (from the mailbox, say).
      network.block(B, D);
      const [b, c, d] = [register(B), register(C), register(D)];
      b.log.put(A, range(1, 5));
      d.log.put(A, range(1, 5));
      for (const r of [b, c, d]) r.mesh.start();
      await advance(MESH_UP_MS);
      expect(direct(c)).toEqual([B, D]);
      await advanceUntil(() => c.log.seqs(A).length === 5, 10_000);
      // A tie: the lowest id.
      expect(lastHave(C, B)[A].want).toBe(true);
      expect(lastHave(C, D)[A].want).toBe(false);

      // D gets A's events 6..20; B stays at 5 (it has no link to D, and C has nothing more for it).
      const mark = network.sent.length;
      d.log.put(A, range(6, 20));
      await advanceUntil(() => c.log.seqs(A).length === 20, 20_000);
      const since = network.sent.slice(mark);
      const ahead = since.find((m) => m.from === D && m.to === C && typeOf(m.message) === 'have' && haveOf(m)[A]?.held === 20)!;
      const moved = since.find((m) => m.from === C && m.to === D && typeOf(m.message) === 'have' && haveOf(m)[A]?.want === true)!;
      expect(moved.at - ahead.at).toBeGreaterThan(UPSTREAM_LAG_MS);
      expect(moved.at - ahead.at).toBeLessThanOrEqual(UPSTREAM_LAG_MS + HAVE_INTERVAL_MS + 2_000);
      // B hears at once that C no longer wants A from it; D streams from C's have.
      expect(since.some((m) => m.from === C && m.to === B && m.at === moved.at && typeOf(m.message) === 'have' && haveOf(m)[A]?.want === false)).toBe(true);
      expect(ranges(bundlesOf(A, D, C))).toEqual([[6, 20]]);
      expect(ranges(bundlesOf(A, B, C, since))).toEqual([]);
      // B now gets them through C.
      await advanceUntil(() => b.log.seqs(A).length === 20, 10_000);

      // A connects: C wants A from A at once, and A streams what C lacks.
      const a = register(A, { own: 25 });
      a.mesh.start();
      await advanceUntil(() => direct(c).includes(A) && c.log.seqs(A).length === 25, MESH_UP_MS + 10_000);
      expect(lastHave(C, A)[A].want).toBe(true);
      expect(lastHave(C, D)[A].want).toBe(false);
      expect(ranges(bundlesOf(A, A, C))).toEqual([[21, 25]]);
      for (const seq of range(1, 25)) expect(c.log.delivered(A, seq)).toBe(1);
      expect(network.errors).toEqual([]);
    });

    it("a peer whose coverage of A came from a snapshot (raised, held 0) is not C's upstream for A while B holds A's events, and A's live events still reach C", async () => {
      network.block(A, C);
      const a = register(A, { own: 120 });
      const [b, c, d] = [register(B), register(C), register(D)];
      // D's coverage of A came from a snapshot: it covers A up to 100 and holds none of A's events from seq 1.
      d.log.raise(A, 100);
      for (const r of [a, b, c, d]) r.mesh.start();
      await advance(MESH_UP_MS);
      expect(direct(c)).toEqual([B, D]);
      await advanceUntil(() => c.log.seqs(A).length === 120 && d.log.seqs(A).length === 20, 20_000);
      // D covers all of A's log now (A streamed it 101..120 from its coverage), but holds none of it to relay.
      expect(lastHave(D, C)[A]).toEqual({ seq: 120, held: 0, want: false });
      expect(ranges(bundlesOf(A, A, D))).toEqual([[101, 120]]);
      expect(lastHave(C, B)[A].want).toBe(true);
      expect(lastHave(C, D)[A].want).toBe(false);

      a.log.append(3);
      a.mesh.localChange();
      await advanceUntil(() => c.log.seqs(A).length === 123, 10_000);
      for (const seq of range(1, 123)) expect(c.log.delivered(A, seq)).toBe(1);
      expect(bundlesIn().filter((m) => m.to === C && m.bundle.registerId === A).every((m) => m.from === B)).toBe(true);
      expect(network.errors).toEqual([]);
    });

    it("on open and on a want change the sender streams the wanted origin's missing events in bundles of at most 500, in seq order, stopping at the first event it does not hold", async () => {
      const a = register(A, { own: 1_200 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 1_200, MESH_UP_MS + 10_000);
      expect(ranges(bundlesOf(A, A, B))).toEqual([
        [1, 500],
        [501, 1_000],
        [1_001, 1_200],
      ]);
      expect(b.log.applies.filter((x) => x.origin === A).map((x) => [x.seqs[0], x.seqs.at(-1)])).toEqual([
        [1, 500],
        [501, 1_000],
        [1_001, 1_200],
      ]);

      // B relays ORIGIN (which never connects), and has a gap at 701. C connects only to B and wants ORIGIN from it.
      network.block(A, C);
      b.log.put(ORIGIN, [...range(1, 700), ...range(702, 1_200)]);
      const c = register(C);
      c.mesh.start();
      await advanceUntil(() => c.log.seqs(ORIGIN).length === 700, MESH_UP_MS + 10_000);
      await advance(2 * HAVE_INTERVAL_MS);
      expect(c.log.seqs(ORIGIN)).toEqual(range(1, 700));
      expect(ranges(bundlesOf(ORIGIN, B, C))).toEqual([
        [1, 500],
        [501, 700],
      ]);
      // C gets 701 elsewhere (from the mailbox, say), B never does: once C's have says it covers 701, B goes on past
      // its own gap from there.
      c.log.put(ORIGIN, [701]);
      await advanceUntil(() => c.log.seqs(ORIGIN).length === 1_200, 2 * HAVE_INTERVAL_MS);
      expect(ranges(bundlesOf(ORIGIN, B, C)).at(-1)).toEqual([702, 1_200]);
      expect(ranges(bundlesOf(ORIGIN, B, C))).toHaveLength(3);
      expect(c.log.duplicates()).toEqual([]);
    });

    it('events of one origin are applied in sequence order: 5..9 arriving before 4 wait, then 4..9 apply in one call', async () => {
      // A has no events of its own to stream; the test sends its bundles on A's end of the link.
      const a = register(A, { own: 0 });
      const b = register(B);
      b.log.put(A, range(1, 3));
      a.mesh.start();
      b.mesh.start();
      await advance(MESH_UP_MS);
      const [la] = linksOf(A);
      expect(la.state).toBe('open');

      await la.send({ type: 'bundle', bundle: await seal(A, range(5, 9)) });
      await advance(2_000);
      expect(b.log.applies.filter((x) => x.origin === A)).toEqual([]);
      await la.send({ type: 'bundle', bundle: await seal(A, [4]) });
      await advanceUntil(() => b.log.seqs(A).length === 9, 3_000);
      expect(b.log.applies.filter((x) => x.origin === A).map((x) => x.seqs)).toEqual([range(4, 9)]);
      expect(b.applied.at(-1)).toEqual({ applied: 6, skipped: 0, conflicts: [], quarantined: 0 });
    });

    it('an event the log does not record (quarantined, or refused as malformed) counts as delivered: later ones still apply and nothing is asked again', async () => {
      const a = register(A, { own: 3 });
      const b = register(B);
      b.log.refuse(A, 2);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 2, MESH_UP_MS);
      // B's coverage of A stays at 1 (2 is not recorded), but 3 applied right after it.
      expect(b.log.seqs(A)).toEqual([1, 3]);
      expect((await b.log.have())[A]).toBe(1);
      expect(b.applied.at(-1)).toEqual({ applied: 2, skipped: 0, conflicts: [], quarantined: 1 });
      const mark = network.sent.length;

      // Several 5-second ticks read B's coverage (1) while it expects 4: the expected seq stays at 4.
      await advance(3 * HAVE_INTERVAL_MS);
      a.log.append(2);
      a.mesh.localChange();
      await advanceUntil(() => b.log.seqs(A).length === 4, 5_000);
      await advance(HAVE_INTERVAL_MS);
      // Every 5 s B says, wanting A all along, that it covers A up to the last event handed to its log (3, then 5),
      // though its log's coverage stays at 1, and that it holds 1: a want that turned again would restream from there,
      // not from 1. A never streams 2 again.
      const since = network.sent.slice(mark);
      const haves = since.filter((m) => m.from === B && m.to === A && typeOf(m.message) === 'have').map((m) => haveOf(m)[A]);
      expect(haves.length).toBeGreaterThanOrEqual(3);
      expect(haves.every((e) => e.held === 1 && e.want && (e.seq === 3 || e.seq === 5))).toBe(true);
      expect(haves.at(-1)?.seq).toBe(5);
      expect(ranges(bundlesOf(A, A, B, since))).toEqual([[4, 5]]);
      for (const seq of range(1, 5)) expect(b.log.delivered(A, seq)).toBe(1);
    });

    it('events the mailbox brings move the expected seq up: early events waiting for them apply at the next tick', async () => {
      const a = register(A, { own: 0 });
      const b = register(B);
      b.log.put(A, range(1, 3));
      a.mesh.start();
      b.mesh.start();
      await advance(MESH_UP_MS);
      const [la] = linksOf(A);
      await la.send({ type: 'bundle', bundle: await seal(A, range(5, 9)) });
      await advance(2_000);
      expect(b.log.applies).toEqual([]);
      // The mailbox brings 4 (not through the mesh): within a tick B releases 5..9, and never applies 4 again.
      b.log.put(A, [4]);
      await advanceUntil(() => b.log.seqs(A).length === 9, HAVE_INTERVAL_MS + 2_000);
      expect(b.log.applies.map((x) => x.seqs)).toEqual([range(5, 9)]);
      expect(b.log.delivered(A, 4)).toBe(0);
      // Released by the tick, not by a bundle from a peer: no peer marked seen for it.
      expect(b.log.seen).toEqual([]);
    });

    it('more than 5,000 early events drop the bundle and send have again; streaming resumes from the gap', async () => {
      const a = register(A, { own: 1 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 1, MESH_UP_MS);

      // A's next 500 events are lost on the way (as if the channel had dropped them)...
      network.mute(A, B);
      a.log.append(LIVE_BATCH);
      a.mesh.localChange();
      await advance(1_000);
      network.unmute(A, B);
      expect(ranges(bundlesOf(A, A, B))).toEqual([
        [1, 1],
        [2, 501],
      ]);
      // ...so the 5,100 after them arrive early: B holds 5,000 and refuses the bundle that would hold more.
      const mark = network.sent.length;
      a.log.append(MAX_EARLY_PER_ORIGIN + 100);
      a.mesh.localChange();
      await advanceUntil(() => b.log.seqs(A).length === 5_601, 60_000);

      // B asked again: a have that drops its want for A, right away one that wants it again from its coverage (1).
      const since = network.sent.slice(mark);
      const asks = since.filter((m) => m.from === B && m.to === A && typeOf(m.message) === 'have');
      const off = asks.findIndex((m) => haveOf(m)[A].want === false);
      expect(off).toBeGreaterThanOrEqual(0);
      expect(haveOf(asks[off])[A]).toEqual({ seq: 1, held: 1, want: false });
      expect(haveOf(asks[off + 1])[A]).toEqual({ seq: 1, held: 1, want: true });
      // A streamed again from the gap.
      const again = bundlesOf(A, A, B, network.sent.slice(network.sent.indexOf(asks[off + 1])));
      expect(again[0].bundle.fromSeq).toBe(2);
      for (const seq of range(1, 5_601)) expect(b.log.delivered(A, seq)).toBe(1);
      expect(b.log.applies.filter((x) => x.origin === A).flatMap((x) => x.seqs)).toEqual(range(1, 5_601));
      expect(network.errors).toEqual([]);
    });

    it('a failed apply asks the upstream again at most once per 5 s per origin; once the log takes them, each event applies once', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const a = register(A, { own: 1 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 1, MESH_UP_MS);
      // B's log fails three applies in a row (storage full, say).
      let failures = 3;
      b.log.beforeApply = () => {
        if (failures === 0) return;
        failures--;
        throw new Error('storage full');
      };
      const mark = network.sent.length;
      a.log.append(5);
      a.mesh.localChange();
      await advanceUntil(() => b.log.seqs(A).length === 6, 30_000);
      expect(failures).toBe(0);
      // One ask (a have without the want for A, then one with it) per failure, each at least 5 s after the one before.
      const asks = network.sent
        .slice(mark)
        .filter((m) => m.from === B && m.to === A && typeOf(m.message) === 'have' && haveOf(m)[A]?.want === false);
      expect(asks).toHaveLength(3);
      expect(asks.slice(1).map((m, i) => m.at - asks[i].at >= HAVE_INTERVAL_MS)).toEqual([true, true]);
      for (const seq of range(1, 6)) expect(b.log.delivered(A, seq)).toBe(1);
      expect(warn.mock.calls.filter((call) => call[0] === '[live] apply failed:')).toEqual([['[live] apply failed:', { name: 'Error' }]]);
    });

    it('a bundle dropped in the middle (it does not decrypt) is streamed again within one tick', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const a = register(A, { own: 1 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 1, MESH_UP_MS);
      // The second bundle of the next push arrives damaged (still base64, but it opens with no key).
      let damaged = false;
      network.tamper(A, B, (m) => {
        const bundle = (m as { bundle?: OutgoingBundle }).bundle;
        if (damaged || bundle?.fromSeq !== 502) return m;
        damaged = true;
        return { type: 'bundle', bundle: { ...bundle, ct: 'AAAAAAAAAAAAAAAAAAAAAAAA' } };
      });
      const mark = network.sent.length;
      a.log.append(1_500);
      a.mesh.localChange();
      await advanceUntil(() => damaged && b.log.seqs(A).length === 501, 5_000);
      const droppedAt = Date.now();
      // 1002..1501 wait for the gap; the next tick asks A again, and A streams from 502.
      await advanceUntil(() => b.log.seqs(A).length === 1_501, HAVE_INTERVAL_MS + 2_000);
      expect(Date.now() - droppedAt).toBeLessThanOrEqual(HAVE_INTERVAL_MS + 2_000);
      expect(bundlesOf(A, A, B, network.sent.slice(mark)).filter((m) => m.bundle.fromSeq === 502)).toHaveLength(2);
      for (const seq of range(1, 1_501)) expect(b.log.delivered(A, seq)).toBe(1);
    });

    it('a bundle whose events the log already covers (the mailbox brought them meanwhile) never reaches the log', async () => {
      const a = register(A, { own: 0 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advance(MESH_UP_MS);
      const [la] = linksOf(A);
      // B's first apply is under way (held)...
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let entered = false;
      b.log.beforeApply = async () => {
        if (entered) return;
        entered = true;
        await gate;
      };
      await la.send({ type: 'bundle', bundle: await seal(A, [1, 2, 3]) });
      await advance(1_000);
      expect(entered).toBe(true);
      // ...while 4..6 wait behind it, the mailbox brings 1..6, and a have tick reads that.
      await la.send({ type: 'bundle', bundle: await seal(A, [4, 5, 6]) });
      b.log.put(A, range(1, 6));
      await advance(HAVE_INTERVAL_MS);
      release();
      await advance(1_000);
      // The apply under way went on; 4..6 never reached the log.
      expect(b.log.applies.map((x) => x.seqs)).toEqual([[1, 2, 3]]);
      expect(b.log.delivered(A, 4)).toBe(0);
    });

    it('two relays of a busy origin with have ticks a second apart: no switch, as this register has what the fresher have says', async () => {
      network.block(A, C);
      const [a, b, c] = [register(A, { own: 1 }), register(B), register(C)];
      for (const r of [a, b, c]) r.mesh.start();
      // D starts a second later: its haves reach C a second after B's, so either one's is often the fresher.
      await advance(1_000);
      const d = register(D);
      d.mesh.start();
      await advance(MESH_UP_MS);
      expect(direct(c)).toEqual([B, D]);
      await advanceUntil(() => c.log.seqs(A).length === 1, 10_000);
      // Whichever have named A first is C's upstream for it; the other relay is the one whose haves are fresher.
      const upstream = lastHave(C, B)[A].want ? B : D;
      const other = upstream === B ? D : B;
      expect(lastHave(C, upstream)[A].want).toBe(true);
      expect(lastHave(C, other)[A].want).toBe(false);
      const mark = network.sent.length;
      // A logs an event every second for 30 s.
      for (let i = 0; i < 30; i++) {
        a.log.append(1);
        a.mesh.localChange();
        await advance(1_000);
      }
      const since = network.sent.slice(mark);
      const haves = (from: string) => since.filter((m) => m.from === from && m.to === C && typeOf(m.message) === 'have');
      // The other relay's have was often ahead of the upstream's last one...
      const ahead = haves(other).filter((m) => {
        const last = haves(upstream).filter((x) => x.at <= m.at).at(-1);
        return last !== undefined && haveOf(m)[A].held > haveOf(last)[A].held;
      });
      expect(ahead.length).toBeGreaterThanOrEqual(2);
      // ...but C never moved its want for A to it.
      expect(since.some((m) => m.from === C && m.to === other && typeOf(m.message) === 'have' && haveOf(m)[A]?.want === true)).toBe(false);
      expect(lastHave(C, upstream)[A].want).toBe(true);
      await advanceUntil(() => c.log.seqs(A).length === 31, 10_000);
      expect(c.log.duplicates()).toEqual([]);
    });

    it('a bundle the link refuses leaves the send mark where it was: the next push sends those events again', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const a = register(A, { own: 1 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 1, MESH_UP_MS);
      network.failSends(A, B, 1, 'bundle');
      const mark = network.sent.length;
      a.log.append(3);
      a.mesh.localChange();
      await advanceUntil(() => b.log.seqs(A).length === 4, HAVE_INTERVAL_MS + 2_000);
      expect(ranges(bundlesOf(A, A, B, network.sent.slice(mark)))).toEqual([[2, 4]]);
      for (const seq of range(1, 4)) expect(b.log.delivered(A, seq)).toBe(1);
    });

    it("a want that turns false and true again while a bundle is being prepared streams from the peer's new coverage", async () => {
      const a = register(A, { own: 10 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === 10, MESH_UP_MS);
      // A second after a have tick: B's own next have is 4 s away.
      await advanceUntil(() => (Date.now() - START) % HAVE_INTERVAL_MS === 1_000, HAVE_INTERVAL_MS);
      const mark = network.sent.length;
      // A's next push stops at its log read, about to bundle 11..15...
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held = false;
      a.log.beforeEvents = async () => {
        if (held) return;
        held = true;
        await gate;
      };
      a.log.append(5);
      a.mesh.localChange();
      await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
      await settle();
      expect(held).toBe(true);
      // ...when B asks again from 4 (as after a lost bundle): a have without the want for A, then one with it.
      const [lb] = linksOf(B);
      const origins = (seq: number, want: boolean): OriginHave => ({ [B]: { seq: 1, held: 1, want: false }, [A]: { seq, held: seq, want } });
      await lb.send({ type: 'have', origins: origins(4, false), status: null });
      await lb.send({ type: 'have', origins: origins(4, true), status: null });
      await vi.advanceTimersByTimeAsync(10);
      await settle();
      release();
      await settle();
      // The bundle prepared for the old mark is not sent: A streams from 4.
      expect(ranges(bundlesOf(A, A, B, network.sent.slice(mark)))).toEqual([[5, 15]]);
      await advanceUntil(() => b.log.seqs(A).length === 15, 3_000);
      for (const seq of range(1, 15)) expect(b.log.delivered(A, seq)).toBe(1);
    });

    it('a local change, or an applied event of an origin a peer wants from this register, is pushed within 300 ms; three changes give one bundle', async () => {
      network.block(A, C);
      const [a, b, c] = [register(A), register(B), register(C)];
      for (const r of [a, b, c]) r.mesh.start();
      await advance(MESH_UP_MS);
      await advanceUntil(() => b.log.seqs(A).length === 1 && c.log.seqs(A).length === 1, 10_000);
      // A second after a have tick, so the 5-second catch-up stays out of the way.
      await advanceUntil(() => (Date.now() - START) % HAVE_INTERVAL_MS === 1_000, HAVE_INTERVAL_MS);
      const mark = network.sent.length;
      const changedAt = Date.now();
      for (let i = 0; i < 3; i++) {
        a.log.append(1);
        a.mesh.localChange();
        await vi.advanceTimersByTimeAsync(100);
        await settle();
      }
      const toB = bundlesOf(A, A, B, network.sent.slice(mark));
      expect(ranges(toB)).toEqual([[2, 4]]);
      expect(toB[0].at - changedAt).toBe(PUSH_DEBOUNCE_MS);

      // B applies them and pushes them on to C (which wants A from B) within 300 ms of the apply. In steps of 100 ms,
      // so the clock does not run past a push whose sealing (real crypto) is still under way.
      for (let t = 0; t < 3_000 && c.log.seqs(A).length < 4; t += 100) {
        await vi.advanceTimersByTimeAsync(100);
        await settle();
      }
      expect(c.log.seqs(A)).toHaveLength(4);
      const appliedAt = b.log.applies.find((x) => x.origin === A && x.seqs[0] === 2)!.at;
      const toC = bundlesOf(A, B, C, network.sent.slice(mark));
      expect(ranges(toC)).toEqual([[2, 4]]);
      expect(toC[0].at - appliedAt).toBeGreaterThanOrEqual(0);
      expect(toC[0].at - appliedAt).toBeLessThanOrEqual(PUSH_DEBOUNCE_MS);
      expect(network.errors).toEqual([]);
    });

    it('a bundle that does not decrypt with the bundles key is dropped', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const a = register(A, { own: 0 });
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advance(MESH_UP_MS);
      const [la] = linksOf(A);
      const other = await deriveSyncKeys(await generateGroupKey());
      const bad: OutgoingBundle[] = [
        // Another group's bundles key.
        await seal(A, [1, 2], { key: other.bundles }),
        // The group key itself, which only derives keys.
        await seal(A, [1, 2], { key: groupKey }),
        // Another purpose key of the same group.
        await seal(A, [1, 2], { key: keys.signals }),
        // Routing fields that are not what it was sealed for: the range, the register, the environment.
        { ...(await seal(A, [1, 2])), toSeq: 3 },
        { ...(await seal(A, [1, 2])), registerId: ORIGIN },
        await seal(A, [1, 2], { aad: bundleAadV2('prod', CUIT, A, 1, 2) }),
      ];
      for (const bundle of bad) await la.send({ type: 'bundle', bundle });
      await advance(2_000);
      expect(b.log.applies).toEqual([]);
      expect(b.applied).toEqual([]);
      expect(direct(b)).toEqual([A]);
      expect(network.errors).toEqual([]);
      // Logged by name only, once until a bundle decrypts again.
      expect(warn.mock.calls.filter((call) => call[0] === '[live] bundle failed:')).toEqual([['[live] bundle failed:', { name: 'BundleDecryptError' }]]);

      await la.send({ type: 'bundle', bundle: await seal(A, [1, 2]) });
      await advanceUntil(() => b.log.seqs(A).length === 2, 3_000);
    });

    it('every bundle carries its origin\'s own proofs, relayed ones included', async () => {
      const [a, b, c] = [register(A, { own: 3 }), register(B), register(C)];
      network.block(A, C);
      for (const r of [a, b, c]) r.mesh.start();
      await advanceUntil(() => c.log.seqs(A).length === 3, MESH_UP_MS + 20_000);
      expect(bundlesOf(A, A, C)).toEqual([]);
      const relayed = await c.log.events(A, 0, 10);
      expect(relayed.every((e) => e.sig !== undefined)).toBe(true);
      expect(await verifyEvents(A, relayed)).toBe(true);
      expect([a, b, c].flatMap((r) => r.applied.flatMap((x) => x.conflicts))).toEqual([]);
    });

    it("a bundle its origin did not sign is dropped and reported once; its sender is trusted with no one's events, and the real ones come from another register", async () => {
      // B relays ORIGIN's log to C, but changed an event on the way. D holds the real log.
      const [b, c, d] = [register(B, { own: 0 }), register(C, { own: 0 }), register(D, { own: 0 })];
      b.log.put(ORIGIN, range(1, 3));
      const tampered = await signEvents(await testIdentity(B), [liveEvent(ORIGIN, 2, { code: 'X', price: 1 })]);
      b.log.record(ORIGIN, tampered[0]);
      b.mesh.start();
      c.mesh.start();
      await advanceUntil(() => c.applied.length === 1, MESH_UP_MS + 20_000);
      const bad = { registerId: ORIGIN, seq: 1, kind: null, entityId: null, reason: 'bad_signature' };
      expect(c.applied).toEqual([{ applied: 0, skipped: 0, conflicts: [bad], quarantined: 0 }]);
      expect(c.log.seqs(ORIGIN)).toEqual([]);
      expect(direct(c)).toEqual([B]);
      // Not asked again, whatever it still claims to hold.
      await advance(3 * HAVE_INTERVAL_MS);
      expect(lastHave(C, B)[ORIGIN]?.want ?? false).toBe(false);
      expect(c.applied.flatMap((r) => r.conflicts)).toEqual([bad]);

      d.log.put(ORIGIN, range(1, 3));
      d.mesh.start();
      await advanceUntil(() => c.log.seqs(ORIGIN).length === 3, MESH_UP_MS + 20_000);
      expect((await c.log.events(ORIGIN, 1, 1))[0].payload).toEqual(liveEvent(ORIGIN, 2).payload);
      expect(network.errors).toEqual([]);
    });

    it("a member that sends another online register's events as its own making is refused, and that register's still arrive", async () => {
      const [a, b] = [register(A, { own: 0 }), register(B)];
      const c = register(C);
      for (const r of [a, b, c]) r.mesh.start();
      await advance(MESH_UP_MS);
      const bToC = linksOf(B).find((l) => l.peerId === C)!;
      await bToC.send({ type: 'bundle', bundle: await seal(A, [1, 2], { signer: B }) });
      await bToC.send({ type: 'bundle', bundle: await seal(A, [1, 2], { signer: B }) });
      await advance(2_000);
      expect(c.log.seqs(A)).toEqual([]);
      expect(c.applied.flatMap((r) => r.conflicts).map((x) => [x.registerId, x.seq, x.reason])).toEqual([[A, 1, 'bad_signature']]);
      a.log.append(2);
      a.mesh.localChange();
      await advanceUntil(() => c.log.seqs(A).length === 2, 5_000);
      expect(await verifyEvents(A, await c.log.events(A, 0, 2))).toBe(true);
    });

    it('a run whose sealed bundle would pass the 4 MiB message limit goes in smaller bundles; 500 ordinary events go in one', async () => {
      // 16 KB of random base64 per event: 500 of them gzip to well over 4 MiB.
      const big = (seq: number) => ({ code: `G-${seq}`, blob: toBase64(crypto.getRandomValues(new Uint8Array(12_000))) });
      const a = register(A, { own: 0 });
      a.log.append(LIVE_BATCH, big);
      const b = register(B);
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.log.seqs(A).length === LIVE_BATCH, MESH_UP_MS + 20_000);
      const sent = bundlesOf(A, A, B);
      expect(sent.length).toBeGreaterThan(1);
      for (const m of sent) expect(JSON.stringify(m.message).length).toBeLessThan(MAX_MESSAGE_BYTES - 1_000);
      expect(sent.flatMap((m) => range(m.bundle.fromSeq, m.bundle.toSeq))).toEqual(range(1, LIVE_BATCH));

      // Invoice-sized events (about 1.5 KB of JSON each): 500 of them are one bundle, far below the limit.
      const invoiceLike = (seq: number) => ({
        id: liveEvent(A, seq).entityId, kind: 'factura', letter: 'B', cbte_tipo: 6, pto_vta: 3, nro: seq, cbte_fch: '2026-12-07',
        status: 'authorized', environment: 'homo', doc_tipo: 99, doc_nro: '0', condicion_iva_receptor_id: 5,
        receiver_name: `Cliente ${seq} con un nombre bastante largo para la prueba`, total: `${1000 + seq}.00`, neto: `${826 + seq}.45`,
        iva: '173.55', exento: '0.00', no_gravado: '0.00', alicuotas: [{ ivaId: 5, base: 82645 + seq, importe: 17355 }],
        cae: `7612345678${String(seq).padStart(4, '0')}`, cae_vto: '2026-12-17', observations: [], errors: [],
        qr_url: `https://www.afip.gob.ar/fe/qr/?p=${toBase64(crypto.getRandomValues(new Uint8Array(300)))}`,
        review_note: null, associated_invoice_id: null, created_at: new Date(START + seq).toISOString(),
      });
      const mark = network.sent.length;
      a.log.append(LIVE_BATCH, invoiceLike);
      a.mesh.localChange();
      await advanceUntil(() => b.log.seqs(A).length === 2 * LIVE_BATCH, 5_000);
      const ordinary = bundlesOf(A, A, B, network.sent.slice(mark));
      expect(ranges(ordinary)).toEqual([[LIVE_BATCH + 1, 2 * LIVE_BATCH]]);
      expect(JSON.stringify(ordinary[0].message).length).toBeLessThan(MAX_MESSAGE_BYTES / 4);
    });
  });

  describe('signed signals', () => {
    it('a hello or offer that its register did not sign is dropped: no one is online, or answered, in another register\'s name', async () => {
      const b = register(B);
      b.mesh.start();
      await advance(1_000);
      for (const signer of [C, null]) {
        await post('hello', A, null, helloBody(), { signer });
        await post('offer', A, B, offerBody(crypto.randomUUID()), { signer });
      }
      // From before signatures: an id no one can sign for.
      const before = '6f1c1b8e-0000-4000-8000-00000000000a';
      await post('hello', before, null, helloBody(), { signer: A });
      await advance(POLL_INTERVAL_MS + 1_000);
      expect(b.mesh.peers()).toEqual([]);
      expect(network.links()).toEqual([]);

      await post('hello', A, null, helloBody());
      await advance(POLL_INTERVAL_MS);
      expect(b.mesh.peers().map((p) => p.registerId)).toEqual([A]);
    });

    it('a signature is good for one signal only: not for another kind, receiver or body', async () => {
      const b = register(B);
      b.mesh.start();
      await advance(1_000);
      const session = crypto.randomUUID();
      const aad = (to: string | null, kind: SignalKind) => signalAad('homo', CUIT, A, to, kind);
      const toC = await sealSignal(keys.signals, aad(C, 'offer'), offerBody(session), await testIdentity(A));
      // C opens A's offer to it (it holds the group's key) and posts it to B, re-sealed as it is or with its own SDP.
      const { sig, ...body } = (await openJson(keys.signals, aad(C, 'offer'), toC)) as Record<string, unknown>;
      for (const forged of [{ ...body, sig }, { ...body, sdp: 'fake:other', sig }]) {
        await hub.transport().send({ from: A, to: B, kind: 'offer', ...(await sealJson(keys.signals, aad(B, 'offer'), forged)) });
      }
      await advance(POLL_INTERVAL_MS);
      expect(b.mesh.peers()).toEqual([]);
      expect(network.links()).toEqual([]);
    });
  });

  describe('resync over the mesh', () => {
    /** Row event `n` of a snapshot: a product of ORIGIN's. */
    const snapshotRow = (n: number): RemoteEvent => ({ registerId: ORIGIN, event: originEvents[n - 1] });
    let originEvents: SyncEvent[];
    beforeAll(async () => {
      originEvents = await signEvents(await testIdentity(ORIGIN), range(1, 1_200).map((n) => liveEvent(ORIGIN, n)));
    });
    const requests = (from?: string, to?: string) =>
      network.sent.filter((m) => typeOf(m.message) === 'resync-request' && (from === undefined || m.from === from) && (to === undefined || m.to === to));
    const snapshotTraffic = (from: string) => network.sent.filter((m) => m.from === from && String(typeOf(m.message)).startsWith('snapshot-'));
    const openLinkOf = (from: string, to: string) => linksOf(from).find((l) => l.peerId === to && l.state === 'open')!;

    it('a register that needs a resync sends resync-request once, on the first open link, and asks again on another link if that one closes midway', async () => {
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      b.needsResync = true;
      // A's transfer to B is cut midway: B gets its rows but never its end.
      a.snapshotFn = async () => ({ from: A, vector: await a.log.have(), cursor: null, registerEvents: [], rows: range(1, 1_200).map(snapshotRow) });
      network.tamper(A, B, (m) => (typeOf(m) === 'snapshot-end' ? null : m));
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.sinks[0]?.calls.includes('rows:200') === true, MESH_UP_MS);
      expect(requests()).toEqual([expect.objectContaining({ from: B, to: A })]);
      expect(a.snapshots).toBe(1);
      expect(b.sinks[0].calls).toEqual(['begin:1200', 'rows:500', 'rows:500', 'rows:200']);

      // C comes online meanwhile: a resync is running, so B does not ask C, not at its link's open nor at a tick.
      const c = register(C, { resync: true });
      c.mesh.start();
      await advanceUntil(() => direct(b).includes(C), MESH_UP_MS);
      await advance(3 * HAVE_INTERVAL_MS);
      expect(requests()).toHaveLength(1);

      // The A–B link closes midway: B asks C at once, and C's transfer completes.
      openLinkOf(A, B).close();
      await advanceUntil(() => b.resynced === 1, 5_000);
      expect(requests()).toEqual([expect.objectContaining({ from: B, to: A }), expect.objectContaining({ from: B, to: C })]);
      expect(c.snapshots).toBe(1);
      expect(b.sinks.map((s) => s.calls)).toEqual([['begin:1200', 'rows:500', 'rows:500', 'rows:200'], ['begin:0', 'end']]);
      expect(b.needsResync).toBe(false);
      // Done: no more requests, whatever links open again or ticks go by.
      await advanceUntil(() => direct(b).includes(A), MESH_UP_MS + HELLO_INTERVAL_MS);
      await advance(3 * HAVE_INTERVAL_MS);
      expect(requests()).toHaveLength(2);
      // Only B ever asked: A and C did not need one.
      expect(requests().every((m) => m.from === B)).toBe(true);
      expect(network.errors).toEqual([]);
    });

    it('a transfer whose link closed midway waits before it asks the same register again', async () => {
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      b.needsResync = true;
      a.snapshotFn = async () => ({ from: A, vector: await a.log.have(), cursor: null, registerEvents: [], rows: range(1, 1_200).map(snapshotRow) });
      network.tamper(A, B, (m) => (typeOf(m) === 'snapshot-end' ? null : m));
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.sinks[0]?.calls.includes('rows:200') === true, MESH_UP_MS);
      network.tamper(A, B, null);
      openLinkOf(A, B).close();
      // The link comes back at the next hello, well within a minute, but B asks A again only a minute after it last
      // did: a peer whose link keeps closing under a transfer is not sent its whole snapshot again and again.
      await advanceUntil(() => direct(b).includes(A), MESH_UP_MS + HELLO_INTERVAL_MS);
      expect(requests(B, A)).toHaveLength(1);
      await advanceUntil(() => b.resynced === 1, RESYNC_RETRY_MS + 2 * HAVE_INTERVAL_MS);
      const asks = requests(B, A).map((m) => m.at);
      expect(asks).toHaveLength(2);
      expect(asks[1] - asks[0]).toBeGreaterThanOrEqual(RESYNC_RETRY_MS);
      expect(a.snapshots).toBe(2);
      expect(b.sinks.map((x) => x.calls.at(-1))).toEqual(['rows:200', 'end']);
      expect(network.errors).toEqual([]);
    });

    it('a link that closes once the end arrived, while the sink is still finishing, starts no second resync', async () => {
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      b.needsResync = true;
      let release!: () => void;
      b.endGate = new Promise<void>((r) => (release = r));
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.sinks[0]?.calls.includes('end') === true, MESH_UP_MS);
      // C comes online, then the A–B link closes while B's finish is still running: B asks no one else.
      const c = register(C, { resync: true });
      c.mesh.start();
      await advanceUntil(() => direct(b).includes(C), MESH_UP_MS);
      openLinkOf(A, B).close();
      await advance(3 * HAVE_INTERVAL_MS);
      expect(requests()).toHaveLength(1);
      release();
      await advanceUntil(() => b.resynced === 1, 2_000);
      await advance(2 * HAVE_INTERVAL_MS);
      expect(requests()).toHaveLength(1);
      expect(b.sinks).toHaveLength(1);
      expect(network.errors).toEqual([]);
    });

    it('without the resync option a mesh never sends resync-request and ignores one', async () => {
      const a = register(A);
      const b = register(B);
      // C has the option but needs no resync: it asks nothing either, and serves a request.
      const c = register(C, { resync: true });
      for (const r of [a, b, c]) r.mesh.start();
      await advance(MESH_UP_MS);
      for (const r of [a, b, c]) expect(direct(r)).toHaveLength(2);
      const haveA = await a.log.have();

      // Asked anyway (B's end of each link sends it): A ignores it; C serves it, and B ignores the snapshot it gets.
      await openLinkOf(B, A).send({ type: 'resync-request' });
      await openLinkOf(B, C).send({ type: 'resync-request' });
      // A snapshot nobody asked for reaches A: ignored too.
      const unasked = crypto.randomUUID();
      await openLinkOf(B, A).send({ type: 'snapshot-begin', transfer: unasked, from: B, fromName: 'Caja b', vector: { [ORIGIN]: 50 }, cursor: null, rows: 0, pairing: null });
      await openLinkOf(B, A).send({ type: 'snapshot-end', transfer: unasked });
      await advance(3 * HAVE_INTERVAL_MS);
      expect(snapshotTraffic(A)).toEqual([]);
      expect(snapshotTraffic(C).map((m) => [m.to, typeOf(m.message)])).toEqual([
        [B, 'snapshot-begin'],
        [B, 'snapshot-end'],
      ]);
      expect(c.snapshots).toBe(1);
      expect(await a.log.have()).toEqual(haveA);
      expect((await b.log.have())[ORIGIN]).toBeUndefined();
      // The only requests are the test's own.
      expect(requests().map((m) => [m.from, m.to])).toEqual([
        [B, A],
        [B, C],
      ]);
      expect(direct(a)).toHaveLength(2);
      expect(network.errors).toEqual([]);
    });

    it('a register that needs a resync itself serves none; a need found at a tick asks the first open link', async () => {
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      a.needsResync = true;
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => requests(A, B).length === 1, MESH_UP_MS);
      // B has no history to lose... but A asked B, and B serves it.
      await advanceUntil(() => a.resynced === 1, 5_000);
      // Now B's mailbox history expires while the link is open: within a tick it asks A, which serves it.
      b.needsResync = true;
      await advanceUntil(() => requests(B, A).length === 1, HAVE_INTERVAL_MS + 1_000);
      await advanceUntil(() => b.resynced === 1, 5_000);
      expect([a.snapshots, b.snapshots]).toEqual([1, 1]);

      // A register still needing a resync answers no request: the asker waits 60 s for a transfer, then asks again.
      a.needsResync = true;
      b.needsResync = true;
      await advanceUntil(() => requests().length === 4, 2 * HAVE_INTERVAL_MS);
      const asked = Date.now();
      await advance(SNAPSHOT_IDLE_MS - 5_000);
      expect(requests()).toHaveLength(4);
      expect([a.snapshots, b.snapshots]).toEqual([1, 1]);
      expect(snapshotTraffic(A).length + snapshotTraffic(B).length).toBe(4);
      await advanceUntil(() => requests().length === 6, 15_000);
      expect(requests().slice(4).every((m) => m.at - asked >= SNAPSHOT_IDLE_MS)).toBe(true);
      expect([a.snapshots, b.snapshots]).toEqual([1, 1]);
      expect(network.errors).toEqual([]);
    });

    it('a snapshot that does not come from the register asked, or a malformed part of it, fails the resync', async () => {
      const warn = vi.spyOn(console, 'warn');
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      // A answers no request of its own (it needs a resync too): the test speaks on its end of the link.
      a.needsResync = true;
      b.needsResync = true;
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => requests(B, A).length === 1, MESH_UP_MS);
      const transfer = crypto.randomUUID();
      const begin = { type: 'snapshot-begin', transfer, from: A, fromName: 'Caja a', vector: {}, cursor: null, rows: 0, pairing: null };
      await openLinkOf(A, B).send({ ...begin, from: C });
      await advance(1_000);
      expect(b.sinks[0].calls).toEqual([]);
      expect(warn.mock.calls.filter((c) => c[0] === '[live] resync failed:')).toEqual([['[live] resync failed:', { name: 'SnapshotError', code: 'malformed' }]]);
      await openLinkOf(A, B).send({ type: 'snapshot-end', transfer });

      // Asked again a minute later: a begin from A, then rows that do not parse.
      await advanceUntil(() => requests(B, A).length === 2, RESYNC_RETRY_MS + HAVE_INTERVAL_MS);
      await openLinkOf(A, B).send(begin);
      await advance(1_000);
      expect(b.sinks[1].calls).toEqual(['begin:0']);
      await openLinkOf(A, B).send({ type: 'snapshot-rows', transfer, rows: 'nope' });
      await openLinkOf(A, B).send({ type: 'snapshot-end', transfer });
      await advance(1_000);
      expect(b.sinks[1].calls).toEqual(['begin:0']);
      expect(b.resynced).toBe(0);

      // Then A can serve: the third ask finishes.
      a.needsResync = false;
      await advanceUntil(() => b.resynced === 1, RESYNC_RETRY_MS + HAVE_INTERVAL_MS);
      expect(requests(B, A)).toHaveLength(3);
      expect(b.sinks[2].calls).toEqual(['begin:0', 'end']);
      expect(network.errors).toEqual([]);
    });

    it('a late part of an earlier transfer on the same link is dropped: the next transfer still finishes (transfer ids)', async () => {
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      b.needsResync = true;
      // A reads its snapshot slowly: meanwhile what is left of an earlier transfer of A's reaches B.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      a.snapshotFn = async () => {
        await gate;
        return { from: A, vector: { ...(await a.log.have()), [ORIGIN]: 3 }, cursor: null, registerEvents: [], rows: range(1, 3).map(snapshotRow) };
      };
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => requests(B, A).length === 1 && b.sinks.length === 1, MESH_UP_MS);
      const earlier = crypto.randomUUID();
      await openLinkOf(A, B).send({ type: 'snapshot-rows', transfer: earlier, rows: [snapshotRow(9)] });
      await openLinkOf(A, B).send({ type: 'snapshot-end', transfer: earlier });
      await advance(1_000);
      expect(b.sinks[0].calls).toEqual([]);
      release();
      await advanceUntil(() => b.resynced === 1, 5_000);
      // The current transfer's begin set the transfer: a late end of the earlier one in its middle changes nothing.
      expect(b.sinks[0].calls).toEqual(['begin:3', 'rows:3', 'end']);
      expect(b.sinks[0].vector[ORIGIN]).toBe(3);
      expect(requests(B, A)).toHaveLength(1);
      expect(network.errors).toEqual([]);
    });

    it('a resync whose sink keeps failing is asked again no sooner than 60 s after the last ask, and logged once', async () => {
      const warn = vi.spyOn(console, 'warn');
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      b.needsResync = true;
      b.sinkFails = true;
      a.snapshotFn = async () => ({ from: A, vector: await a.log.have(), cursor: null, registerEvents: [], rows: range(1, 10).map(snapshotRow) });
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => b.sinks.length === 1 && b.sinks[0].calls.includes('rows:10'), MESH_UP_MS);
      await advance(2 * RESYNC_RETRY_MS + 5_000);
      // One ask a minute (each answered with the whole snapshot), not one a tick.
      const asks = requests(B, A).map((m) => m.at);
      expect(asks).toHaveLength(3);
      expect(asks.slice(1).every((t, i) => t - asks[i] >= RESYNC_RETRY_MS && t - asks[i] <= RESYNC_RETRY_MS + HAVE_INTERVAL_MS + 1_000)).toBe(true);
      expect(a.snapshots).toBe(3);
      expect(warn.mock.calls.filter((c) => c[0] === '[live] resync failed:')).toEqual([['[live] resync failed:', { name: 'Error' }]]);

      // Once the sink works, the next ask finishes it.
      b.sinkFails = false;
      await advanceUntil(() => b.resynced === 1, RESYNC_RETRY_MS + HAVE_INTERVAL_MS + 2_000);
      expect(b.sinks.at(-1)?.calls).toEqual(['begin:10', 'rows:10', 'end']);
      expect(b.sinks.slice(0, -1).every((s) => !s.calls.includes('end'))).toBe(true);
      expect(network.errors).toEqual([]);
    });

    it('after a resync the expected seq follows the raised coverage: early events above the vector apply once, none at or below it', async () => {
      const a = register(A, { resync: true });
      const b = register(B, { resync: true });
      b.needsResync = true;
      // A's coverage of ORIGIN came from a snapshot (to 100), and it holds 101..110 after it: no prefix to relay.
      a.log.raise(ORIGIN, 100);
      a.log.put(ORIGIN, range(101, 110));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      a.snapshotFn = async () => {
        await gate;
        return { from: A, vector: await a.log.have(), cursor: null, registerEvents: [], rows: [] };
      };
      a.mesh.start();
      b.mesh.start();
      await advanceUntil(() => requests(B, A).length === 1, MESH_UP_MS);
      // B wants ORIGIN from A (the only register naming it), which holds none of it from seq 1: nothing streams.
      await advanceUntil(() => lastHave(B, A)[ORIGIN]?.want === true, 3_000);
      // Before the snapshot ends, ORIGIN's events arrive early: some above its vector (111..113), some below (105..107).
      const la = openLinkOf(A, B);
      await la.send({ type: 'bundle', bundle: await seal(ORIGIN, range(111, 113)) });
      await la.send({ type: 'bundle', bundle: await seal(ORIGIN, range(105, 107)) });
      await advance(2 * HAVE_INTERVAL_MS);
      expect(b.log.applies.filter((x) => x.origin === ORIGIN)).toEqual([]);

      // The coverage the snapshot raised is read at once, not at B's next tick: the early events above it apply, those
      // below it never do. (Released right after a tick of B's, so the next one is seconds away.)
      const ticks = messages(B, A, 'have').length;
      await advanceUntil(() => messages(B, A, 'have').length > ticks, HAVE_INTERVAL_MS + 1_000);
      release();
      await advanceUntil(() => b.resynced === 1 && b.log.seqs(ORIGIN).length === 3, 2_000);
      expect(b.sinks[0].vector[ORIGIN]).toBe(110);
      expect(b.log.applies.filter((x) => x.origin === ORIGIN).map((x) => x.seqs)).toEqual([range(111, 113)]);
      // B's have now says it covers ORIGIN up to 113, so A streams on from there (anything it sends again is dropped)
      // once it gets ORIGIN's next events.
      await advanceUntil(() => lastHave(B, A)[ORIGIN]?.seq === 113, HAVE_INTERVAL_MS + 1_000);
      expect(lastHave(B, A)[ORIGIN].want).toBe(true);
      a.log.put(ORIGIN, range(111, 115));
      await advanceUntil(() => b.log.seqs(ORIGIN).length === 5, 2 * HAVE_INTERVAL_MS);
      await advance(HAVE_INTERVAL_MS);
      for (const seq of range(1, 110)) expect(b.log.delivered(ORIGIN, seq), `${seq}`).toBe(0);
      for (const seq of range(111, 115)) expect(b.log.delivered(ORIGIN, seq), `${seq}`).toBe(1);
      expect(b.log.duplicates()).toEqual([]);
      expect(network.errors).toEqual([]);
    });
  });
});
