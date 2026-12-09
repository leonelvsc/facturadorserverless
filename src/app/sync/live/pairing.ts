import { asRecord } from '../../data/convert';
import type { RemoteEvent } from '../../data/repos/sync-apply';
import type { Snapshot } from '../../data/repos/sync-repo';
import { errorSummary } from '../error-summary';
import { type SyncKeys, roomSignalAad } from '../sync-keys';
import type { RoomSide } from '../sync-types';
import { SyncTransportError, type SyncTransportErrorKind } from '../transport-error';
import type { LinkFactory, LinkFailure, LinkSignal, LinkState, SignalingLink } from './link';
import { parseLiveMessage } from './live-messages';
import { type SignalBody, SignalGuard, openSignal, sealSignal } from './signal-guard';
import type { RoomHost, RoomOpened, RoomSignal, RoomTransport } from './signal-transport';
import { type PairingInfo, type SnapshotBegin, SnapshotError, SnapshotReceiver, type SnapshotSink, isSnapshotType, sendSnapshot } from './snapshot';

/**
 * Pairing a new register (spec "Pairing a new register"): an online member (A, PairingHost) opens the group's pairing
 * room for 10 minutes; the new register (B, PairingJoiner), which derived the room id and keys from the group's pairing
 * code, offers a WebRTC link through the room; A answers; once the link is open A asks the cashier, and only after
 * "Permitir" sends its compacted snapshot (sendSnapshot with the pairing's PairingInfo) over the link, end-to-end
 * encrypted with the link's own key. B buffers the whole transfer in memory, and its caller stores it all or nothing,
 * then confirms with `snapshot-done`.
 *
 * The room:
 * - Signals are SignalBody values (a random session and the sender's time; B's offer carries its random `joinerId`),
 *   sealed with `keys.pair` under roomSignalAad(roomId, side, kind), so the function only sees ciphertext. Each side
 *   drops what does not open, fails the SignalGuard (older than 2 minutes), or belongs to another session.
 * - A polls every HOST_POLL_MS and B every JOINER_POLL_MS until the link opens: with the offer, the answer and their ICE
 *   that stays within the room's 60 requests a minute (both sides together). ICE gathered after the link opened is not
 *   posted (the room holds 20 signals).
 * - `rate_limited` (429) is retried, never failed: after a side's n-th 429 in a row, its next poll or send waits
 *   PAIR_BACKOFF_MS[min(n − 1, 4)]; a success resets n. A send answered 429 is posted again with the same sealed body.
 *   `conflict` (409: a full room, or one another box holds) is final.
 * - A poll still in flight when the pairing ends (fetch cannot be aborted from outside) is dropped when it answers.
 * Room links use scope `{ room: roomId }`, with ids MEMBER_ID (A, the answerer) and B's joinerId (the offerer).
 *
 * Never log the pairing code, a key, the room id, a signal or its body (SDP, ICE), a message, the empresa or a row:
 * failures are logged by name and code with errorSummary.
 *
 * No Angular and no PGlite: only relative imports, types aside.
 */

/** A room is open this long after it was opened; B gives up after as long. */
export const PAIRING_MS = 600_000;
/** A reads the room this often while it waits for the link: 15 requests a minute. */
export const HOST_POLL_MS = 4_000;
/** B reads it this often: 20 a minute, leaving 25 of the room's 60 for the offer, the answer and the ICE. */
export const JOINER_POLL_MS = 3_000;
/** B gives up when no link is open this long after it offered (spec: "within 30 seconds"). */
export const JOIN_CONNECT_MS = 30_000;
/** The wait before a side's next request after its 1st, 2nd, 3rd, 4th, then 5th or later 429 in a row. */
export const PAIR_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
/** The member's id on a room link (B's is its random joinerId). */
export const MEMBER_ID = 'member';
/**
 * How long a side that said its last word on the link (`pair-reject`, `snapshot-done`) waits for the other side to close
 * it before it closes it itself: closing at once could drop that word with the connection.
 */
