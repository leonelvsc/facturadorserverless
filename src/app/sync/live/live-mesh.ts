import { asRecord, isCount, isUuid } from '../../data/convert';
import type { ApplyResult } from '../../data/repos/sync-apply';
import type { Snapshot } from '../../data/repos/sync-repo';
import { errorSummary } from '../error-summary';
import { ServerClock } from '../server-clock';
import { type RegisterIdentity, badSignature, isSignedId, signEvents, verifyEvents } from '../register-identity';
import { BundleDecryptError, decryptBundle, encryptBundle } from '../sync-crypto';
import { type SyncKeys, bundleAadV2, signalAad } from '../sync-keys';
import { DIGEST_TABLES, type Digest, type HaveVector, type OutgoingBundle, type SyncEnv, type SyncEvent } from '../sync-types';
import { InOrderBuffer, LIVE_BATCH, PUSH_DEBOUNCE_MS, UpstreamTable } from './ebt';
import { MAX_MESSAGE_BYTES } from './frames';
import type { LinkFactory, LinkSignal, LinkState, SignalingLink } from './link';
import { type LiveMessage, type LiveStatus, type OriginHave, parseLiveMessage, parseLiveStatus } from './live-messages';
import { SIGNAL_MAX_AGE_MS, type SignalBody, SignalGuard, openSignal, sealSignal } from './signal-guard';
import type { IncomingSignal, SignalPage, SignalTransport } from './signal-transport';
import { SnapshotError, type SnapshotMessage, SnapshotReceiver, type SnapshotSink, isSnapshotType, sendSnapshot, signSnapshot } from './snapshot';

/**
 * The live mesh of one register (spec "Live link between members", "Hardening from the literature review"):
 *
 * - Presence: a `hello` to every register at start and every 30 s; the signals route is polled at start, every 10 s,
 *   and every second while a link is connecting (for at most 30 s). A hello's age is read on the server's clock, which
 *   every reader shares: the poll's server time (SignalPage.now; without it, the latest server `at` the poll saw) minus
 *   the hello's server `at`, never negative. Its register was there at this register's now minus that age, so a clock
 *   that runs a minute or two off changes neither presence nor offers (within the SignalGuard's 2 minutes, below). A
 *   register with no link not heard from for 10 minutes is forgotten.
 * - Who connects: for each register heard from (by a hello at most 40 s old) and not linked, the one with the lower id
 *   (lowercase text order) offers, so there is no glare; each pair of registers gets its own link (a full mesh). An
 *   offer is taken only from a lower id and replaces any link to that register. A link that closes without ever
 *   opening is a failure, and the next offer to that register waits 30 s, 1, 2, 4, then 10 minutes (Review Focus 2:
 *   two registers that can never connect keep using the mailbox instead of writing signals every 30 s); a link that
 *   opens resets the count.
 * - Signals: opened with the signals key under their AAD; dropped when they are this register's own, do not open, are
 *   handed out twice (same id), fail the SignalGuard (older than 2 minutes, or of a closed session), offer a session
 *   already answered, or belong to no session of a link. Signals are sealed and judged on the server's time as
 *   ServerClock knows it (each poll's `now` and round trip feed it), so a clock that runs off seals the same times as
 *   one that is right, and the first hello of a run goes after the first poll. A drop for the signal's time (more than
 *   2 minutes from the server's time) is logged once per run. clockOff() is ServerClock.skewed(): this clock surely more
 *   than 30 s off the server's; LiveService shows CLOCK_OFF, and the mesh says so (onChange) when it changes.
 * - On each open link: `have` (each origin's coverage and held prefix, with the status) at once and every 5 s; `ping`
 *   every 5 s, each answered with `pong`; 15 s without a pong closes the link. A message parseLiveMessage refuses is
 *   ignored.
 * - The exchange (spec "What flows", Secure Scuttlebutt's EBT; ebt.ts): each origin's events come from one connected
 *   register, its upstream (UpstreamTable), and `have` says per origin whether this register wants it from that peer. A
 *   want change sends `have` at once to the old and the new upstream.
 *   - Sending: when a peer's want for origin X turns true toward this register (its first `have` on a link included),
 *     X's events above the peer's coverage (and later above what it was sent, or covers by its latest `have`, whichever
 *     is higher) are streamed from the log, in bundles of at most LIVE_BATCH, in seq order,
 *     each sealed with the bundles key under bundleAadV2, smaller when the sealed message would pass the link's 4 MiB;
 *     the stream stops at the first event this register does not hold. Afterwards, a local change (localChange()) or
 *     an applied event of X pushes, PUSH_DEBOUNCE_MS after the first change, what each peer that wants X lacks; the
 *     5-second tick does the same for every wanted origin (events the mailbox brought, a missed nudge).
 *   - Receiving: a bundle of another origin that opens with the bundles key (v2 only) goes through the InOrderBuffer;
 *     what is ready is applied (log.apply), then the peer is marked seen and onApplied called. The expected seq comes
 *     from log.have() at open and every 5 s, and moves past what was handed to apply (quarantined and malformed events
 *     count as delivered). A bundle that would hold more than 5,000 early events, or an apply that fails, makes this
 *     register ask its sender to stream again from its coverage: a `have` without the want, then one with it. A
 *     bundle that does not open is dropped.
 * - Resync (spec "Expired history is said, not silent"; only with the `resync` option, otherwise `resync-request` is
 *   never sent and one received is ignored, as are snapshot messages):
 *   - Asking: when a link opens, and at every tick, a register that needs a resync (resync.needed()) and is not
 *     receiving one sends `resync-request` on one open link only (the link that just opened; at a tick, the first by
 *     register id, preferring one not tried since the last success) and feeds that link's snapshot messages to a
 *     SnapshotReceiver over resync.sink(). If that link closes midway, it asks another open link at once (or the next
 *     one to open), and that register again no sooner than RESYNC_RETRY_MS after it last asked it; after any other
 *     failure (60 s without a message, a refused message, a failing sink) it asks no one sooner than RESYNC_RETRY_MS
 *     after it last asked. A link that closes once the end arrived changes nothing: the transfer is whole, and the
 *     resync runs until the sink finished (no second one starts meanwhile). Once it did, resync.onDone() runs and `have`
 *     goes to every open link: its read moves the expected seqs up to the coverage the snapshot raised (releasing what
 *     waited above it), and the senders stream on from there.
 *   - Serving: a peer's `resync-request` is answered with sendSnapshot(resync.snapshot()) on its link, one at a time
 *     per link, unless this register needs a resync itself (it has no complete history to give: the asker gives up and
 *     asks elsewhere).
 * - Replaced register ids (SyncRepo.replacedRegisters: a register's ids before it turned sync off and on again), read
 *   with every `have`: no one writes under them any more, and the device that used them never takes their events
 *   back, so they are out of the exchange (never wanted, never streamed, a bundle of one dropped) and out of the
 *   divergence check's coverage (on both sides), or a register that rejoined would never get a verdict and would be
 *   streamed its old log on every run.
 * - Signatures: this register signs its signals, its own events and its
 *   snapshots. A signal its sender did not sign is dropped, so a link is with the register it names. A bundle with an
 *   event its origin did not sign is dropped whole and reported (`bad_signature`), once per peer and origin; the peer that
 *   sent it is no one's upstream for the rest of the run, so the real events come from someone else.
 * - Divergence check (spec "Hardening from the literature review"): on each open link, DIGEST_FIRST_MS after it opened
 *   and every DIGEST_INTERVAL_MS after that, a `digest` with the log's coverage and its digest (log.have, log.digest,
 *   then log.have again: a write in between, which moves the coverage, skips that round). On receipt, this register
 *   reads its own the same way and compares only when the two coverages are equal (zero entries aside): the peer's
 *   `data` becomes `equal` or `different`, if the link it came on is still open. Otherwise `data` stays as it was. One
 *   compare per peer at a time: a digest that arrives meanwhile is dropped (the next one comes 5 minutes later). The
 *   verdict is about a connected register: it goes (null) when the link closes, and a new link starts without one.
 * stop() clears the timers, closes every link, reports the peers once (none direct) and sends nothing more; a poll
 * or a sealing still in flight is dropped when it ends. Never log a signal, its body, a message or a status: failures
 * are logged by name with errorSummary, once until they recover.
 *
 * Loadable by the WebRTC browser test: no Angular, no PGlite, only relative imports.
 */

