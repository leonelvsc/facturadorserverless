import { toBase64 } from '../../crypto/pem';
import { LIVE_SALT_BYTES } from '../sync-keys';
import type { LinkFactory, LinkFailure, LinkOptions, LinkSignal, LinkState, SignalingLink } from './link';
import { CONNECT_TIMEOUT_MS } from './peer-link';

/**
 * In-memory live links for the mesh's unit tests (the WebRTC one is PeerLink, tested in tools/e2e/live-link.mjs). The
 * fakes negotiate through the mesh's signals like PeerLink does: the offerer sends an offer with the fake SDP
 * `fake:<session>`, the answerer answers it, and each side sends one `ice` batch after its description. The offerer's
 * link opens when the answer reaches it (the answerer's end opens with it), unless the pair is blocked; a link that is
 * not open within the connect timeout closes, as PeerLink's does.
 *
 * Open links deliver JSON-cloned messages with setTimeout(0), in order: each end queues what it sends and one timer
 * delivers the queue, because fake timers give a 0 ms timeout set during a tick 1 ms more than one set outside it, so
 * separate timers could let a later message overtake an earlier one. A muted direction drops them. Closing one end of
 * an open pair closes the other end (setTimeout(0)), as a data channel does.
 *
 * `failure` follows PeerLink's: a link that times out before opening is `unreachable` (a fake always gathers its one
 * candidate), and one whose network gathers nothing for it sends its description without candidates and then closes
 * as `no_candidates` (setTimeout(0)), as Firefox does when it can gather no ICE candidate at all.
 */

export interface SentMessage {
  from: string;
  to: string;
  session: string;
  /** Date.now() when it was sent. */
  at: number;
  /** The JSON clone that was (or, when muted, would have been) delivered. */
  message: unknown;
}

const pairKey = (a: string, b: string): string => [a.toLowerCase(), b.toLowerCase()].sort().join('|');
const wayKey = (from: string, to: string): string => `${from.toLowerCase()}>${to.toLowerCase()}`;
const fakeSdp = (session: string): string => `fake:${session.toLowerCase()}`;
const fakeSalt = (): string => toBase64(crypto.getRandomValues(new Uint8Array(LIVE_SALT_BYTES)));
const fakeCandidate = (session: string): RTCIceCandidateInit => ({
  candidate: `candidate:fake ${session} 1 udp 1 192.0.2.1 9 typ host`,
  sdpMid: '0',
  sdpMLineIndex: 0,
});

export class FakeLink implements SignalingLink {
  readonly peerId: string;
  readonly session: string;
  readonly selfId: string;
  readonly role: LinkOptions['role'];
  readonly createdAt = Date.now();
  openedAt: number | null = null;
  closedAt: number | null = null;
  /** Every signal handed to handleSignal, in order. */
  readonly received: LinkSignal[] = [];
  onMessage: ((message: unknown) => void) | null = null;
  onState: ((s: LinkState) => void) | null = null;

  private current: LinkState = 'connecting';
  private failed: LinkFailure | null = null;
  /** Messages sent and not delivered yet, in order, and whether a timer will deliver them. */
  private readonly outbox: unknown[] = [];
  private flushing = false;
  private described = false;
  private answered = false;
  private counterpart: FakeLink | null = null;
  private readonly connectTimer: ReturnType<typeof setTimeout>;
  private readonly sendSignal: LinkOptions['sendSignal'];

  constructor(
    private readonly network: FakeLinkNetwork,
    o: LinkOptions,
    connectTimeoutMs: number,
  ) {
    this.peerId = o.peerId.toLowerCase();
    this.session = o.session.toLowerCase();
    this.selfId = o.selfId.toLowerCase();
    this.role = o.role;
    this.sendSignal = o.sendSignal;
    this.connectTimer = setTimeout(() => {
      if (this.current !== 'connecting') return;
      this.failed = 'unreachable';
      this.close();
    }, connectTimeoutMs);
  }

  get state(): LinkState {
    return this.current;
  }

  get failure(): LinkFailure | null {
    return this.failed;
  }

  async start(): Promise<void> {
    if (this.role !== 'offerer' || this.described || this.current === 'closed') return;
    this.described = true;
    await this.describe('offer');
  }

  async handleSignal(s: LinkSignal): Promise<void> {
    this.received.push(s);
    if (this.current === 'closed') return;
    switch (s.kind) {
      case 'offer':
        if (this.role !== 'answerer' || this.answered) return;
        if (s.sdp !== fakeSdp(this.session)) return this.close();
        this.answered = true;
        this.described = true;
        await this.describe('answer');
        return;
      case 'answer':
        if (this.role !== 'offerer' || !this.described || this.answered) return;
        if (s.sdp !== fakeSdp(this.session)) return this.close();
        this.answered = true;
        this.network.connect(this);
        return;
      case 'ice':
        return;
    }
  }

  send(message: unknown): Promise<void> {
    if (this.current !== 'open') return Promise.reject(new Error('The fake link is not open'));
    if (this.network.takeFailure(this.selfId, this.peerId, message)) return Promise.reject(new RangeError('The fake link refused the message'));
    const clone: unknown = JSON.parse(JSON.stringify(message) ?? 'null');
    this.network.sent.push({ from: this.selfId, to: this.peerId, session: this.session, at: Date.now(), message: clone });
    const peer = this.counterpart;
    if (peer !== null && !this.network.isMuted(this.selfId, this.peerId)) {
      this.outbox.push(this.network.altered(this.selfId, this.peerId, clone));
      if (!this.flushing) {
        this.flushing = true;
        setTimeout(() => {
          this.flushing = false;
          for (const m of this.outbox.splice(0)) peer.deliver(m);
        }, 0);
      }
    }
    return Promise.resolve();
  }