export const LINGER_MS = 5_000;

export type HostPhase = 'waiting' | 'asking' | 'sending' | 'done' | 'rejected' | 'cancelled' | 'expired' | 'failed' | 'no_direct' | 'unreachable';
export type JoinPhase = 'connecting' | 'waiting_consent' | 'receiving';
export type PairingErrorCode = 'no_room' | 'connect_timeout' | 'rejected' | 'cut' | 'busy' | 'no_direct' | 'host_left';

/**
 * Why B's pairing failed, in fixed words (the screen says each in Spanish). Nothing was stored for any of them.
 * - `no_room`: the room answered 404 before B's offer was stored (no open pairing with this code).
 * - `host_left`: the room answered 404 after B's offer was stored: A closed it (its link failed, or "Cancelar").
 * - `no_direct`: B's link closed before opening and this browser gathered no ICE candidate at all (link `no_candidates`).
 * - `connect_timeout`: no open link within JOIN_CONNECT_MS.
 * - `rejected`: A's cashier refused ("Rechazar").
 * - `cut`: the link closed before the whole transfer arrived, or PAIRING_MS ran out.
 * - `busy`: the room answered `conflict`, or its last answer before the connect deadline was `rate_limited`.
 */
export class PairingError extends Error {
  constructor(readonly code: PairingErrorCode) {
    super(`The pairing failed: ${code}`);
    this.name = 'PairingError';
  }
}

/** What B received: the transfer's begin (its vector, cursor, sender and PairingInfo), then everything it carried. */
export interface JoinedSnapshot {
  begin: SnapshotBegin;
  registerEvents: RemoteEvent[];
  rows: RemoteEvent[];
}

/** A send or a wait after the pairing ended: the link that asked closes itself. */
class PairingStopped extends Error {
  constructor() {
    super('The pairing ended');
    this.name = 'PairingStopped';
  }
}

const isTransport = (e: unknown, kind: SyncTransportErrorKind): boolean => e instanceof SyncTransportError && e.kind === kind;

function signalBody(s: LinkSignal, session: string, at: number, joinerId?: string): SignalBody {
  switch (s.kind) {
    case 'offer':
      return joinerId === undefined ? { kind: 'offer', session, at, sdp: s.sdp, salt: s.salt } : { kind: 'offer', session, at, sdp: s.sdp, salt: s.salt, joinerId };
    case 'answer':
      return { kind: 'answer', session, at, sdp: s.sdp, salt: s.salt };
    case 'ice':
      return { kind: 'ice', session, at, candidates: s.candidates };
  }
}

/** The host's end for a link that closed before it ever opened. */
function neverOpened(failure: LinkFailure | null): HostPhase {
  if (failure === 'no_candidates') return 'no_direct';
  return failure === 'unreachable' ? 'unreachable' : 'failed';
}

/** Resolves when `closed` does, or after `ms`, whichever is first. */
function linger(closed: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => clearTimeout(timer));
}

/** One side's pace on the room: its 429s in a row, and the earliest its next request may go. */
class RoomPace {
  private inARow = 0;
  private notBefore = 0;
  /** The room's last answer to this side was `rate_limited`. */
  limited = false;

  constructor(private readonly now: () => number) {}

  /** How long the next request waits (0: it may go now). */
  wait(): number {
    return Math.max(0, this.notBefore - this.now());
  }

  answered(): void {
    this.inARow = 0;
    this.notBefore = 0;
    this.limited = false;
  }

  rateLimited(): void {
    this.inARow++;
    this.notBefore = this.now() + PAIR_BACKOFF_MS[Math.min(this.inARow - 1, PAIR_BACKOFF_MS.length - 1)];
    this.limited = true;
  }

  /** Any other failure: not a 429, not an answer that resets the count. */
  failed(): void {
    this.limited = false;
  }
}