export const HELLO_INTERVAL_MS = 30_000;
export const POLL_INTERVAL_MS = 10_000;
export const FAST_POLL_MS = 1_000;
/** Fast polling stops this long after the last link started connecting (the time a WebRTC link has to connect). */
export const FAST_POLL_FOR_MS = 30_000;
export const HAVE_INTERVAL_MS = 5_000;
export const PING_INTERVAL_MS = 5_000;
export const PONG_TIMEOUT_MS = 15_000;
/** A register is online while its last hello is at most this old (the panel's state, LiveService). */
export const ONLINE_WINDOW_MS = 60_000;
/** The wait before the next offer to a register after 1, 2, 3, 4, then 5 or more links in a row that never opened. */
export const RETRY_BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 600_000] as const;
/** A register with no link that this mesh has not heard from for longer than this is forgotten (peers() stays bounded). */
export const PEER_FORGET_MS = 600_000;
/** A hello older than this, on the server's clock, still says when its register was there, but brings no offer. */
export const HELLO_OFFER_MAX_AGE_MS = 40_000;
/**
 * After a resync failed, the next `resync-request` waits this long after the last one: to anyone, or, when its link
 * closed midway, to that register (another one may be asked at once).
 */
export const RESYNC_RETRY_MS = 60_000;
/** A link's first `digest` goes this long after it opened (the exchange has caught up by then). */
export const DIGEST_FIRST_MS = 10_000;
/** Then one every 5 minutes (the spec's divergence check). */
export const DIGEST_INTERVAL_MS = 300_000;

/** Signal ids remembered, so a signal handed out again (an overlapping page) is handled once. */
const SEEN_SIGNALS = 1_000;
/** Pages read per poll at most; the rest waits for the next poll. */
const MAX_PAGES = 10;
const AGE_REFUSED = '[live] a signal was dropped: its time is more than 2 minutes from this clock';

/** The local log as the mesh reads it (SyncRepo.have and SyncRepo.held, keyed by this register). */
export interface LiveLog {
  have(): Promise<HaveVector>;
  held(): Promise<HaveVector>;
  events(origin: string, afterSeq: number, limit: number): Promise<SyncEvent[]>;
  apply(origin: string, events: SyncEvent[]): Promise<ApplyResult>;
  markSeen(origin: string, at: Date): Promise<void>;
  /** The digest of the synced tables (SyncRepo.digest), for the divergence check. */
  digest(): Promise<Digest>;
  /** The register ids a recorded announcement replaced (SyncRepo.replacedRegisters): out of the check and the exchange. */
  replaced(): Promise<string[]>;
}

/** Another register as this mesh knows it. Times are this register's clock (`now`). */
export interface LivePeer {
  registerId: string;
  /** A link to it is open. */
  direct: boolean;
  lastHelloAt: number | null;
  lastMessageAt: number | null;
  /** The last ping's round trip on the open link; null without one. */
  rttMs: number | null;
  /** The status of its latest `have` (kept after the link closes). */
  status: LiveStatus | null;
  /** The divergence check's verdict on the open link: its data equals this register's or not; null otherwise. */
  data: 'equal' | 'different' | null;
}

export interface LiveMeshOptions {
  /** This register: its id, and the key that signs what it says. */
  identity: RegisterIdentity;
  env: SyncEnv;
  cuit: string;
  groupKey: CryptoKey;
  keys: SyncKeys;
  signals: SignalTransport;
  linkFactory: LinkFactory;
  log: LiveLog;
  status: () => Promise<LiveStatus>;
  onChange: (peers: LivePeer[]) => void;
  onApplied?: (r: ApplyResult) => void;
  /**
   * Resync over the mesh: whether this register needs one (its mailbox history expired), its own snapshot to serve, its
   * name for `snapshot-begin`, a new sink for each transfer it receives, and what to do once one finished.
   */
  resync?: {
    needed: () => Promise<boolean>;
    snapshot: () => Promise<Snapshot>;
    fromName: () => string;
    sink: () => SnapshotSink;
    onDone: () => void;
  };
  now?: () => number;
  /** The server's time (shared with the mailbox's requests); one of its own over `now` when not given. */
  serverClock?: ServerClock;
}

type Role = 'offerer' | 'answerer';
type Timer = ReturnType<typeof setTimeout>;

interface Peer {
  /** Lowercase register id. */
  readonly id: string;
  /** The latest of its hellos (by their own time), signals and messages; it is forgotten PEER_FORGET_MS after it. */
  lastHeardAt: number;
  lastHelloAt: number | null;
  lastMessageAt: number | null;
  rttMs: number | null;
  status: LiveStatus | null;
  /** The link to it that is connecting or open; null once it closes. */
  link: SignalingLink | null;
  /** When the current link opened; null while it connects. */
  openedAt: number | null;
  /** Links in a row that closed without ever opening. */
  failures: number;
  /** No offer to this register before this time. */
  retryAt: number;
  pongTimer: Timer | null;
  /** Its latest `have` on the current link; null until one arrives. */
  have: OriginHave | null;
  /**
   * Per origin it wants from this register, on the current link: the highest seq sent to it (or that it says it covers).
   * A want that turns true starts a new mark; a want that stays moves the same one, so a stream can tell them apart.
   */
  sent: Map<string, Mark>;
  /** The origins with a send to it queued and not started yet. */
  queued: Set<string>;
  /** The sends to it on the current link, one after another. */
  sends: Promise<void>;
  /** When it was last marked seen in the log for a bundle it sent (at most once per HAVE_INTERVAL_MS). */
  seenAt: number;
  /** The divergence check's verdict on the current link; null until a first comparison, and once the link closes. */
  data: 'equal' | 'different' | null;
  /** The next `digest` on the current link; null without an open link. */
  digestTimer: Timer | null;
  /** A received digest is being compared. */
  comparing: boolean;
}

interface Mark {
  seq: number;
}

type Failure = 'hello' | 'poll' | 'log' | 'status' | 'bundle' | 'apply' | 'seen' | 'send' | 'resync' | 'serve' | 'digest';

interface Session {
  peer: Peer;
  link: SignalingLink;
  role: Role;
}

/** The resync this register is receiving: from which peer, on which link. */
interface Resync {
  peer: Peer;
  link: SignalingLink;
  receiver: SnapshotReceiver;
}

const byId = (a: Peer, b: Peer): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const count = (v: unknown): number => (isCount(v) ? v : 0);
/** A bundle message must fit the link's limit once the link seals it (12-byte IV, 16-byte tag): this leaves room. */
const MAX_BUNDLE_MESSAGE_BYTES = MAX_MESSAGE_BYTES - 1_024;

/**
 * A vector with its ids in lower case and without the registers it has nothing of (seq 0), nor those in `leaveOut`
 * (lowercase): how two are compared.
 */
function coverage(v: HaveVector, leaveOut: ReadonlySet<string> = new Set()): HaveVector {
  const out: HaveVector = {};
  for (const [id, seq] of Object.entries(v)) {
    const key = id.toLowerCase();
    if (count(seq) > 0 && !leaveOut.has(key)) out[key] = count(seq);
  }
  return out;
}

function sameCoverage(a: HaveVector, b: HaveVector): boolean {
  const [x, y] = [coverage(a), coverage(b)];
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((id) => x[id] === y[id]);
}

/** Origin's seq in a vector (ids in any case); 0 when absent or malformed. */
function seqOf(v: HaveVector, origin: string): number {
  for (const [id, seq] of Object.entries(v)) if (id.toLowerCase() === origin) return count(seq);
  return 0;
}

/** Whether a decrypted bundle holds exactly the run it names: one event per seq, fromSeq..toSeq, in order. */
function isRun(events: unknown, fromSeq: number, toSeq: number): events is SyncEvent[] {
  return (
    Array.isArray(events) &&
    events.length === toSeq - fromSeq + 1 &&
    events.every((e: unknown, i) => asRecord(e)?.['seq'] === fromSeq + i)
  );
}