  close(): void {
    if (this.current === 'closed') return;
    clearTimeout(this.connectTimer);
    this.closedAt = Date.now();
    this.setState('closed');
    const peer = this.counterpart;
    if (peer !== null) setTimeout(() => peer.close(), 0);
  }

  /** Called by the network once the offerer has the answer and the pair is not blocked. */
  pairWith(peer: FakeLink): void {
    if (this.current !== 'connecting') return;
    this.counterpart = peer;
    clearTimeout(this.connectTimer);
    this.openedAt = Date.now();
    this.setState('open');
  }

  /** Whether this answerer has answered `offerer`'s offer and still waits to open. */
  answers(offerer: FakeLink): boolean {
    return (
      this.role === 'answerer' &&
      this.answered &&
      this.current === 'connecting' &&
      this.session === offerer.session &&
      this.selfId === offerer.peerId &&
      this.peerId === offerer.selfId
    );
  }

  private async describe(kind: 'offer' | 'answer'): Promise<void> {
    try {
      await this.sendSignal({ kind, sdp: fakeSdp(this.session), salt: fakeSalt() });
      if (this.current === 'closed') return;
      if (this.network.gathersNothing(this)) {
        setTimeout(() => {
          if (this.current !== 'connecting') return;
          this.failed = 'no_candidates';
          this.close();
        }, 0);
        return;
      }
      await this.sendSignal({ kind: 'ice', candidates: [fakeCandidate(this.session)] });
    } catch {
      this.close();
    }
  }

  private deliver(message: unknown): void {
    if (this.current !== 'open') return;
    try {
      this.onMessage?.(message);
    } catch (e) {
      this.network.errors.push(e);
    }
  }

  private setState(s: LinkState): void {
    this.current = s;
    try {
      this.onState?.(s);
    } catch (e) {
      this.network.errors.push(e);
    }
  }
}

export class FakeLinkNetwork {
  /** Every message sent on an open link, muted or not, in order. */
  readonly sent: SentMessage[] = [];
  /** What a message or state handler threw (PeerLink would log it); a test expects none. */
  readonly errors: unknown[] = [];
  readonly factory: LinkFactory;

  private readonly all: FakeLink[] = [];
  private readonly blocked = new Set<string>();
  private readonly muted = new Set<string>();
  private readonly tampers = new Map<string, (message: unknown) => unknown>();
  private readonly failures = new Map<string, { n: number; type: string | undefined }>();
  private noCandidates: ((link: FakeLink) => boolean) | null = null;
  private allBlocked = false;

  constructor(opts: { connectTimeoutMs?: number } = {}) {
    const timeout = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.factory = (o) => {
      const link = new FakeLink(this, o, timeout);
      this.all.push(link);
      return link;
    };
  }

  /** Links between a and b never open, either way (no route between them). */
  block(a: string, b: string): void {
    this.blocked.add(pairKey(a, b));
  }

  unblock(a: string, b: string): void {
    this.blocked.delete(pairKey(a, b));
  }

  /** No link ever opens (no route between any two ends): each closes as `unreachable` at the connect timeout. */
  blockAll(): void {
    this.allBlocked = true;
  }

  /** Links `which` matches gather no ICE candidate: each closes as `no_candidates` right after its description. */
  gatherNothing(which: (link: FakeLink) => boolean): void {
    this.noCandidates = which;
  }

  gathersNothing(link: FakeLink): boolean {
    return this.noCandidates?.(link) ?? false;
  }

  /** Messages from a to b are dropped (b stops hearing a's pongs). */
  mute(a: string, b: string): void {
    this.muted.add(wayKey(a, b));
  }

  unmute(a: string, b: string): void {
    this.muted.delete(wayKey(a, b));
  }

  isMuted(from: string, to: string): boolean {
    return this.muted.has(wayKey(from, to));
  }

  /** What a to b delivers goes through `fn` first (`sent` keeps what was sent); null stops it. */
  tamper(a: string, b: string, fn: ((message: unknown) => unknown) | null): void {
    if (fn === null) this.tampers.delete(wayKey(a, b));
    else this.tampers.set(wayKey(a, b), fn);
  }

  altered(from: string, to: string, message: unknown): unknown {
    const fn = this.tampers.get(wayKey(from, to));
    return fn === undefined ? message : fn(message);
  }

  /** The next `n` sends from a to b (of messages of `type`, when given) reject, as a link that refuses a message. */
  failSends(a: string, b: string, n: number, type?: string): void {
    this.failures.set(wayKey(a, b), { n, type });
  }

  takeFailure(from: string, to: string, message: unknown): boolean {
    const f = this.failures.get(wayKey(from, to));
    if (f === undefined || f.n <= 0) return false;
    if (f.type !== undefined && (message as { type?: unknown } | null)?.type !== f.type) return false;
    f.n--;
    return true;
  }

  /** Every link created, in order, closed ones included. */
  links(): FakeLink[] {
    return [...this.all];
  }

  /** The offerer got the answer: both ends open (setTimeout(0)), unless blocked or the answerer is gone. */
  connect(offerer: FakeLink): void {
    if (this.allBlocked || this.blocked.has(pairKey(offerer.selfId, offerer.peerId))) return;
    const answerer = this.all.find((l) => l.answers(offerer));
    if (answerer === undefined) return;
    setTimeout(() => {
      if (offerer.state !== 'connecting' || answerer.state !== 'connecting') return;
      offerer.pairWith(answerer);
      answerer.pairWith(offerer);
    }, 0);
  }
}