/**
 * One side of the pairing room: sealing and posting its signals, and reading the other side's every `pollMs` (from
 * startPolling until stopPolling or stop), each opened, checked and handed to `onSignal` in order. Room errors of a poll
 * other than a 429 go to `onPollError`; polling goes on unless the owner stops it.
 */
class RoomChannel {
  readonly pace: RoomPace;
  private readonly guard: SignalGuard;
  private readonly seen = new Set<string>();
  /** A signal that did not open was said once already. */
  private dropLogged = false;
  private cursor: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollingOn = false;
  private stopped = false;
  /** Waits in progress (a back-off), so stop() ends them at once. */
  private readonly waits = new Map<ReturnType<typeof setTimeout>, () => void>();

  constructor(
    private readonly o: {
      room: RoomTransport;
      roomId: string;
      key: CryptoKey;
      side: RoomSide;
      now: () => number;
      pollMs: number;
      onSignal: (body: SignalBody) => void;
      onPollError: (e: unknown) => void;
    },
  ) {
    this.pace = new RoomPace(o.now);
    this.guard = new SignalGuard(o.now);
  }

  /** Runs one room request, again after the back-off while it answers 429. Rejects with any other error, or once stopped. */
  async request<T>(fn: () => Promise<T>): Promise<T> {
    for (;;) {
      await this.sleep(this.pace.wait());
      if (this.stopped) throw new PairingStopped();
      try {
        const v = await fn();
        this.pace.answered();
        return v;
      } catch (e) {
        if (isTransport(e, 'rate_limited')) {
          this.pace.rateLimited();
          continue;
        }
        this.pace.failed();
        throw e;
      }
    }
  }

  /** Seals `body` for the other side and posts it (the same sealed body again after a 429). */
  async send(body: SignalBody): Promise<void> {
    if (body.kind === 'hello') throw new RangeError('A pairing room carries no hello');
    const kind = body.kind;
    const sealed = await sealSignal(this.o.key, roomSignalAad(this.o.roomId, this.o.side, kind), body);
    await this.request(() => this.o.room.send(kind, sealed));
  }

  startPolling(): void {
    if (this.stopped || this.pollingOn) return;
    this.pollingOn = true;
    this.schedule(this.o.pollMs);
  }

  stopPolling(): void {
    this.pollingOn = false;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** Ends everything: no more polls, sends or waits; a poll in flight is dropped when it answers. */
  stop(): void {
    this.stopped = true;
    this.stopPolling();
    for (const [timer, resolve] of this.waits) {
      clearTimeout(timer);
      resolve();
    }
    this.waits.clear();
  }

  private get active(): boolean {
    return this.pollingOn && !this.stopped;
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.waits.delete(timer);
        resolve();
      }, ms);
      this.waits.set(timer, resolve);
    });
  }

  private schedule(ms: number): void {
    if (!this.active) return;
    this.pollTimer = setTimeout(() => void this.poll(), ms);
  }

  private async poll(): Promise<void> {
    this.pollTimer = null;
    if (!this.active) return;
    // A send's 429 holds this side's polls back too.
    const wait = this.pace.wait();
    if (wait > 0) {
      this.schedule(wait);
      return;
    }
    let next = this.o.pollMs;
    try {
      const page = await this.o.room.poll(this.cursor);
      // The pairing ended while the request was out: its answer is not this pairing's any more.
      if (!this.active) return;
      this.pace.answered();
      this.cursor = page.cursor ?? this.cursor;
      for (const s of page.signals) {
        await this.receive(s);
        if (!this.active) return;
      }
    } catch (e) {
      if (!this.active) return;
      if (isTransport(e, 'rate_limited')) {
        this.pace.rateLimited();
        next = Math.max(next, this.pace.wait());
      } else {
        this.pace.failed();
        this.o.onPollError(e);
      }
    }
    if (this.pollTimer === null) this.schedule(next);
  }

  private async receive(s: RoomSignal): Promise<void> {
    if (this.seen.has(s.id) || s.side === this.o.side) return;
    this.seen.add(s.id);
    let body: SignalBody | null;
    try {
      body = await openSignal(this.o.key, roomSignalAad(this.o.roomId, s.side, s.kind), s, s.kind);
    } catch (e) {
      console.warn('[pairing] a signal could not be opened:', errorSummary(e));
      return;
    }
    if (body === null) {
      // Another key (another group, or not the pair key) or another room's AAD: dropped. Said once, in fixed words.
      if (!this.dropLogged) console.warn('[pairing] a signal did not open with the pairing key and was dropped');
      this.dropLogged = true;
      return;
    }
    if (!this.guard.accept(body) || !this.active) return;
    this.o.onSignal(body);
  }
}