/** The run the log handed out, cut at the first seq that does not follow `after` (the log promises none). */
function contiguous(events: SyncEvent[], after: number): SyncEvent[] {
  let n = 0;
  while (n < events.length && events[n]?.seq === after + 1 + n) n++;
  return n === events.length ? events : events.slice(0, n);
}

/**
 * The `have` origins from the log's coverage and held prefix (keys in lower case). The coverage is never below the held
 * prefix; `want` is false for every origin until the exchange (EBT) chooses upstreams.
 */
function originHave(have: HaveVector, held: HaveVector, handed: HaveVector = {}): OriginHave {
  const merged = new Map<string, { seq: number; held: number }>();
  const add = (v: HaveVector, field: 'seq' | 'held') => {
    for (const [id, seq] of Object.entries(v)) {
      if (!isUuid(id)) continue;
      const key = id.toLowerCase();
      const entry = merged.get(key) ?? { seq: 0, held: 0 };
      entry[field] = Math.max(entry[field], count(seq));
      merged.set(key, entry);
    }
  };
  add(have, 'seq');
  add(handed, 'seq');
  add(held, 'held');
  const out: OriginHave = {};
  for (const [id, e] of merged) out[id] = { seq: Math.max(e.seq, e.held), held: e.held, want: false };
  return out;
}

/**
 * The server's time a poll goes by, for the page just read: the page's own (SignalPage.now) when it says one, else the
 * latest of `before` (what the poll's earlier pages gave) and its signals' server `at`; null when there is none yet.
 */
