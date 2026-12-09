import { fromBase64, toBase64 } from '../../crypto/pem';
import { asRecord } from '../../data/convert';
import { errorSummary } from '../error-summary';
import { openBytes, sealBytes } from '../sync-crypto';
import { LIVE_SALT_BYTES, deriveLiveKey, liveAad } from '../sync-keys';
import { ChannelClosedError, MAX_MESSAGE_BYTES, Reassembler, encodeFrames, sendWithBackpressure } from './frames';
import type { LinkFailure, LinkOptions, LinkSignal, LinkState, SignalingLink } from './link';
import { MAX_CANDIDATES, MAX_CANDIDATE_BYTES } from './signal-guard';

/**
 * The WebRTC live link (spec "Live link between members", "Hardening"): one RTCPeerConnection with one ordered,
 * reliable data channel. The offer and the answer go out at once, and candidates follow in batches (trickle ICE). Each
 * side adds 16 random salt bytes, and the connection's key comes from both salts and both ids (deriveLiveKey). Every
 * message is sealed with that key, cut into frames, and sent under backpressure (frames.ts).
 *
 * The link closes when a message fails to decrypt, the frames do not reassemble, it is not open within 30 s, the
 * channel closes, or the connection fails. start() and handleSignal() never reject: a failure closes the link. A link
 * that closes before it opened because the connection failed or timed out records `failure`: `no_candidates` when its
 * connection gathered no local ICE candidate at all, `unreachable` otherwise.
 *
 * Never log the SDP, a candidate, a salt, a key or a message: errors are logged with errorSummary only.
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports.
 */

export const RTC_CONFIG: RTCConfiguration = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
export const CHANNEL_LABEL = 'facturador-sync-v1';
/** Local candidates gathered within this window go out in one `ice` signal. */
export const ICE_BATCH_MS = 250;
/** The data channel must be open this long after the link is created, or the link closes. */
export const CONNECT_TIMEOUT_MS = 30_000;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export interface PeerLinkDeps {
  rtc?: RTCConfiguration;
  createPeerConnection?: (c: RTCConfiguration) => RTCPeerConnection;
  connectTimeoutMs?: number;
}

/** Why a link closed; `local` and `peer` are the ordinary ends and are not logged. */
type CloseReason = 'local' | 'peer' | 'timeout' | 'connection' | 'negotiation' | 'signal' | 'frames' | 'message' | 'protocol';

export class PeerLink implements SignalingLink {
  readonly peerId: string;
  readonly session: string;
  onMessage: ((message: unknown) => void) | null = null;
  onState: ((s: LinkState) => void) | null = null;

  private current: LinkState = 'connecting';
  private readonly role: LinkOptions['role'];
  private readonly selfId: string;
  private readonly sendSignal: LinkOptions['sendSignal'];
  private readonly sendAad: string;
  private readonly receiveAad: string;
  private readonly pc: RTCPeerConnection;
  /** Only until this link's key is derived (or the link closes). */
  private groupKey: CryptoKey | null;
  /** This connection's key, from both salts; null until the peer's salt arrives, and again once closed. */
  private key: CryptoKey | null = null;
  private readonly salt = crypto.getRandomValues(new Uint8Array(LIVE_SALT_BYTES));
  private channel: RTCDataChannel | null = null;
  private readonly reassembler = new Reassembler();
  private nextMsgId = 0;
  /** Each chain runs its steps one at a time: negotiation steps, outgoing messages, incoming messages. */
  private negotiating: Promise<void> = Promise.resolve();
  private sending: Promise<void> = Promise.resolve();
  private receiving: Promise<void> = Promise.resolve();
  private started = false;
  /** This side's offer or answer went out: candidates may follow. */
  private described = false;
  private remoteSet = false;
  /** The peer's candidates that arrived before its description. */
  private heldRemote: RTCIceCandidateInit[] = [];
  /** This side's candidates waiting for the batch timer. */
  private pendingLocal: RTCIceCandidateInit[] = [];
  private iceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly connectTimer: ReturnType<typeof setTimeout>;
  /** A refused remote candidate is logged once per link. */
  private candidateRefused = false;
  /** Local candidates the connection gathered, sent or not (one too long to send still shows ICE works here). */
  private gathered = 0;
  private failed: LinkFailure | null = null;
  /** Aborted when the link closes: ends a send waiting on backpressure and a pending negotiation step. */
  private readonly lifetime = new AbortController();
  /** Resolves when the link closes. */
  private readonly closed = new Promise<void>((resolve) => this.lifetime.signal.addEventListener('abort', () => resolve(), { once: true }));