/**
 * The online member's side (A). `start` opens the room (a signed POST, through RoomHost) and reads it every
 * HOST_POLL_MS; it answers the first joiner's offer only (a later joinerId gets nothing). At link open the phase is
 * `asking` and nothing is sent. `allow` runs once (a second call does nothing): `sending`, the snapshot sent with
 * `pairing`, then `done` once B's `snapshot-done` of that transfer arrives. `reject` sends `pair-reject`, then closes.
 * `done`, `reject`, `cancel`, the room's expiry (expiresAt: what its opening answered, at most PAIRING_MS away), or a
 * link that closes before `done` close the link and the room (a signed DELETE); after that nothing more is read, sent
 * or reported. A `conflict` from the room ends in `failed`, a room that answers 404 in `expired`. A link that closes
 * before it opened ends in `no_direct` when this browser gathered no ICE candidate (link `no_candidates`), in
 * `unreachable` when no path to B worked, else in `failed`; one that closes after it opened, in `failed`.
 */
export class PairingHost {
  private readonly now: () => number;
  private readonly channel: RoomChannel;
  private phase: HostPhase | null = null;
  private started = false;
  private opened = false;
  private ended = false;
  private allowed = false;
  private link: SignalingLink | null = null;
  private joiner: { id: string; session: string } | null = null;
  private transfer: string | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;
  private expires: number | null = null;
  private linkClosed: Promise<void> = Promise.resolve();
  private pollFailing = false;

  constructor(
    private readonly o: {
      room: RoomHost;
      roomId: string;
      keys: SyncKeys;
      groupKey: CryptoKey;
      linkFactory: LinkFactory;
      snapshot: () => Promise<Snapshot>;
      fromName: string;
      pairing: PairingInfo;
      onPhase: (p: HostPhase) => void;
      now?: () => number;
    },
  ) {
    this.now = o.now ?? (() => Date.now());
    this.channel = new RoomChannel({
      room: o.room,
      roomId: o.roomId,
      key: o.keys.pair,
      side: 'member',
      now: this.now,
      pollMs: HOST_POLL_MS,
      onSignal: (body) => this.onSignal(body),
      onPollError: (e) => this.onRoomError(e),
    });
  }

  /**
   * When the room expires (this clock's ms), once open: the time its opening answered (a room kept from an earlier
   * opening keeps its expiry), else PAIRING_MS after it opened; never later than that. Null before.
   */
  get expiresAt(): number | null {
    return this.expires;
  }

  /** Opens the room and starts reading it; resolves once it is open (`waiting`) or could not be (`failed`). */
  async start(): Promise<void> {
    if (this.started || this.ended) return;
    this.started = true;
    let opened: RoomOpened;
    try {
      opened = await this.channel.request(() => this.o.room.open());
    } catch (e) {
      if (this.ended) return;
      console.warn('[pairing] the room could not be opened:', errorSummary(e));
      await this.finish('failed');
      return;
    }
    this.opened = true;
    // Cancelled while it opened: the room it just opened closes again.
    if (this.ended) {
      await this.closeRoom();
      return;
    }
    const now = this.now();
    const answered = opened.expiresAt === null ? Number.NaN : Date.parse(opened.expiresAt);
    this.expires = Number.isFinite(answered) ? Math.min(Math.max(answered, now), now + PAIRING_MS) : now + PAIRING_MS;
    this.setPhase('waiting');
    this.expiry = setTimeout(() => void this.finish('expired'), this.expires - now);
    this.channel.startPolling();
  }