function pollServerTime(page: SignalPage, before: number | null): number | null {
  const now = trustedNow(page);
  if (now !== null) return now;
  let latest = before;
  for (const s of page.signals) {
    const at = Date.parse(s.at);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/**
 * The page's own server time (SignalPage.now), when it agrees with the signals it lists: each one's server `at` within
 * [now − 130 s, now + 10 s] (a poll reads at most 120 s back). Null when absent or out of line.
 */
function trustedNow(page: SignalPage): number | null {
  const now = page.now === null ? Number.NaN : Date.parse(page.now);
  if (!Number.isFinite(now)) return null;
  for (const s of page.signals) {
    const at = Date.parse(s.at);
    if (Number.isFinite(at) && (at < now - 130_000 || at > now + 10_000)) return null;
  }
  return now;
}

/** A link's signal as the body the signals route carries: its session and the server's time added. */
function signalBody(s: LinkSignal, session: string, at: number): SignalBody {
  switch (s.kind) {
    case 'offer':
    case 'answer':
      return { kind: s.kind, session, at, sdp: s.sdp, salt: s.salt };
    case 'ice':
      return { kind: 'ice', session, at, candidates: s.candidates };
  }
}

export class LiveMesh {
  private readonly selfId: string;
  private readonly now: () => number;
  /** One guard for the mesh's life: it forgets closed sessions after 10 minutes, so it stays bounded. */
  private readonly guard: SignalGuard;
  private readonly known = new Map<string, Peer>();
  /** The links that are not closed, by lowercase session id. */
  private readonly sessions = new Map<string, Session>();
  /** Recent signal ids, oldest first. */
  private readonly seen = new Set<string>();
  private cursor: string | null = null;
  /** Counts starts and stops: work begun in an earlier run is dropped when it ends. */
  private run = 0;
  private running = false;
  private polling = false;
  private timers: Timer[] = [];
  private fastTimer: Timer | null = null;
  private fastUntil = 0;
  /** What is failing now (fixed labels): each is logged once until it recovers. */
  private readonly failing = new Set<string>();
  /** A signal was dropped for its time in this run (logged once per run). */
  private ageLogged = false;
  /** The server's time: what signals are sealed with and judged by. */
  private readonly clock: ServerClock;
  /** clockOff() as onChange last reported it. */
  private clockWasOff = false;
  /** The register ids a recorded announcement replaced (LiveLog.replaced), lowercase, as the last `have` read them. */
  private replaced = new Set<string>();
  /** Each origin's upstream; a new table each run. */
  private table: UpstreamTable;
  /** Received events waiting for an earlier one; a new buffer each run. */
  private buffer = new InOrderBuffer();
  /** Received bundles (and the expected seqs' updates) are handled one after another. */
  private receiving: Promise<void> = Promise.resolve();
  /** Origins with new events to push, and the push that will send them. */
  private readonly dirty = new Set<string>();
  private pushTimer: Timer | null = null;
  /** Origin → when this register last asked a sender to stream it again. */
  private readonly asked = new Map<string, number>();
  /** Origins whose apply failed and that were not asked again since (the throttle held the ask back). */
  private readonly rewound = new Set<string>();
  /** The resync being received; null when none. */
  private resyncing: Resync | null = null;
  /** resync.needed() is being read for an ask. */
  private resyncAsking = false;
  /** When this register last sent `resync-request`, and the earliest it may send the next one. */
  private resyncAskedAt = Number.NEGATIVE_INFINITY;
  private resyncRetryAt = Number.NEGATIVE_INFINITY;
  /** Per peer whose link closed under a transfer, the earliest it may be asked again. */
  private readonly resyncPeerRetryAt = new Map<string, number>();
  /** Peers asked for a resync that failed, since the last one that finished: the next ask prefers the others. */
  private readonly resyncTried = new Set<string>();
  /** Per peer that sent events their origin did not sign, the origins already reported. */
  private readonly forgers = new Map<string, Set<string>>();
  /** Links this register is sending a snapshot on. */
  private readonly serving = new Set<SignalingLink>();

  constructor(private readonly o: LiveMeshOptions) {
    this.selfId = o.identity.id.toLowerCase();
    this.now = o.now ?? (() => Date.now());
    this.clock = o.serverClock ?? new ServerClock(this.now);
    this.guard = new SignalGuard(() => this.clock.now());
    this.table = new UpstreamTable(this.selfId, this.now);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.ageLogged = false;
    // Not reported yet in this run: the first poll says so when the clock is off already.
    this.clockWasOff = false;
    this.replaced = new Set();
    this.table = new UpstreamTable(this.selfId, this.now);
    this.buffer = new InOrderBuffer();
    this.asked.clear();
    this.rewound.clear();
    this.resyncing = null;
    this.resyncAsking = false;
    this.resyncAskedAt = Number.NEGATIVE_INFINITY;
    this.resyncRetryAt = Number.NEGATIVE_INFINITY;
    this.resyncPeerRetryAt.clear();
    this.resyncTried.clear();
    this.forgers.clear();
    this.serving.clear();
    const run = ++this.run;
    this.timers = [
      setInterval(() => {
        this.forgetSilent();
        void this.hello(run);
      }, HELLO_INTERVAL_MS),
      setInterval(() => void this.poll(run), POLL_INTERVAL_MS),
      setInterval(() => this.tick(run), HAVE_INTERVAL_MS),
      setInterval(() => this.ping(), PING_INTERVAL_MS),
    ];
    // The first hello after the first poll: by then the server's time is known, and the hello is sealed with it.
    void this.poll(run).finally(() => void this.hello(run));
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.run++;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.stopFastPolling();
    if (this.pushTimer !== null) clearTimeout(this.pushTimer);
    this.pushTimer = null;
    this.dirty.clear();
    this.polling = false;
    for (const peer of this.known.values()) {
      if (peer.link !== null) this.drop(peer, peer.link);
    }
    this.changed();
  }

  /** This register logged an event (NOTIFY facturador_sync): it goes to the peers that want it, PUSH_DEBOUNCE_MS later. */
  localChange(): void {
    if (this.running) this.changedOrigin(this.selfId);
  }

  /** This register's clock is surely more than 30 s off the server's (ServerClock.skewed()). */
  clockOff(): boolean {
    return this.clock.skewed() === true;
  }

  peers(): LivePeer[] {
    return [...this.known.values()].sort(byId).map((p) => ({
      registerId: p.id,
      direct: p.link !== null && p.link.state === 'open',
      lastHelloAt: p.lastHelloAt,
      lastMessageAt: p.lastMessageAt,
      rttMs: p.rttMs,
      status: p.status,
      data: p.data,
    }));
  }

  private isCurrent(run: number): boolean {
    return this.running && run === this.run;
  }

  /** The register `id`, known from now on; `heardAt` is when this mesh last heard from it. */
  private peer(id: string, heardAt: number): Peer {
    let p = this.known.get(id);
    if (p === undefined) {
      p = {
        id,
        lastHeardAt: heardAt,
        lastHelloAt: null,
        lastMessageAt: null,
        rttMs: null,
        status: null,
        link: null,
        openedAt: null,
        failures: 0,
        retryAt: 0,
        pongTimer: null,
        have: null,
        sent: new Map(),
        queued: new Set(),
        sends: Promise.resolve(),
        seenAt: Number.NEGATIVE_INFINITY,
        data: null,
        digestTimer: null,
        comparing: false,
      };
      this.known.set(id, p);
    }
    p.lastHeardAt = Math.max(p.lastHeardAt, heardAt);
    return p;
  }

  /** Forgets the registers with no link that were last heard from more than PEER_FORGET_MS ago. */
  private forgetSilent(): void {
    const now = this.now();
    let forgot = false;
    for (const [id, p] of this.known) {
      if (p.link !== null || now - p.lastHeardAt <= PEER_FORGET_MS) continue;
      this.known.delete(id);
      forgot = true;
    }
    if (forgot) this.changed();
  }

  // Presence and signals.

  private async hello(run: number): Promise<void> {
    try {
      const body: SignalBody = { kind: 'hello', session: crypto.randomUUID(), at: this.clock.now() };
      const sealed = await sealSignal(this.o.keys.signals, signalAad(this.o.env, this.o.cuit, this.selfId, null, 'hello'), body, this.o.identity);
      if (!this.isCurrent(run)) return;
      await this.o.signals.send({ from: this.selfId, to: null, kind: 'hello', iv: sealed.iv, ct: sealed.ct });
      this.recovered('hello');
    } catch (e) {
      if (this.isCurrent(run)) this.failed('hello', e);
    }
  }

  /** Reads the signals for this register (or for all) since the cursor; one poll at a time. */
  private async poll(run: number): Promise<void> {
    if (this.polling || !this.isCurrent(run)) return;
    this.polling = true;
    try {
      /** The server's time this poll last saw (pollServerTime). */
      let reference: number | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        // Only this register's own uuid goes out as `for` (the transport does not check it).
        const sentAt = this.now();
        const p = await this.o.signals.poll(this.selfId, this.cursor);
        const receivedAt = this.now();
        if (!this.isCurrent(run)) return;
        this.cursor = p.cursor ?? this.cursor;
        reference = pollServerTime(p, reference);
        const serverMs = trustedNow(p);
        if (serverMs !== null) this.clock.observe({ serverMs, sentAt, receivedAt, resolutionMs: 0 });
        if (this.clockOff() !== this.clockWasOff) {
          this.clockWasOff = this.clockOff();
          this.changed();
        }
        for (const s of p.signals) {
          await this.receive(s, run, reference);
          if (!this.isCurrent(run)) return;
        }
        if (!p.more) break;
      }
      this.recovered('poll');
    } catch (e) {
      if (this.isCurrent(run)) this.failed('poll', e);
    } finally {
      if (run === this.run) this.polling = false;
    }
  }

  /** `reference`: the server's time of the poll that read it (pollServerTime), null when unknown. */
  private async receive(s: IncomingSignal, run: number, reference: number | null): Promise<void> {
    if (this.seen.has(s.id)) return;
    this.remember(s.id);
    if (!isUuid(s.from) || (s.to !== null && !isUuid(s.to))) return;
    const from = s.from.toLowerCase();
    const to = s.to === null ? null : s.to.toLowerCase();
    if (from === this.selfId || (to !== null && to !== this.selfId)) return;
    // An id from before signatures: its device has not updated, and no one can sign for it.
    if (!isSignedId(from)) return;
    // A negotiation step is always addressed to one register.
    if (s.kind !== 'hello' && to === null) return;
    let body: SignalBody | null;
    try {
      body = await openSignal(this.o.keys.signals, signalAad(this.o.env, this.o.cuit, s.from, s.to, s.kind), s, s.kind, from);
    } catch (e) {
      console.warn('[live] a signal could not be opened:', errorSummary(e));
      return;
    }
    if (body === null || !this.isCurrent(run)) return;
    if (Math.abs(this.clock.now() - body.at) > SIGNAL_MAX_AGE_MS) {
      if (!this.ageLogged) console.warn(AGE_REFUSED);
      this.ageLogged = true;
      return;
    }
    if (!this.guard.accept(body)) return;
    switch (body.kind) {
      case 'hello':
        return this.onHello(from, this.helloAge(s, body, reference));
      case 'offer':
        return this.onOffer(from, body);
      case 'answer':
      case 'ice':
        return this.onLinkSignal(from, body);
    }
  }

  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size <= SEEN_SIGNALS) return;
    for (const oldest of this.seen) {
      this.seen.delete(oldest);
      return;
    }
  }

  /**
   * How old a hello is, never negative: on the server's clock (`reference` minus its server `at`) when both are known;
   * otherwise by its sender's time, as before the server said its time.
   */
  private helloAge(s: IncomingSignal, body: SignalBody, reference: number | null): number {
    const storedAt = Date.parse(s.at);
    const age = reference !== null && Number.isFinite(storedAt) ? reference - storedAt : this.now() - body.at;
    return Math.max(0, age);
  }

  /** A hello `age` ms old (helloAge): its register was there at now minus that age. */
  private onHello(from: string, age: number): void {
    const now = this.now();
    const heardAt = now - age;
    const peer = this.peer(from, heardAt);
    peer.lastHelloAt = Math.max(peer.lastHelloAt ?? heardAt, heardAt);
    const fresh = age <= HELLO_OFFER_MAX_AGE_MS;
    if (fresh && this.selfId < from && peer.link === null && now >= peer.retryAt) {
      const link = this.connect(peer, 'offerer', crypto.randomUUID());
      if (link !== null) void link.start();
    }
    this.changed();
  }

  private onOffer(from: string, body: Extract<SignalBody, { kind: 'offer' }>): void {
    // Only the lower id offers; a pairing offer (with a joiner id) never comes through the mesh's route.
    if (!(from < this.selfId) || body.joinerId !== undefined) return;
    const session = body.session.toLowerCase();
    // A second offer of a session this register already answered: a replay, or the route handing it out again.
    if (this.sessions.has(session)) return;
    const peer = this.peer(from, this.now());
    // The peer started over: its new session replaces the old link (and closes the old session in the guard).
    if (peer.link !== null) this.drop(peer, peer.link);
    const link = this.connect(peer, 'answerer', session);
    if (link !== null) void link.handleSignal({ kind: 'offer', sdp: body.sdp, salt: body.salt });
    this.changed();
  }

  /**
   * An answer or ICE batch goes to the link of its session. One for no live session is dropped: an ICE batch never
   * comes before its offer (PeerLink sends candidates only once its offer is stored, and polls read in storage order),
   * and PeerLink itself holds the candidates that arrive before the offer is applied.
   */
  private onLinkSignal(from: string, body: Extract<SignalBody, { kind: 'answer' | 'ice' }>): void {
    const s = this.sessions.get(body.session.toLowerCase());
    if (s === undefined || s.peer.id !== from) return;
    s.peer.lastHeardAt = Math.max(s.peer.lastHeardAt, this.now());
    if (body.kind === 'ice') {
      void s.link.handleSignal({ kind: 'ice', candidates: body.candidates });
    } else if (s.role === 'offerer') {
      void s.link.handleSignal({ kind: 'answer', sdp: body.sdp, salt: body.salt });
    }
  }

  // Links.

  private connect(peer: Peer, role: Role, session: string): SignalingLink | null {
    const run = this.run;
    let created: SignalingLink | null = null;
    let link: SignalingLink;
    try {
      link = this.o.linkFactory({
        role,
        selfId: this.selfId,
        peerId: peer.id,
        session,
        scope: { env: this.o.env, cuit: this.o.cuit },
        groupKey: this.o.groupKey,
        sendSignal: (s) => this.sendSignal(run, peer.id, session, s, () => created),
      });
    } catch (e) {
      console.warn('[live] a link could not be created:', errorSummary(e));
      this.failedAttempt(peer);
      return null;
    }
    created = link;
    link.onState = (state) => this.onLinkState(peer, link, state);
    link.onMessage = (message) => this.onLinkMessage(peer, link, message);
    peer.link = link;
    peer.openedAt = null;
    this.sessions.set(session, { peer, link, role });
    this.fastPoll(run);
    return link;
  }

  /** Seals a link's signal and posts it to the peer. A failure rejects, and the link closes itself. */
  private async sendSignal(run: number, peerId: string, session: string, s: LinkSignal, link: () => SignalingLink | null): Promise<void> {
    if (!this.isCurrent(run) || link()?.state === 'closed') return;
    const aad = signalAad(this.o.env, this.o.cuit, this.selfId, peerId, s.kind);
    const sealed = await sealSignal(this.o.keys.signals, aad, signalBody(s, session, this.clock.now()), this.o.identity);
    if (!this.isCurrent(run) || link()?.state === 'closed') return;
    await this.o.signals.send({ from: this.selfId, to: peerId, kind: s.kind, iv: sealed.iv, ct: sealed.ct });
  }

  private onLinkState(peer: Peer, link: SignalingLink, state: LinkState): void {
    if (peer.link !== link || !this.running) return;
    if (state === 'open') {
      peer.openedAt = this.now();
      peer.failures = 0;
      peer.retryAt = 0;
      this.resetExchange(peer);
      this.armPongTimeout(peer, link);
      this.armDigest(peer, link, DIGEST_FIRST_MS);
      void this.sendHave(this.run, [peer, ...this.refreshUpstreams()]);
      void this.askResync(this.run, peer);
    } else if (state === 'closed') {
      const neverOpened = peer.openedAt === null;
      this.forget(peer, link);
      if (neverOpened) this.failedAttempt(peer);
      const moved = this.refreshUpstreams();
      if (moved.length > 0) void this.sendHave(this.run, moved);
    }
    this.changed();
  }

  private failedAttempt(peer: Peer): void {
    peer.failures++;
    peer.retryAt = this.now() + RETRY_BACKOFF_MS[Math.min(peer.failures, RETRY_BACKOFF_MS.length) - 1];
  }

  /** Closes a link this mesh no longer wants (replaced, or the mesh stops): no handler runs, and it is no failure. */
  private drop(peer: Peer, link: SignalingLink): void {
    link.onState = null;
    link.onMessage = null;
    this.forget(peer, link);
    link.close();
  }

  /**
   * The link is gone: its session is closed in the guard, the peer has no link, and a resync on it fails unless its end
   * arrived. The resync stays this register's running one until its receiver settles (resynced, resyncFailed).
   */
  private forget(peer: Peer, link: SignalingLink): void {
    if (peer.pongTimer !== null) clearTimeout(peer.pongTimer);
    peer.pongTimer = null;
    if (peer.digestTimer !== null) clearTimeout(peer.digestTimer);
    peer.digestTimer = null;
    this.sessions.delete(link.session.toLowerCase());
    this.guard.closeSession(link.session);
    if (this.resyncing?.link === link) this.resyncing.receiver.fail('closed');
    if (peer.link === link) {
      peer.link = null;
      peer.openedAt = null;
      peer.rttMs = null;
      peer.data = null;
      this.resetExchange(peer);
    }
  }

  /** A new link, or none: what the peer wants and was sent belongs to the link it was said on. */
  private resetExchange(peer: Peer): void {
    peer.have = null;
    peer.sent = new Map();
    peer.queued = new Set();
    peer.sends = Promise.resolve();
  }

  private onLinkMessage(peer: Peer, link: SignalingLink, raw: unknown): void {
    if (peer.link !== link || link.state !== 'open' || !this.running) return;
    const message = parseLiveMessage(raw);
    if (message === null) {
      // A malformed part of the snapshot being received: the transfer cannot be whole.
      if (this.resyncing?.link === link && isSnapshotType(asRecord(raw)?.['type'])) this.resyncing.receiver.fail('malformed');
      return;
    }
    const now = this.now();
    peer.lastMessageAt = now;
    peer.lastHeardAt = Math.max(peer.lastHeardAt, now);
    switch (message.type) {
      case 'have':
        peer.status = message.status;
        this.onHave(peer, link, message.origins);
        break;
      case 'bundle': {
        const run = this.run;
        this.enqueueReceive(run, () => this.takeBundle(run, peer, message.bundle));
        break;
      }
      case 'ping':
        this.send(link, { type: 'pong', t: message.t });
        break;
      case 'pong':
        // Only the echo of a ping this side could have sent on this link counts.
        if (peer.openedAt !== null && message.t >= peer.openedAt && message.t <= now) {
          peer.rttMs = now - message.t;
          this.armPongTimeout(peer, link);
        }
        break;
      case 'resync-request':
        if (this.o.resync !== undefined) void this.serveResync(this.run, peer, link);
        break;
      case 'snapshot-begin':
      case 'snapshot-registers':
      case 'snapshot-rows':
      case 'snapshot-end':
        this.onSnapshotMessage(peer, link, message);
        break;
      case 'snapshot-done':
        // Only a pairing waits for it (Task 10).
        break;
      case 'digest':
        void this.compareDigest(this.run, peer, link, message.have, message.tables);
        break;
    }
    this.changed();
  }

  /** (Re)starts the 15 s wait for the next pong; when it runs out the link closes, and the peer is no longer direct. */
  private armPongTimeout(peer: Peer, link: SignalingLink): void {
    if (peer.pongTimer !== null) clearTimeout(peer.pongTimer);
    peer.pongTimer = setTimeout(() => {
      peer.pongTimer = null;
      if (peer.link !== link || link.state !== 'open') return;
      console.warn('[live] link closed: no pong');
      link.close();
    }, PONG_TIMEOUT_MS);
  }

  // The divergence check.

  /** The next `digest` on this link in `ms`; each one sent arms the next, DIGEST_INTERVAL_MS later. */
  private armDigest(peer: Peer, link: SignalingLink, ms: number): void {
    if (peer.digestTimer !== null) clearTimeout(peer.digestTimer);
    const run = this.run;
    peer.digestTimer = setTimeout(() => {
      peer.digestTimer = null;
      if (!this.isCurrent(run) || peer.link !== link || link.state !== 'open') return;
      this.armDigest(peer, link, DIGEST_INTERVAL_MS);
      void this.sendDigest(run, peer, link);
    }, ms);
  }

  private async sendDigest(run: number, peer: Peer, link: SignalingLink): Promise<void> {
    const own = await this.readDigest(run);
    if (own === null || !this.isCurrent(run) || peer.link !== link || link.state !== 'open') return;
    this.send(link, { type: 'digest', have: own.have, tables: own.tables });
  }

  /**
   * A peer's digest, received on `link`: compared with this register's own when both coverages are equal, and taken
   * only if that link is still open; otherwise nothing changes. One at a time per peer: one that arrives meanwhile is
   * dropped.
   */
  private async compareDigest(run: number, peer: Peer, link: SignalingLink, have: HaveVector, tables: Digest): Promise<void> {
    if (peer.comparing) return;
    peer.comparing = true;
    try {
      const own = await this.readDigest(run);
      if (own === null || !this.isCurrent(run) || peer.link !== link || link.state !== 'open') return;
      if (!sameCoverage(own.have, coverage(have, own.replaced))) return;
      const data = DIGEST_TABLES.every((t) => own.tables[t] === tables[t]) ? 'equal' : 'different';
      if (peer.data === data) return;
      peer.data = data;
      this.changed();
    } finally {
      peer.comparing = false;
    }
  }

  /**
   * The log's coverage and digest at one point in time: the coverage is read before and after the digest, and a write
   * in between (it moves the coverage) gives null, as does a read that fails. The coverage leaves out zero entries and
   * the replaced register ids, read with it (`replaced`, to leave them out of a peer's coverage too).
   */
  private async readDigest(run: number): Promise<{ have: HaveVector; tables: Digest; replaced: ReadonlySet<string> } | null> {
    try {
      const replaced = new Set((await this.o.log.replaced()).map((id) => id.toLowerCase()));
      const before = await this.o.log.have();
      const tables = await this.o.log.digest();
      const after = await this.o.log.have();
      this.recovered('digest');
      return sameCoverage(before, after) ? { have: coverage(after, replaced), tables, replaced } : null;
    } catch (e) {
      if (this.isCurrent(run)) this.failed('digest', e);
      return null;
    }
  }

  // What goes on open links.

  private openLinks(only?: Peer): SignalingLink[] {
    const peers = only === undefined ? [...this.known.values()] : [only];
    return peers.flatMap((p) => (p.link !== null && p.link.state === 'open' ? [p.link] : []));
  }

  /** `have` with the status and this register's wants, to `only` (links just opened, wants just changed) or to all. */
  private async sendHave(run: number, only?: readonly Peer[]): Promise<void> {
    const targets = () => [...new Set(only ?? this.known.values())].filter((p) => p.link !== null && p.link.state === 'open');
    if (targets().length === 0) return;
    const base = await this.haveBase(run);
    if (base === null || !this.isCurrent(run)) return;
    for (const p of targets()) this.send(p.link!, { type: 'have', origins: this.withWants(base.origins, p.id), status: base.status });
  }

  /**
   * The log's vectors (every want false) and the status now, with the replaced register ids (kept for the exchange);
   * null when the log cannot be read. A status that fails goes as null. Each read also moves the buffer's expected seqs up to the coverage (syncNext). Each origin's seq is the
   * larger of the log's coverage and the last event handed to the log (expected − 1): an event the log does not record
   * (quarantined, malformed) freezes the coverage, and a sender streams from this seq when a want turns true, so a
   * restream within a run starts after what this register already took. `held` stays the held prefix.
   */
  private async haveBase(run: number): Promise<{ origins: OriginHave; status: LiveStatus | null } | null> {
    const [vectors, status] = await Promise.allSettled([
      Promise.all([this.o.log.have(), this.o.log.held(), this.o.log.replaced()]),
      this.o.status(),
    ]);
    if (vectors.status === 'rejected') {
      this.failed('log', vectors.reason);
      return null;
    }
    this.recovered('log');
    if (this.isCurrent(run)) this.replaced = new Set(vectors.value[2].map((id) => id.toLowerCase()));
    this.syncNext(run, vectors.value[0]);
    let checked: LiveStatus | null = null;
    if (status.status === 'rejected') {
      this.failed('status', status.reason);
    } else {
      // Peers refuse a whole `have` whose status is malformed: send none instead.
      checked = parseLiveStatus(status.value);
      if (checked === null) this.failed('status', new RangeError('Malformed live status'));
      else this.recovered('status');
    }
    return { origins: originHave(vectors.value[0], vectors.value[1], this.handed()), status: checked };
  }

  /** Per origin received live: the last seq handed to the log in order (expected − 1). */
  private handed(): HaveVector {
    const out: HaveVector = {};
    for (const origin of this.buffer.origins()) {
      const seq = this.buffer.expected(origin) - 1;
      if (seq > 0) out[origin] = seq;
    }
    return out;
  }

  /**
   * `origins` as said to `peerId`: every origin with an upstream named (0 when not held), each want as the table says,
   * never for a replaced register id.
   */
  private withWants(origins: OriginHave, peerId: string): OriginHave {
    const out: OriginHave = {};
    for (const [origin, e] of Object.entries(origins)) out[origin] = { ...e };
    for (const origin of this.table.origins()) out[origin] ??= { seq: 0, held: 0, want: false };
    const wants = this.table.wants(peerId, Object.keys(out));
    for (const origin of Object.keys(out)) out[origin].want = wants[origin] === true && !this.replaced.has(origin.toLowerCase());
    return out;
  }

  /**
   * Every 5 s: upstreams again (the 3 s rule), `have` to every open link, and what each peer wants and lacks. Once the
   * `have` read the log (moving the expected seqs up to its coverage), the origins still missing events are asked again.
   */
  private tick(run: number): void {
    this.refreshUpstreams();
    void this.sendHave(run).then(() => this.enqueueReceive(run, async () => this.askMissing(run)));
    this.push();
    void this.askResync(run);
  }

  /**
   * An origin with events waiting for an earlier one (a bundle dropped, or lost on the way) or whose apply failed is
   * asked again from its upstream, throttled as every ask is.
   */
  private askMissing(run: number): void {
    for (const origin of new Set([...this.buffer.waiting(), ...this.rewound])) {
      const upstream = this.table.upstream(origin);
      const peer = upstream === null ? undefined : this.known.get(upstream);
      if (peer !== undefined) void this.askAgain(run, peer, origin);
    }
  }

  // The exchange: upstreams.

  /**
   * Updates the upstreams from the open links' latest `have`s (replaced register ids left out: they get no upstream);
   * returns the open peers that must hear the change.
   */
  private refreshUpstreams(): Peer[] {
    const open = new Map<string, OriginHave>();
    for (const p of this.known.values()) {
      if (p.link !== null && p.link.state === 'open' && !this.forgers.has(p.id)) open.set(p.id, this.withoutReplaced(p.have ?? {}));
    }
    const notify = new Set<Peer>();
    for (const { from, to } of this.table.update(open, this.handed()).values()) {
      for (const id of [from, to]) {
        const p = id === null ? undefined : this.known.get(id);
        if (p !== undefined && p.link !== null && p.link.state === 'open') notify.add(p);
      }
    }
    return [...notify];
  }

  /** A peer's `have` without the replaced register ids. */
  private withoutReplaced(origins: OriginHave): OriginHave {
    const out: OriginHave = {};
    for (const [origin, e] of Object.entries(origins)) if (!this.replaced.has(origin.toLowerCase())) out[origin] = e;
    return out;
  }

  /**
   * A peer's `have`: a want that turns true streams from its coverage (a new mark); a want that stops ends what it is
   * sent. A want that stays moves the mark up to the peer's coverage when that is higher. That is what keeps a relay
   * delivering past a gap in its own log: once the peer fills the gap elsewhere (the mailbox) and says so, the stream
   * goes on above it instead of stopping at the gap for the life of the link. It also means what the peer got meanwhile
   * from elsewhere is not sent again.
   */
  private onHave(peer: Peer, link: SignalingLink, origins: OriginHave): void {
    const before = peer.have;
    peer.have = origins;
    for (const [origin, e] of Object.entries(origins)) {
      // A replaced register id is never streamed, even asked for.
      if (!e.want || origin === peer.id || this.replaced.has(origin.toLowerCase())) continue;
      const mark = peer.sent.get(origin);
      if (before?.[origin]?.want === true && mark !== undefined) {
        mark.seq = Math.max(mark.seq, e.seq);
        continue;
      }
      peer.sent.set(origin, { seq: e.seq });
      this.queueSend(peer, link, origin);
    }
    for (const origin of [...peer.sent.keys()]) {
      if (origins[origin]?.want !== true || this.replaced.has(origin.toLowerCase())) peer.sent.delete(origin);
    }
    const moved = this.refreshUpstreams();
    if (moved.length > 0) void this.sendHave(this.run, moved);
  }

  // The exchange: sending.

  /** An origin got new events here: pushed PUSH_DEBOUNCE_MS after the first change, so a burst goes in one bundle. */
  private changedOrigin(origin: string): void {
    this.dirty.add(origin);
    if (this.pushTimer !== null) return;
    const run = this.run;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      if (!this.isCurrent(run)) return;
      const origins = [...this.dirty];
      this.dirty.clear();
      this.push(origins);
    }, PUSH_DEBOUNCE_MS);
  }

  /** Streams each of `origins` (every wanted one when absent) to each open link that wants it from this register. */
  private push(origins?: readonly string[]): void {
    for (const p of this.known.values()) {
      const link = p.link;
      if (link === null || link.state !== 'open') continue;
      for (const origin of origins ?? [...p.sent.keys()]) if (p.sent.has(origin)) this.queueSend(p, link, origin);
    }
  }

  /** Queues streaming origin to the peer on this link, after its other sends; at most one queued per origin. */
  private queueSend(peer: Peer, link: SignalingLink, origin: string): void {
    if (peer.queued.has(origin)) return;
    peer.queued.add(origin);
    const run = this.run;
    peer.sends = peer.sends
      .then(async () => {
        if (peer.link === link) peer.queued.delete(origin);
        await this.stream(run, peer, link, origin);
        this.recovered('send');
      })
      .catch((e: unknown) => {
        if (link.state !== 'closed') this.failed('send', e);
      });
  }

  /**
   * Sends origin's events above what the peer was sent, as long as the log holds them without a gap and the peer wants
   * them on this link: bundles of at most LIVE_BATCH, halved while the sealed message would not fit the link (the
   * smaller size holds for the rest of this stream). A want that turned or moved while a bundle was prepared is what
   * the next round reads. The mark moves only once the link took the bundle: a send that fails leaves it, and the next
   * push sends those events again; a want that turned during the send has a new mark, which streams from the peer's
   * coverage.
   */
  private async stream(run: number, peer: Peer, link: SignalingLink, origin: string): Promise<void> {
    const live = () => this.isCurrent(run) && peer.link === link && link.state === 'open';
    let batch = LIVE_BATCH;
    for (;;) {
      const mark = peer.sent.get(origin);
      if (!live() || mark === undefined) return;
      const from = mark.seq;
      let events = contiguous(await this.o.log.events(origin, from, batch), from);
      if (events.length === 0) return;
      let sealed = await this.bundleMessage(origin, events);
      while (sealed.bytes > MAX_BUNDLE_MESSAGE_BYTES && events.length > 1) {
        batch = Math.ceil(events.length / 2);
        events = events.slice(0, batch);
        sealed = await this.bundleMessage(origin, events);
      }
      if (sealed.bytes > MAX_BUNDLE_MESSAGE_BYTES) throw new RangeError('One event does not fit in a live message');
      if (!live() || peer.sent.get(origin) !== mark || mark.seq !== from) continue;
      await link.send(sealed.message);
      mark.seq = Math.max(mark.seq, events[events.length - 1].seq);
    }
  }

  /**
   * origin's run sealed as the mailbox gets it (v2: the bundles key, bundleAadV2), and the size of its message. This
   * register's own events are signed here; another's carry the proof they came with.
   */
  private async bundleMessage(origin: string, events: SyncEvent[]): Promise<{ message: LiveMessage; bytes: number }> {
    const fromSeq = events[0].seq;
    const toSeq = events[events.length - 1].seq;
    const signed = origin === this.selfId ? await signEvents(this.o.identity, events) : events;
    const sealed = await encryptBundle(this.o.keys.bundles, bundleAadV2(this.o.env, this.o.cuit, origin, fromSeq, toSeq), signed);
    const message: LiveMessage = { type: 'bundle', bundle: { registerId: origin, fromSeq, toSeq, ...sealed } };
    // Base64, digits and a uuid: as many bytes as characters.
    return { message, bytes: JSON.stringify(message).length };
  }

  // The exchange: receiving.

  /** Runs `task` after every receive before it, if its run is still the current one. */
  private enqueueReceive(run: number, task: () => Promise<void>): void {
    this.receiving = this.receiving
      .then(async () => {
        if (this.isCurrent(run)) await task();
      })
      .catch((e: unknown) => this.failed('apply', e));
  }

  /** Opens a bundle, checks that its origin signed it, puts it through the buffer and applies what is ready. */
  private async takeBundle(run: number, peer: Peer, b: OutgoingBundle): Promise<void> {
    const origin = b.registerId;
    // This register's own events come from nowhere else; a replaced register id's from no one (never wanted).
    if (origin === this.selfId || this.replaced.has(origin.toLowerCase())) return;
    let events: unknown;
    try {
      events = await decryptBundle(this.o.keys.bundles, bundleAadV2(this.o.env, this.o.cuit, origin, b.fromSeq, b.toSeq), b);
    } catch (e) {
      if (!(e instanceof BundleDecryptError)) throw e;
      this.failed('bundle', e);
      return;
    }
    if (!this.isCurrent(run)) return;
    if (!isRun(events, b.fromSeq, b.toSeq)) {
      this.failed('bundle', new RangeError('A live bundle is not the run it names'));
      return;
    }
    const genuine = await verifyEvents(origin, events);
    if (!this.isCurrent(run)) return;
    if (!genuine) {
      this.refuseForged(peer, origin, b.fromSeq);
      return;
    }
    this.recovered('bundle');
    const { ready, overflow } = this.buffer.offer(origin, events);
    if (overflow) await this.askAgain(run, peer, origin);
    else await this.applyReady(run, origin, ready, peer);
  }

  /**
   * `peer` sent events in `origin`'s name that it did not sign: reported once per origin, and from now on this register
   * takes no one's events from it (refreshUpstreams).
   */
  private refuseForged(peer: Peer, origin: string, seq: number): void {
    const reported = this.forgers.get(peer.id) ?? new Set<string>();
    this.forgers.set(peer.id, reported);
    if (reported.has(origin)) return;
    reported.add(origin);
    this.report({ applied: 0, skipped: 0, conflicts: [badSignature(origin, seq)], quarantined: 0 });
    const moved = this.refreshUpstreams();
    if (moved.length > 0) void this.sendHave(this.run, moved);
  }

  private report(result: ApplyResult): void {
    try {
      this.o.onApplied?.(result);
    } catch (e) {
      console.error('[live] onApplied failed', errorSummary(e));
    }
  }

  /**
   * Applies a ready run of origin; then marks the peer it came from as seen (at most once per HAVE_INTERVAL_MS: the last
   * seen time needs no finer grain), reports it, and pushes it on.
   */
  private async applyReady(run: number, origin: string, ready: SyncEvent[], from: Peer | null): Promise<void> {
    if (ready.length === 0) return;
    let result: ApplyResult;
    try {
      result = await this.o.log.apply(origin, ready);
    } catch (e) {
      this.failed('apply', e);
      if (this.isCurrent(run)) await this.rewind(run, origin);
      return;
    }
    this.recovered('apply');
    if (!this.isCurrent(run)) return;
    const now = this.now();
    if (from !== null && now - from.seenAt >= HAVE_INTERVAL_MS) {
      try {
        await this.o.log.markSeen(from.id, new Date(now));
        from.seenAt = now;
        this.recovered('seen');
      } catch (e) {
        this.failed('seen', e);
      }
    }
    this.report(result);
    this.changedOrigin(origin);
  }

  /**
   * Moves each origin's expected seq up to the log's coverage (the mailbox may have brought events) at once, so a bundle
   * already waiting in the receive queue whose events the log now covers never reaches the database; then, in the
   * queue (keeping the order), applies the early events that frees.
   */
  private syncNext(run: number, have: HaveVector): void {
    if (!this.isCurrent(run)) return;
    const moved: string[] = [];
    for (const [id, seq] of Object.entries(have)) {
      const origin = id.toLowerCase();
      const next = count(seq) + 1;
      if (origin === this.selfId || !isUuid(origin) || next <= this.buffer.expected(origin)) continue;
      this.buffer.reset(origin, next);
      moved.push(origin);
    }
    if (moved.length === 0) return;
    this.enqueueReceive(run, async () => {
      for (const origin of moved) await this.applyReady(run, origin, this.buffer.offer(origin, []).ready, null);
    });
  }

  /**
   * An apply failed: the buffer goes back to the log's coverage of origin, and its upstream streams again from there.
   * The ask is throttled like any other (a write that keeps failing must not make two registers restream in a loop);
   * one the throttle held back goes at a later tick.
   */
  private async rewind(run: number, origin: string): Promise<void> {
    let have: HaveVector;
    try {
      have = await this.o.log.have();
    } catch (e) {
      this.failed('log', e);
      return;
    }
    if (!this.isCurrent(run)) return;
    this.buffer.reset(origin, seqOf(have, origin) + 1);
    this.rewound.add(origin);
    const upstream = this.table.upstream(origin);
    const peer = upstream === null ? undefined : this.known.get(upstream);
    if (peer !== undefined) await this.askAgain(run, peer, origin);
  }

  /**
   * The sender is past a gap this register cannot fill: a `have` without the want for origin, then one with it, so a
   * sender that is its upstream streams again from this register's seq (a want that turns true does that). At most once
   * per HAVE_INTERVAL_MS for each origin, counted between the asks sent (the bundles already on their way overflow too).
   */
  private async askAgain(run: number, peer: Peer, origin: string): Promise<void> {
    if (this.now() - (this.asked.get(origin) ?? Number.NEGATIVE_INFINITY) < HAVE_INTERVAL_MS) return;
    this.asked.set(origin, this.now());
    const base = await this.haveBase(run);
    const link = peer.link;
    if (base === null || !this.isCurrent(run) || link === null || link.state !== 'open') return;
    const origins = this.withWants(base.origins, peer.id);
    const entry = origins[origin] ?? { seq: 0, held: 0, want: false };
    this.send(link, { type: 'have', origins: { ...origins, [origin]: { ...entry, want: false } }, status: base.status });
    this.send(link, { type: 'have', origins: { ...origins, [origin]: entry }, status: base.status });
    this.asked.set(origin, this.now());
    this.rewound.delete(origin);
  }

  // Resync.

  /**
   * Sends `resync-request` on one open link when this register needs a resync and none is running (nor held back
   * after a failure): on `preferred`'s link when it is open, else on the first open link by register id, preferring a
   * peer not tried since the last resync that finished. A peer whose link closed under a transfer less than
   * RESYNC_RETRY_MS after it was asked is not asked again yet.
   */
  private async askResync(run: number, preferred?: Peer): Promise<void> {
    const r = this.o.resync;
    if (r === undefined || this.resyncing !== null || this.resyncAsking || this.now() < this.resyncRetryAt) return;
    if (this.openLinks().length === 0) return;
    this.resyncAsking = true;
    let needed: boolean;
    try {
      needed = await r.needed();
    } catch (e) {
      if (this.isCurrent(run)) this.failed('resync', e);
      return;
    } finally {
      this.resyncAsking = false;
    }
    if (!needed || !this.isCurrent(run) || this.resyncing !== null) return;
    const now = this.now();
    const open = [...this.known.values()]
      .filter((p) => p.link !== null && p.link.state === 'open' && now >= (this.resyncPeerRetryAt.get(p.id) ?? Number.NEGATIVE_INFINITY))
      .sort(byId);
    const peer =
      preferred !== undefined && open.includes(preferred) ? preferred : (open.find((p) => !this.resyncTried.has(p.id)) ?? open[0]);
    if (peer === undefined) return;
    let sink: SnapshotSink;
    try {
      sink = r.sink();
    } catch (e) {
      this.failed('resync', e);
      return;
    }
    const job: Resync = { peer, link: peer.link!, receiver: new SnapshotReceiver(sink) };
    this.resyncing = job;
    this.resyncAskedAt = this.now();
    job.receiver.done.then(
      () => this.resynced(run, job),
      (e: unknown) => this.resyncFailed(run, job, e),
    );
    this.send(job.link, { type: 'resync-request' });
  }

  /** A snapshot message from `peer`: to the resync running on that link, if any. A begin from another register fails it. */
  private onSnapshotMessage(peer: Peer, link: SignalingLink, m: SnapshotMessage): void {
    const job = this.resyncing;
    if (job === null || job.link !== link) return;
    if (m.type === 'snapshot-begin' && m.from !== peer.id) {
      job.receiver.fail('malformed');
      return;
    }
    void job.receiver.handle(m);
  }

  /** The resync finished: the coverage it raised is read at once (the expected seqs follow it) and told to every peer. */
  private resynced(run: number, job: Resync): void {
    if (this.resyncing === job) this.resyncing = null;
    if (!this.isCurrent(run)) return;
    this.recovered('resync');
    this.resyncTried.clear();
    this.resyncPeerRetryAt.clear();
    this.resyncRetryAt = Number.NEGATIVE_INFINITY;
    try {
      this.o.resync?.onDone();
    } catch (e) {
      console.error('[live] onDone failed', errorSummary(e));
    }
    void this.sendHave(run);
  }

  /**
   * The resync failed. Its link closed midway: another open link is asked at once, that register again only
   * RESYNC_RETRY_MS after it was asked (a peer whose link keeps closing under a transfer is not sent its whole snapshot
   * again and again). Anything else: no one is asked sooner than RESYNC_RETRY_MS after the last ask (a sink that keeps
   * failing must not make a peer send its whole snapshot every 5 s).
   */
  private resyncFailed(run: number, job: Resync, e: unknown): void {
    if (this.resyncing === job) this.resyncing = null;
    if (!this.isCurrent(run)) return;
    this.resyncTried.add(job.peer.id);
    if (e instanceof SnapshotError && e.code === 'closed') {
      // A link closing is ordinary: no warning.
      this.resyncPeerRetryAt.set(job.peer.id, this.resyncAskedAt + RESYNC_RETRY_MS);
    } else {
      this.failed('resync', e);
      this.resyncRetryAt = this.resyncAskedAt + RESYNC_RETRY_MS;
    }
    void this.askResync(run);
  }

  /** A peer asked for this register's snapshot: sent on its link, unless this register needs a resync itself. */
  private async serveResync(run: number, peer: Peer, link: SignalingLink): Promise<void> {
    const r = this.o.resync;
    if (r === undefined || this.serving.has(link)) return;
    this.serving.add(link);
    const live = () => this.isCurrent(run) && peer.link === link && link.state === 'open';
    try {
      if (await r.needed()) return;
      if (!live()) return;
      const snap = await r.snapshot();
      if (!live() || snap.from.toLowerCase() !== this.selfId) return;
      const signed = await signSnapshot(this.o.identity, snap);
      if (!live()) return;
      await sendSnapshot(link, signed, { fromName: r.fromName(), pairing: null });
      this.recovered('serve');
    } catch (e) {
      if (link.state !== 'closed' && this.isCurrent(run)) this.failed('serve', e);
    } finally {
      this.serving.delete(link);
    }
  }

  private ping(): void {
    const t = this.now();
    for (const link of this.openLinks()) this.send(link, { type: 'ping', t });
  }

  private send(link: SignalingLink, message: LiveMessage): void {
    link.send(message).catch((e: unknown) => {
      // A link closing under a send is ordinary.
      if (link.state !== 'closed') console.warn('[live] a message could not be sent:', errorSummary(e));
    });
  }

  // Polling pace.

  /** Polls every second until no link is connecting, or 30 s after the last one started. */
  private fastPoll(run: number): void {
    this.fastUntil = this.now() + FAST_POLL_FOR_MS;
    if (this.fastTimer !== null) return;
    this.fastTimer = setInterval(() => {
      const connecting = [...this.sessions.values()].some((s) => s.link.state === 'connecting');
      if (!this.isCurrent(run) || !connecting || this.now() >= this.fastUntil) {
        this.stopFastPolling();
        return;
      }
      void this.poll(run);
    }, FAST_POLL_MS);
  }

  private stopFastPolling(): void {
    if (this.fastTimer !== null) clearInterval(this.fastTimer);
    this.fastTimer = null;
  }

  // Reporting.

  private changed(): void {
    try {
      this.o.onChange(this.peers());
    } catch (e) {
      console.error('[live] onChange failed', errorSummary(e));
    }
  }

  private failed(what: Failure, e: unknown): void {
    if (this.failing.has(what)) return;
    this.failing.add(what);
    console.warn(`[live] ${what} failed:`, errorSummary(e));
  }

  private recovered(what: Failure): void {
    this.failing.delete(what);
  }
}