  constructor(o: LinkOptions, deps: PeerLinkDeps = {}) {
    this.peerId = o.peerId;
    this.session = o.session;
    this.role = o.role;
    this.selfId = o.selfId;
    this.groupKey = o.groupKey;
    this.sendSignal = o.sendSignal;
    this.sendAad = liveAad(o.scope, o.selfId, o.peerId);
    this.receiveAad = liveAad(o.scope, o.peerId, o.selfId);
    const create = deps.createPeerConnection ?? ((c: RTCConfiguration) => new RTCPeerConnection(c));
    this.pc = create(deps.rtc ?? RTC_CONFIG);
    this.pc.addEventListener('icecandidate', (e) => this.onLocalCandidate(e.candidate));
    this.pc.addEventListener('connectionstatechange', () => {
      const s = this.pc.connectionState;
      if (s === 'failed' || s === 'closed') this.shut('connection');
    });
    if (this.role === 'answerer') this.pc.addEventListener('datachannel', (e) => this.adopt(e.channel));
    this.connectTimer = setTimeout(() => {
      if (this.current === 'connecting') this.shut('timeout');
    }, deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  }

  get state(): LinkState {
    return this.current;
  }

  get failure(): LinkFailure | null {
    return this.failed;
  }

  start(): Promise<void> {
    if (this.started || this.role === 'answerer') return this.negotiating;
    this.started = true;
    return this.step(async () => {
      this.adopt(this.pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
      await this.pc.setLocalDescription();
      await this.describe('offer');
    });
  }

  handleSignal(s: LinkSignal): Promise<void> {
    const signal = linkSignal(s);
    switch (signal?.kind) {
      case 'offer':
        return this.step(() => this.onOffer(signal.sdp, signal.salt));
      case 'answer':
        return this.step(() => this.onAnswer(signal.sdp, signal.salt));
      case 'ice':
        return this.step(() => this.onRemoteCandidates(signal.candidates));
      default:
        // Not a signal of any kind this link knows: callers pass checked signals, so the peer is not following the protocol.
        this.shut('protocol');
        return Promise.resolve();
    }
  }

  send(message: unknown): Promise<void> {
    const run = this.sending.then(() => this.sendNow(message));
    this.sending = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.shut('local');
  }

  /**
   * Runs a negotiation step after the previous ones; a step that throws closes the link. Never rejects, and ends when
   * the link closes: a closed RTCPeerConnection leaves a pending setLocalDescription or setRemoteDescription pending
   * forever, which would otherwise hold every later signal.
   */
  private step(run: () => Promise<void>): Promise<void> {
    const next = this.negotiating.then(async () => {
      if (this.current === 'closed') return;
      const work = run().catch((e: unknown) => this.shut('negotiation', e));
      await Promise.race([work, this.closed]);
    });
    this.negotiating = next;
    return next;
  }

  /** The answerer: derive the key (a malformed salt closes the link), apply the offer, answer. A repeat is ignored. */
  private async onOffer(sdp: string, salt: string): Promise<void> {
    if (this.role !== 'answerer' || this.remoteSet) return;
    if (!(await this.deriveKey(fromBase64(salt), this.salt, this.peerId, this.selfId))) return;
    await this.pc.setRemoteDescription({ type: 'offer', sdp });
    await this.remoteDescribed();
    await this.pc.setLocalDescription();
    await this.describe('answer');
  }

  /** The offerer, once its offer is out: derive the key and apply the answer. A repeat is ignored. */
  private async onAnswer(sdp: string, salt: string): Promise<void> {
    if (this.role !== 'offerer' || !this.described || this.remoteSet) return;
    if (!(await this.deriveKey(this.salt, fromBase64(salt), this.selfId, this.peerId))) return;
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    await this.remoteDescribed();
  }

  /** False when the link closed while the key was being derived: a closed link never takes a key. */
  private async deriveKey(offerSalt: Uint8Array, answerSalt: Uint8Array, offererId: string, answererId: string): Promise<boolean> {
    const group = this.groupKey;
    if (group === null) throw new Error('The link has no group key');
    const key = await deriveLiveKey(group, offerSalt, answerSalt, offererId, answererId);
    if (this.current === 'closed') return false;
    this.key = key;
    this.groupKey = null;
    return true;
  }

  private async remoteDescribed(): Promise<void> {
    this.remoteSet = true;
    const held = this.heldRemote;
    this.heldRemote = [];
    for (const c of held) await this.addCandidate(c);
  }

  private async onRemoteCandidates(candidates: RTCIceCandidateInit[]): Promise<void> {
    if (!this.remoteSet) {
      this.heldRemote.push(...candidates);
      return;
    }
    for (const c of candidates) await this.addCandidate(c);
  }

  private async addCandidate(c: RTCIceCandidateInit): Promise<void> {
    try {
      await this.pc.addIceCandidate(c);
    } catch (e) {
      // A candidate this side cannot use: ICE goes on with the others, and the connect timeout bounds the wait. Said
      // once per link, by error name only: the candidate carries an address.
      if (!this.candidateRefused) console.warn('[live] candidate refused:', errorSummary(e));
      this.candidateRefused = true;
    }
  }

  /** Sends this side's offer or answer with its salt, then lets the gathered candidates follow. */
  private async describe(kind: 'offer' | 'answer'): Promise<void> {
    if (this.current === 'closed') return;
    const sdp = this.pc.localDescription?.sdp;
    if (!sdp) throw new Error('No local description');
    await this.sendSignal({ kind, sdp, salt: toBase64(this.salt) });
    this.described = true;
    this.scheduleCandidates();
  }

  private onLocalCandidate(c: RTCIceCandidate | null): void {
    // null: gathering is done. An empty candidate is the end-of-candidates marker: nothing to send.
    if (c === null || this.current === 'closed') return;
    const init = c.toJSON();
    if (!init.candidate) return;
    this.gathered++;
    if (enc.encode(init.candidate).length > MAX_CANDIDATE_BYTES) return;
    this.pendingLocal.push(init);
    this.scheduleCandidates();
  }

  private scheduleCandidates(): void {
    if (this.iceTimer !== null || !this.described || this.pendingLocal.length === 0) return;
    this.iceTimer = setTimeout(() => {
      this.iceTimer = null;
      void this.flushCandidates();
    }, ICE_BATCH_MS);
  }

  /** Sends the pending candidates in batches; stops as soon as the link closes, between batches too. */
  private async flushCandidates(): Promise<void> {
    const batch = this.pendingLocal;
    this.pendingLocal = [];
    try {
      for (let i = 0; i < batch.length; i += MAX_CANDIDATES) {
        if (this.current === 'closed') return;
        await this.sendSignal({ kind: 'ice', candidates: batch.slice(i, i + MAX_CANDIDATES) });
      }
    } catch (e) {
      this.shut('signal', e);
    }
  }

  /** The offerer's own channel, or the answerer's from `datachannel`. Another label, or a second channel, is closed. */
  private adopt(ch: RTCDataChannel): void {
    if (ch.label !== CHANNEL_LABEL || this.channel !== null || this.current === 'closed') {
      ch.close();
      return;
    }
    this.channel = ch;
    ch.binaryType = 'arraybuffer';
    ch.addEventListener('open', () => this.opened());
    ch.addEventListener('close', () => this.shut('peer'));
    ch.addEventListener('message', (e) => this.onFrame(e.data));
    // An announced channel can already be open.
    if (ch.readyState === 'open') this.opened();
  }

  private opened(): void {
    if (this.current !== 'connecting') return;
    if (this.key === null) {
      this.shut('protocol');
      return;
    }
    clearTimeout(this.connectTimer);
    this.setState('open');
  }

  private onFrame(data: unknown): void {
    if (this.current !== 'open') return;
    if (!(data instanceof ArrayBuffer)) {
      this.shut('frames');
      return;
    }
    let sealed: Uint8Array | null;
    try {
      sealed = this.reassembler.push(new Uint8Array(data));
    } catch (e) {
      this.shut('frames', e);
      return;
    }
    if (sealed === null) return;
    const message = sealed;
    this.receiving = this.receiving.then(() => this.deliver(message));
  }

  /** Opens, decodes and hands over one message, in arrival order. One that does not open or parse closes the link. */
  private async deliver(sealed: Uint8Array): Promise<void> {
    const key = this.key;
    if (this.current !== 'open' || key === null) return;
    let value: unknown;
    try {
      value = JSON.parse(dec.decode(await openBytes(key, this.receiveAad, sealed)));
    } catch (e) {
      this.shut('message', e);
      return;
    }
    if (this.current !== 'open') return;
    try {
      this.onMessage?.(value);
    } catch (e) {
      console.error('[live] a message handler failed', errorSummary(e));
    }
  }

  /** JSON, UTF-8, sealed with this link's key, framed, sent under backpressure; one message at a time. */
  private async sendNow(message: unknown): Promise<void> {
    const channel = this.channel;
    const key = this.key;
    if (this.current !== 'open' || channel === null || key === null) throw new ChannelClosedError('The live link is not open');
    const json = JSON.stringify(message);
    if (json === undefined) throw new TypeError('The message has no JSON form');
    const plain = enc.encode(json);
    // The sealed message is larger still; refuse before sealing what cannot fit (encodeFrames checks the sealed size).
    if (plain.length > MAX_MESSAGE_BYTES) throw new RangeError(`A live message is at most ${MAX_MESSAGE_BYTES} bytes`);
    const frames = encodeFrames(await sealBytes(key, this.sendAad, plain), this.nextMsgId);
    this.nextMsgId = (this.nextMsgId + 1) >>> 0;
    await sendWithBackpressure(channel, frames, this.lifetime.signal);
  }

  private shut(reason: CloseReason, error?: unknown): void {
    if (this.current === 'closed') return;
    if (this.current === 'connecting' && (reason === 'connection' || reason === 'timeout')) {
      this.failed = this.gathered === 0 ? 'no_candidates' : 'unreachable';
    }
    if (reason !== 'local' && reason !== 'peer') {
      if (error === undefined) console.warn('[live] link closed:', reason);
      else console.warn('[live] link closed:', reason, errorSummary(error));
    }
    clearTimeout(this.connectTimer);
    if (this.iceTimer !== null) clearTimeout(this.iceTimer);
    this.iceTimer = null;
    this.pendingLocal = [];
    this.heldRemote = [];
    this.key = null;
    this.groupKey = null;
    this.reassembler.clear();
    this.channel?.close();
    this.pc.close();
    this.lifetime.abort();
    this.setState('closed');
  }

  private setState(s: LinkState): void {
    this.current = s;
    try {
      this.onState?.(s);
    } catch (e) {
      console.error('[live] a state handler failed', errorSummary(e));
    }
  }
}

/** The signal as the link reads it, or null for anything that is not an offer, an answer or an ICE batch in shape. */
function linkSignal(v: unknown): LinkSignal | null {
  const o = asRecord(v);
  const kind = o?.['kind'];
  if (o === null) return null;
  if (kind === 'offer' || kind === 'answer') {
    const { sdp, salt } = o;
    return typeof sdp === 'string' && typeof salt === 'string' ? { kind, sdp, salt } : null;
  }
  if (kind === 'ice') {
    const candidates = o['candidates'];
    return Array.isArray(candidates) ? { kind, candidates: candidates as RTCIceCandidateInit[] } : null;
  }
  return null;
}