  /** "Permitir": sends the snapshot once. Resolves once it was sent (or failed); `done` comes with B's confirmation. */
  async allow(): Promise<void> {
    const link = this.link;
    if (this.allowed || this.ended || this.phase !== 'asking' || link === null) return;
    this.allowed = true;
    const transfer = crypto.randomUUID();
    this.transfer = transfer;
    this.setPhase('sending');
    try {
      const snap = await this.o.snapshot();
      if (this.ended || link.state !== 'open') return;
      await sendSnapshot(link, snap, { fromName: this.o.fromName, pairing: this.o.pairing, transfer });
    } catch (e) {
      if (this.ended) return;
      console.warn('[pairing] the snapshot could not be sent:', errorSummary(e));
      await this.finish('failed');
    }
  }

  /** "Rechazar": tells B (`pair-reject`), then closes the link and the room. */
  async reject(): Promise<void> {
    const link = this.link;
    if (this.ended || this.phase !== 'asking' || link === null) return;
    this.end('rejected');
    try {
      await link.send({ type: 'pair-reject' });
      await linger(this.linkClosed, LINGER_MS);
    } catch (e) {
      if (link.state !== 'closed') console.warn('[pairing] the refusal could not be sent:', errorSummary(e));
    }
    link.close();
    await this.closeRoom();
  }

  /** "Cancelar" (or leaving the page): closes the link and the room. */
  async cancel(): Promise<void> {
    await this.finish('cancelled');
  }

  private setPhase(p: HostPhase): void {
    this.phase = p;
    try {
      this.o.onPhase(p);
    } catch (e) {
      console.error('[pairing] onPhase failed', errorSummary(e));
    }
  }

  /** The end: `phase`, and nothing more is read or reported. The link and the room are the caller's to close. */
  private end(phase: HostPhase): void {
    this.ended = true;
    if (this.expiry !== null) clearTimeout(this.expiry);
    this.expiry = null;
    this.channel.stop();
    this.setPhase(phase);
  }

  private async finish(phase: HostPhase): Promise<void> {
    if (this.ended) return;
    this.end(phase);
    this.link?.close();
    await this.closeRoom();
  }

  private async closeRoom(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    try {
      await this.o.room.close();
    } catch (e) {
      // Closed or expired already: nothing left to close. Anything else expires within 10 minutes anyway.
      if (!isTransport(e, 'not_found')) console.warn('[pairing] the room could not be closed:', errorSummary(e));
    }
  }

  private onRoomError(e: unknown): void {
    if (this.ended) return;
    if (isTransport(e, 'conflict')) {
      void this.finish('failed');
    } else if (isTransport(e, 'not_found')) {
      void this.finish('expired');
    } else {
      // A network failure, a 5xx: the next poll tries again.
      if (!this.pollFailing) console.warn('[pairing] the room could not be read:', errorSummary(e));
      this.pollFailing = true;
    }
  }

  private onSignal(body: SignalBody): void {
    if (this.ended) return;
    if (body.kind === 'offer') {
      // The first joiner's offer only; later joiners get nothing.
      if (this.joiner !== null || body.joinerId === undefined) return;
      this.joiner = { id: body.joinerId.toLowerCase(), session: body.session.toLowerCase() };
      this.connect(this.joiner, body);
    } else if (body.kind === 'ice' && this.joiner !== null && this.link !== null && body.session.toLowerCase() === this.joiner.session) {
      void this.link.handleSignal({ kind: 'ice', candidates: body.candidates });
    }
  }

