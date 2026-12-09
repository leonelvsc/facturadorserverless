import { fromBase64, toBase64 } from '../../crypto/pem';
import { generateGroupKey, openBytes, sealBytes } from '../sync-crypto';
import { deriveLiveKey, liveAad } from '../sync-keys';
import { ChannelClosedError, Reassembler, encodeFrames } from './frames';
import type { LinkSignal, LinkState } from './link';
import { CHANNEL_LABEL, ICE_BATCH_MS, PeerLink } from './peer-link';
import { parseSignalBody } from './signal-guard';

/**
 * PeerLink against a fake RTCPeerConnection and data channel (the real ones run in tools/e2e/live-link.mjs). The
 * test plays the peer: it derives the peer's side of the live key from the recorded offer, seals frames to the link,
 * and opens what the link sends.
 */

const SELF = '6f1c1b8e-0000-4000-8000-00000000000a';
const PEER = '6f1c1b8e-0000-4000-8000-00000000000b';
const SESSION = '0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9';
const scope = { env: 'homo', cuit: '20111111112' } as const;
const CANDIDATE = 'candidate:842163049 1 udp 1677729535 192.0.2.7 54321 typ host generation 0';
const candidate = (n: number): RTCIceCandidateInit => ({ candidate: `${CANDIDATE} ${n}`, sdpMid: '0', sdpMLineIndex: 0 });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const salt = () => crypto.getRandomValues(new Uint8Array(16));

/** A data channel: send() queues (and, unless draining is off, drains at once); close() does not fire `close`. */
class FakeChannel extends EventTarget {
  binaryType: BinaryType = 'blob';
  readyState: RTCDataChannelState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  drains = true;
  readonly sent: Uint8Array[] = [];

  constructor(readonly label: string) {
    super();
  }

  send(data: Uint8Array): void {
    if (this.readyState !== 'open') throw new DOMException('not open', 'InvalidStateError');
    this.sent.push(data);
    if (!this.drains) this.bufferedAmount += data.byteLength;
  }

  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  /** A real channel fires `close` later, if at all: the link must not wait for it. */
  close(): void {
    this.readyState = 'closing';
  }

  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

class FakePc extends EventTarget {
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  connectionState: RTCPeerConnectionState = 'new';
  refuseCandidates = false;
  closed = false;
  readonly channels: FakeChannel[] = [];
  readonly added: RTCIceCandidateInit[] = [];

  createDataChannel(label: string): FakeChannel {
    const ch = new FakeChannel(label);
    this.channels.push(ch);
    return ch;
  }

  async setLocalDescription(): Promise<void> {
    this.localDescription = { type: this.remoteDescription ? 'answer' : 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 00\r\n' };
  }

  async setRemoteDescription(d: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = d;
  }

  async addIceCandidate(c: RTCIceCandidateInit): Promise<void> {
    // An Error named like Chrome's DOMException: jsdom's DOMException is not an Error of this realm.
    if (this.refuseCandidates) throw Object.assign(new Error('Error processing ICE candidate'), { name: 'OperationError' });
    this.added.push(c);
  }

  close(): void {
    this.closed = true;
  }

  /** A local candidate, as onicecandidate gets it. */
  gather(init: RTCIceCandidateInit): void {
    this.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { toJSON: () => init } }));
  }

  fail(): void {
    this.connectionState = 'failed';
    this.dispatchEvent(new Event('connectionstatechange'));
  }
}

interface Rig {
  link: PeerLink;
  pc: FakePc;
  signals: LinkSignal[];
  states: LinkState[];
  got: unknown[];
  group: CryptoKey;
}

const links: PeerLink[] = [];

async function rig(role: 'offerer' | 'answerer', sendSignal?: (s: LinkSignal, r: Rig) => void, connectTimeoutMs = 60_000): Promise<Rig> {
  const group = await generateGroupKey();
  const pc = new FakePc();
  const r = { pc, signals: [], states: [], got: [], group } as unknown as Rig;
  r.link = new PeerLink(
    {
      role,
      selfId: SELF,
      peerId: PEER,
      session: SESSION,
      scope,
      groupKey: group,
      sendSignal: async (s) => {
        r.signals.push(s);
        sendSignal?.(s, r);
      },
    },
    { createPeerConnection: () => pc as unknown as RTCPeerConnection, connectTimeoutMs },
  );
  r.link.onState = (s) => r.states.push(s);
  r.link.onMessage = (m) => r.got.push(m);
  links.push(r.link);
  return r;
}