  private connect(joiner: { id: string; session: string }, offer: Extract<SignalBody, { kind: 'offer' }>): void {
    let link: SignalingLink;
    try {
      link = this.o.linkFactory({
        role: 'answerer',
        selfId: MEMBER_ID,
        peerId: joiner.id,
        session: joiner.session,
        scope: { room: this.o.roomId },
        groupKey: this.o.groupKey,
        sendSignal: (s) => this.sendSignal(link, s, joiner.session),
      });
    } catch (e) {
      console.warn('[pairing] a link could not be created:', errorSummary(e));
      void this.finish('failed');
      return;
    }
    this.link = link;
    let closed!: () => void;
    this.linkClosed = new Promise<void>((resolve) => (closed = resolve));
    link.onState = (state) => {
      if (state === 'closed') closed();
      this.onLinkState(link, state);
    };
    link.onMessage = (message) => this.onLinkMessage(link, message);
    void link.handleSignal({ kind: 'offer', sdp: offer.sdp, salt: offer.salt });
  }

  private async sendSignal(link: SignalingLink, s: LinkSignal, session: string): Promise<void> {
    if (this.ended) throw new PairingStopped();
    // Candidates found once the link is open help nobody, and the room holds 20 signals.
    if (s.kind === 'ice' && link.state === 'open') return;
    try {
      await this.channel.send(signalBody(s, session, this.now()));
    } catch (e) {
      // The link opened while this signal waited (a back-off, say): it needs it no more, and must not close over it.
      if (link.state === 'open') return;
      if (!this.ended) {
        if (isTransport(e, 'conflict')) void this.finish('failed');
        else if (isTransport(e, 'not_found')) void this.finish('expired');
      }
      throw e;
    }
  }

  private onLinkState(link: SignalingLink, state: LinkState): void {
    if (link !== this.link || this.ended) return;
    if (state === 'open') {
      this.channel.stopPolling();
      this.setPhase('asking');
    } else if (state === 'closed') {
      // Before `done`: B's tab closed, the connection dropped, or it never connected (then the link says why).
      void this.finish(this.phase === 'waiting' ? neverOpened(link.failure) : 'failed');
    }
  }

  private onLinkMessage(link: SignalingLink, raw: unknown): void {
    if (link !== this.link || this.ended) return;
    const m = parseLiveMessage(raw);
    if (m?.type === 'snapshot-done' && this.transfer !== null && m.transfer === this.transfer) void this.finish('done');
  }
}

/**
 * The new register's side (B). `run` posts its offer (with a random joinerId) through the certificate-free room route
 * and reads the room every JOINER_POLL_MS; it resolves with the whole transfer, buffered in memory, and rejects with a
 * PairingError (see its codes) or, for a malformed transfer, a SnapshotError. Phases: `connecting`, `waiting_consent` at
 * link open, `receiving` at the transfer's begin. Only a begin with a PairingInfo starts a transfer; `pair-reject` before
 * it is `rejected`. `confirm` (once everything is stored) sends `snapshot-done` and closes; `abort` closes without it
 * (nothing was stored).
 */
export class PairingJoiner {
  private readonly now: () => number;
  private readonly channel: RoomChannel;
  private readonly joinerId = crypto.randomUUID();
  private readonly session = crypto.randomUUID();
  private promise: Promise<JoinedSnapshot> | null = null;
  private settle: { resolve: (s: JoinedSnapshot) => void; reject: (e: unknown) => void } | null = null;
  private link: SignalingLink | null = null;
  private opened = false;
  private ended = false;
  private receiver: SnapshotReceiver | null = null;
  private begin: SnapshotBegin | null = null;
  private readonly events: RemoteEvent[] = [];
  private readonly rows: RemoteEvent[] = [];
  private result: JoinedSnapshot | null = null;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  private linkClosed: Promise<void> = Promise.resolve();
  private pollFailing = false;
  /** The room stored B's offer: a 404 after that means A closed the room, not that there was none. */
  private offerStored = false;

  constructor(
    private readonly o: {
      room: RoomTransport;
      roomId: string;
      keys: SyncKeys;
      groupKey: CryptoKey;
      linkFactory: LinkFactory;
      onPhase: (p: JoinPhase) => void;
      now?: () => number;
    },
  ) {
    this.now = o.now ?? (() => Date.now());
    this.channel = new RoomChannel({
      room: o.room,
      roomId: o.roomId,
      key: o.keys.pair,
      side: 'joiner',
      now: this.now,
      pollMs: JOINER_POLL_MS,
      onSignal: (body) => this.onSignal(body),
      onPollError: (e) => this.onRoomError(e),
    });
  }

  run(): Promise<JoinedSnapshot> {
    if (this.promise !== null) return this.promise;
    this.promise = new Promise<JoinedSnapshot>((resolve, reject) => (this.settle = { resolve, reject }));
    this.setPhase('connecting');
    this.timers.push(
      setTimeout(() => {
        if (!this.opened) this.fail(this.channel.pace.limited ? 'busy' : 'connect_timeout');
      }, JOIN_CONNECT_MS),
      setTimeout(() => this.fail('cut'), PAIRING_MS),
    );
    let link: SignalingLink;
    try {
      link = this.o.linkFactory({
        role: 'offerer',
        selfId: this.joinerId,
        peerId: MEMBER_ID,
        session: this.session,
        scope: { room: this.o.roomId },
        groupKey: this.o.groupKey,
        sendSignal: (s) => this.sendSignal(link, s),
      });
    } catch (e) {
      this.failWith(e);
      return this.promise;
    }
    this.link = link;
    let closed!: () => void;
    this.linkClosed = new Promise<void>((resolve) => (closed = resolve));
    link.onState = (state) => {
      if (state === 'closed') closed();
      this.onLinkState(link, state);
    };
    link.onMessage = (message) => this.onLinkMessage(link, message);
    this.channel.startPolling();
    void link.start();
    return this.promise;
  }

  /** Everything is stored: tells A (`snapshot-done`), waits for A to close the link (at most LINGER_MS), then closes. */
  async confirm(): Promise<void> {
    const link = this.link;
    const result = this.result;
    if (this.ended || result === null || link === null) return;
    this.ended = true;
    this.channel.stop();
    try {
      await link.send({ type: 'snapshot-done', transfer: result.begin.transfer });
      await linger(this.linkClosed, LINGER_MS);
    } catch (e) {
      // A's tab may be gone already: B has everything, only A's screen misses the news.
      if (link.state !== 'closed') console.warn('[pairing] the confirmation could not be sent:', errorSummary(e));
    }
    link.close();
  }

  /** Stops (the screen went away, or storing failed): closes the link without confirming; `run` rejects with `cut`. */
  abort(): void {
    if (this.ended) return;
    if (this.result === null) {
      this.fail('cut');
      return;
    }
    this.ended = true;
    this.channel.stop();
    this.link?.close();
  }

  private setPhase(p: JoinPhase): void {
    try {
      this.o.onPhase(p);
    } catch (e) {
      console.error('[pairing] onPhase failed', errorSummary(e));
    }
  }

  private fail(code: PairingErrorCode): void {
    this.failWith(new PairingError(code));
  }

  private failWith(e: unknown): void {
    if (this.ended || this.result !== null) return;
    this.ended = true;
    for (const t of this.timers) clearTimeout(t);
    this.channel.stop();
    this.receiver?.fail('closed');
    this.link?.close();
    this.settle?.reject(e);
  }

  private onRoomError(e: unknown): void {
    if (this.ended || this.opened) return;
    if (isTransport(e, 'not_found')) {
      this.fail(this.offerStored ? 'host_left' : 'no_room');
    } else if (isTransport(e, 'conflict')) {
      this.fail('busy');
    } else {
      if (!this.pollFailing) console.warn('[pairing] the room could not be read:', errorSummary(e));
      this.pollFailing = true;
    }
  }