/** An offerer that has sent its offer, applied the peer's answer and opened its channel; plus the peer's key. */
async function openOfferer(): Promise<Rig & { channel: FakeChannel; peerKey: CryptoKey }> {
  const r = await rig('offerer');
  await r.link.start();
  const offer = r.signals.find((s) => s.kind === 'offer');
  if (offer?.kind !== 'offer') throw new Error('no offer');
  const answerSalt = salt();
  await r.link.handleSignal({ kind: 'answer', sdp: 'v=0\r\n', salt: toBase64(answerSalt) });
  const channel = r.pc.channels[0];
  channel.open();
  const peerKey = await deriveLiveKey(r.group, fromBase64(offer.salt), answerSalt, SELF, PEER);
  return { ...r, channel, peerKey };
}

/** Frames of `value` as the peer sends them: sealed with the peer's key, from PEER to SELF. */
async function peerFrames(peerKey: CryptoKey, value: unknown, msgId = 0): Promise<Uint8Array<ArrayBuffer>[]> {
  return encodeFrames(await sealBytes(peerKey, liveAad(scope, PEER, SELF), new TextEncoder().encode(JSON.stringify(value))), msgId);
}

describe('PeerLink (fake connection)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    for (const l of links.splice(0)) l.close();
    vi.restoreAllMocks();
  });

  it('opens and carries sealed messages both ways', async () => {
    const r = await openOfferer();
    expect(r.channel.label).toBe(CHANNEL_LABEL);
    expect(r.channel.binaryType).toBe('arraybuffer');
    expect(r.link.state).toBe('open');
    for (const f of await peerFrames(r.peerKey, { type: 'have', have: { [PEER]: 3 } })) r.channel.receive(f.buffer);
    await vi.waitFor(() => expect(r.got).toEqual([{ type: 'have', have: { [PEER]: 3 } }]));

    await r.link.send({ type: 'ping', n: 1 });
    const sealed = new Reassembler().push(r.channel.sent[0]);
    const opened = await openBytes(r.peerKey, liveAad(scope, SELF, PEER), sealed!);
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual({ type: 'ping', n: 1 });
    expect(r.states).toEqual(['open']);
  });

  it('a raw malformed frame closes the link (ReassemblyError)', async () => {
    const r = await openOfferer();
    r.channel.receive(new Uint8Array(3).buffer);
    expect(r.link.state).toBe('closed');
    expect(r.pc.closed).toBe(true);
    expect(warn).toHaveBeenCalledWith('[live] link closed:', 'frames', { name: 'ReassemblyError' });
  });

  it('a non-binary frame closes the link', async () => {
    const r = await openOfferer();
    r.channel.receive('{"type":"ping"}');
    expect(r.link.state).toBe('closed');
    expect(r.got).toEqual([]);
  });

  it('a message that does not open with the link key closes it', async () => {
    const r = await openOfferer();
    const other = await deriveLiveKey(await generateGroupKey(), salt(), salt(), SELF, PEER);
    for (const f of await peerFrames(other, { type: 'ping' })) r.channel.receive(f.buffer);
    await vi.waitFor(() => expect(r.link.state).toBe('closed'));
    expect(r.got).toEqual([]);
  });

  it('connectionState failed closes the link', async () => {
    const r = await openOfferer();
    r.pc.fail();
    expect(r.link.state).toBe('closed');
    expect(r.states).toEqual(['open', 'closed']);
  });

  it('failure: a connection that fails before opening, with no local candidate gathered, is no_candidates', async () => {
    const r = await rig('offerer');
    await r.link.start();
    expect(r.link.failure).toBeNull();
    r.pc.fail();
    expect(r.link.state).toBe('closed');
    expect(r.link.failure).toBe('no_candidates');
  });

  it('failure: one that gathered a candidate (even one too long to send) but never opened is unreachable', async () => {
    const r = await rig('answerer');
    r.pc.gather({ candidate: `candidate:1 1 udp 1 192.0.2.1 9 typ host ${'x'.repeat(2_000)}`, sdpMid: '0', sdpMLineIndex: 0 });
    r.pc.fail();
    expect(r.link.failure).toBe('unreachable');
  });

  it('failure: the connect timeout before opening is unreachable with candidates, no_candidates without', async () => {
    vi.useFakeTimers();
    try {
      const none = await rig('offerer', undefined, 1_000);
      const some = await rig('offerer', undefined, 1_000);
      await none.link.start();
      await some.link.start();
      some.pc.gather(candidate(1));
      vi.advanceTimersByTime(1_000);
      expect([none.link.state, some.link.state]).toEqual(['closed', 'closed']);
      expect([none.link.failure, some.link.failure]).toEqual(['no_candidates', 'unreachable']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('failure stays null after a link opened, and on a local close', async () => {
    const opened = await openOfferer();
    opened.pc.fail();
    expect(opened.link.failure).toBeNull();
    const local = await rig('offerer');
    await local.link.start();
    local.link.close();
    expect(local.link.failure).toBeNull();
  });

  it('close() while a send waits on backpressure rejects the send, though the channel never fires close', async () => {
    const r = await openOfferer();
    r.channel.drains = false;
    const outcome = r.link.send({ pad: 'x'.repeat(400 * 1024) }).then(
      () => 'resolved',
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(r.channel.sent.length).toBe(17));
    r.link.close();
    expect(await Promise.race([outcome, sleep(500).then(() => 'still waiting')])).toBeInstanceOf(ChannelClosedError);
    expect(r.channel.sent.length).toBe(17);
  });

  it('close() releases the frames of a message half received', async () => {
    const clear = vi.spyOn(Reassembler.prototype, 'clear');
    const r = await openOfferer();
    const frames = await peerFrames(r.peerKey, { pad: 'x'.repeat(40_000) });
    expect(frames.length).toBeGreaterThan(1);
    r.channel.receive(frames[0].buffer);
    r.link.close();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('holds candidates that arrive before the answer on the offerer too', async () => {
    const r = await rig('offerer');
    await r.link.start();
    await r.link.handleSignal({ kind: 'ice', candidates: [candidate(1), candidate(2)] });
    expect(r.pc.added).toEqual([]);
    await r.link.handleSignal({ kind: 'answer', sdp: 'v=0\r\n', salt: toBase64(salt()) });
    expect(r.pc.added).toEqual([candidate(1), candidate(2)]);
    await r.link.handleSignal({ kind: 'ice', candidates: [candidate(3)] });
    expect(r.pc.added).toEqual([candidate(1), candidate(2), candidate(3)]);
  });

  it('logs a refused remote candidate once per link, never the candidate, and stays up', async () => {
    const r = await openOfferer();
    r.pc.refuseCandidates = true;
    await r.link.handleSignal({ kind: 'ice', candidates: [candidate(1), candidate(2)] });
    await r.link.handleSignal({ kind: 'ice', candidates: [candidate(3)] });
    const refused = warn.mock.calls.filter((c: unknown[]) => c[0] === '[live] candidate refused:');
    expect(refused).toEqual([['[live] candidate refused:', { name: 'OperationError' }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('192.0.2.7');
    expect(r.link.state).toBe('open');
  });

  it('a link closed while it derives its key never takes the key, nor applies the offer', async () => {
    const r = await rig('answerer');
    const deriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'deriveKey').mockImplementation((...args: Parameters<SubtleCrypto['deriveKey']>) => {
      r.link.close();
      return deriveKey(...args);
    });
    await r.link.handleSignal({ kind: 'offer', sdp: 'v=0\r\n', salt: toBase64(salt()) });
    await sleep(50);
    expect(r.link.state).toBe('closed');
    expect((r.link as unknown as { key: CryptoKey | null }).key).toBeNull();
    expect(r.pc.remoteDescription).toBeNull();
    expect(r.signals).toEqual([]);
  });

  it('handleSignal resolves, never throws, and closes the link on a non-object or an unknown shape', async () => {
    const bad: unknown[] = [
      null,
      undefined,
      42,
      'offer',
      [],
      { kind: 'nope' },
      { kind: 'offer' },
      { kind: 'offer', sdp: 1, salt: 'AAAA' },
      { kind: 'answer', sdp: 'v=0', salt: null },
      { kind: 'ice', candidates: 'x' },
    ];
    for (const v of bad) {
      const r = await rig('answerer');
      let handled: Promise<void> | undefined;
      expect(() => (handled = r.link.handleSignal(v as LinkSignal))).not.toThrow();
      await expect(handled).resolves.toBeUndefined();
      expect(r.link.state, JSON.stringify(v) ?? String(v)).toBe('closed');
    }
  });

  it('sends candidates in batches that parseSignalBody accepts, and drops one over 1 KiB', async () => {
    const r = await rig('offerer');
    await r.link.start();
    for (let n = 0; n < 45; n++) r.pc.gather(candidate(n));
    r.pc.gather({ candidate: `${CANDIDATE} ${'x'.repeat(1100)}`, sdpMid: '0', sdpMLineIndex: 0 });
    await sleep(ICE_BATCH_MS + 100);
    const batches = r.signals.filter((s) => s.kind === 'ice');
    expect(batches.map((s) => (s.kind === 'ice' ? s.candidates.length : 0))).toEqual([20, 20, 5]);
    for (const s of batches) expect(parseSignalBody({ ...s, session: SESSION, at: Date.now() }, 'ice')).not.toBeNull();
  });

  it('the candidate flush stops between batches once the link closes', async () => {
    const r = await rig('offerer', (s, self) => {
      if (s.kind === 'ice') self.link.close();
    });
    await r.link.start();
    for (let n = 0; n < 45; n++) r.pc.gather(candidate(n));
    await sleep(ICE_BATCH_MS + 100);
    expect(r.signals.filter((s) => s.kind === 'ice').length).toBe(1);
    expect(r.link.state).toBe('closed');
  });
});