  private async sendSignal(link: SignalingLink, s: LinkSignal): Promise<void> {
    if (this.ended) throw new PairingStopped();
    if (s.kind === 'ice' && link.state === 'open') return;
    try {
      await this.channel.send(signalBody(s, this.session, this.now(), s.kind === 'offer' ? this.joinerId : undefined));
      if (s.kind === 'offer') this.offerStored = true;
    } catch (e) {
      // The link opened while this signal waited: it needs it no more, and must not close over it.
      if (link.state === 'open') return;
      if (!this.ended && !this.opened) {
        if (isTransport(e, 'not_found')) this.fail(this.offerStored ? 'host_left' : 'no_room');
        else if (isTransport(e, 'conflict')) this.fail('busy');
      }
      throw e;
    }
  }

  private onSignal(body: SignalBody): void {
    const link = this.link;
    if (this.ended || link === null || body.session.toLowerCase() !== this.session) return;
    if (body.kind === 'answer') void link.handleSignal({ kind: 'answer', sdp: body.sdp, salt: body.salt });
    else if (body.kind === 'ice') void link.handleSignal({ kind: 'ice', candidates: body.candidates });
  }

  private onLinkState(link: SignalingLink, state: LinkState): void {
    if (link !== this.link || this.ended) return;
    if (state === 'open') {
      this.opened = true;
      this.channel.stopPolling();
      this.setPhase('waiting_consent');
    } else if (state === 'closed') {
      if (this.result !== null) return;
      if (!this.opened) this.fail(link.failure === 'no_candidates' ? 'no_direct' : this.channel.pace.limited ? 'busy' : 'connect_timeout');
      // During a transfer the receiver decides: a transfer whose end arrived is whole.
      else if (this.receiver !== null) this.receiver.fail('closed');
      else this.fail('cut');
    }
  }

  private onLinkMessage(link: SignalingLink, raw: unknown): void {
    if (link !== this.link || this.ended || this.result !== null) return;
    const m = parseLiveMessage(raw);
    if (m === null) {
      // A malformed part of the transfer: it cannot be whole.
      if (this.receiver !== null && isSnapshotType(asRecord(raw)?.['type'])) this.receiver.fail('malformed');
      return;
    }
    switch (m.type) {
      case 'pair-reject':
        if (this.receiver === null) this.fail('rejected');
        return;
      case 'snapshot-begin':
        if (this.receiver === null) this.startTransfer(m);
        else void this.receiver.handle(m);
        return;
      case 'snapshot-registers':
      case 'snapshot-rows':
      case 'snapshot-end':
        void this.receiver?.handle(m);
        return;
      default:
        return;
    }
  }

  private startTransfer(m: SnapshotBegin): void {
    // Only a pairing's snapshot (with the empresa and the environment) makes a register.
    if (m.pairing === null) {
      this.failWith(new SnapshotError('malformed'));
      return;
    }
    const receiver = new SnapshotReceiver(this.bufferSink());
    this.receiver = receiver;
    receiver.done.then(
      () => this.received(),
      (e: unknown) => this.failWith(e instanceof SnapshotError && (e.code === 'closed' || e.code === 'idle') ? new PairingError('cut') : e),
    );
    this.setPhase('receiving');
    void receiver.handle(m);
  }

  /** All or nothing: the transfer stays in memory until the caller stores it in one transaction. */
  private bufferSink(): SnapshotSink {
    return {
      begin: async (m) => {
        this.begin = m;
      },
      registers: async (events) => {
        for (const e of events) this.events.push(e);
      },
      rows: async (rows) => {
        for (const r of rows) this.rows.push(r);
      },
      end: async () => undefined,
    };
  }

  private received(): void {
    if (this.ended || this.begin === null) return;
    for (const t of this.timers) clearTimeout(t);
    this.result = { begin: this.begin, registerEvents: this.events, rows: this.rows };
    this.settle?.resolve(this.result);
  }
}
