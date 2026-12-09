import {
  BUFFERED_LOW,
  ChannelClosedError,
  FRAME_HEADER_BYTES,
  type FrameChannel,
  MAX_FRAME_BYTES,
  MAX_IN_FLIGHT,
  MAX_MESSAGE_BYTES,
  ReassemblyError,
  Reassembler,
  encodeFrames,
  sendWithBackpressure,
} from './frames';

const PAYLOAD = MAX_FRAME_BYTES - FRAME_HEADER_BYTES;
const MAX_COUNT = Math.ceil(MAX_MESSAGE_BYTES / PAYLOAD);

function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
}

/** A hand-built frame: msgId u32 BE, index u16 BE, count u16 BE, then `payload` bytes. */
function frame(msgId: number, index: number, count: number, payload = 0): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(FRAME_HEADER_BYTES + payload);
  const view = new DataView(out.buffer);
  view.setUint32(0, msgId);
  view.setUint16(4, index);
  view.setUint16(6, count);
  return out;
}

function header(f: Uint8Array): { msgId: number; index: number; count: number } {
  const view = new DataView(f.buffer, f.byteOffset, f.byteLength);
  return { msgId: view.getUint32(0), index: view.getUint16(4), count: view.getUint16(6) };
}

/** A data channel stand-in: send() only adds to bufferedAmount; the test drains it. */
class FakeChannel extends EventTarget {
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readyState: RTCDataChannelState = 'open';
  readonly sent: Uint8Array[] = [];
  /** Listeners currently added, by event type (drained() must remove what it adds). */
  readonly listening = new Map<string, number>();

  override addEventListener(type: string, cb: EventListenerOrEventListenerObject | null, o?: AddEventListenerOptions | boolean): void {
    this.listening.set(type, (this.listening.get(type) ?? 0) + 1);
    super.addEventListener(type, cb, o);
  }

  override removeEventListener(type: string, cb: EventListenerOrEventListenerObject | null, o?: EventListenerOptions | boolean): void {
    this.listening.set(type, (this.listening.get(type) ?? 0) - 1);
    super.removeEventListener(type, cb, o);
  }

  listeners(): number {
    return [...this.listening.values()].reduce((a, b) => a + b, 0);
  }

  send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 'open') throw new DOMException('closed', 'InvalidStateError');
    const bytes = data as Uint8Array;
    this.sent.push(bytes);
    this.bufferedAmount += bytes.byteLength;
  }

  drain(): void {
    this.bufferedAmount = 0;
    this.dispatchEvent(new Event('bufferedamountlow'));
  }

  close(): void {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

const asChannel = (c: FakeChannel): FrameChannel => c as unknown as FrameChannel;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('frames', () => {
  it('uses the exact values of the spec', () => {
    expect(MAX_FRAME_BYTES).toBe(16 * 1024);
    expect(FRAME_HEADER_BYTES).toBe(8);
    expect(MAX_MESSAGE_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_IN_FLIGHT).toBe(4);
    expect(BUFFERED_LOW).toBe(256 * 1024);
  });

  it('a 40 000-byte message becomes 3 frames of at most 16 KiB and reassembles byte for byte', () => {
    const message = randomBytes(40_000);
    const frames = encodeFrames(message, 0xfedc_ba98);
    expect(frames.length).toBe(3);
    expect(frames.map((f) => f.length)).toEqual([MAX_FRAME_BYTES, MAX_FRAME_BYTES, FRAME_HEADER_BYTES + 40_000 - 2 * PAYLOAD]);
    expect(frames.map(header)).toEqual([0, 1, 2].map((index) => ({ msgId: 0xfedc_ba98, index, count: 3 })));

    const r = new Reassembler();
    expect(r.push(frames[0])).toBeNull();
    expect(r.push(frames[1])).toBeNull();
    const out = r.push(frames[2]);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(40_000);
    expect(out!.every((b, i) => b === message[i])).toBe(true);
  });

  it('16 376 bytes is one frame; an empty message is one header-only frame', () => {
    const one = encodeFrames(randomBytes(PAYLOAD), 1);
    expect(PAYLOAD).toBe(16_376);
    expect(one.length).toBe(1);
    expect(one[0].length).toBe(MAX_FRAME_BYTES);
    expect(header(one[0])).toEqual({ msgId: 1, index: 0, count: 1 });
    expect(encodeFrames(randomBytes(PAYLOAD + 1), 1).length).toBe(2);

    const empty = encodeFrames(new Uint8Array(0), 2);
    expect(empty.length).toBe(1);
    expect(empty[0].length).toBe(FRAME_HEADER_BYTES);
    expect(header(empty[0])).toEqual({ msgId: 2, index: 0, count: 1 });
    const out = new Reassembler().push(empty[0]);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(0);
  });

  it('encodeFrames refuses a message over 4 MiB', () => {
    expect(() => encodeFrames(new Uint8Array(MAX_MESSAGE_BYTES + 1), 1)).toThrow(RangeError);
    // Exactly 4 MiB is allowed, and fits the frame count a receiver accepts.
    const frames = encodeFrames(new Uint8Array(MAX_MESSAGE_BYTES), 1);
    expect(frames.length).toBe(MAX_COUNT);
    expect(frames.every((f) => f.length <= MAX_FRAME_BYTES)).toBe(true);
    const r = new Reassembler();
    let out: Uint8Array | null = null;
    for (const f of frames) out = r.push(f);
    expect(out?.length).toBe(MAX_MESSAGE_BYTES);
    // The message id is a u32.
    expect(() => encodeFrames(new Uint8Array(1), -1)).toThrow(RangeError);
    expect(() => encodeFrames(new Uint8Array(1), 2 ** 32)).toThrow(RangeError);
    expect(() => encodeFrames(new Uint8Array(1), 1.5)).toThrow(RangeError);
  });

  it('Reassembler throws ReassemblyError past 4 MiB, on a fifth message in flight, an out-of-order index, a changed count, a frame over 16 KiB, a frame shorter than its header', () => {
    // Past 4 MiB: the largest count, every frame full: the last one takes the message over the cap.
    const big = new Reassembler();
    for (let i = 0; i < MAX_COUNT - 1; i++) expect(big.push(frame(9, i, MAX_COUNT, PAYLOAD))).toBeNull();
    expect((MAX_COUNT - 1) * PAYLOAD).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(() => big.push(frame(9, MAX_COUNT - 1, MAX_COUNT, PAYLOAD))).toThrow(ReassemblyError);

    // A fifth message in flight.
    const many = new Reassembler();
    for (let id = 1; id <= MAX_IN_FLIGHT; id++) expect(many.push(frame(id, 0, 2, 10))).toBeNull();
    expect(() => many.push(frame(5, 0, 2, 10))).toThrow(ReassemblyError);
    // Even a single-frame message: four are open already.
    expect(() => many.push(frame(6, 0, 1, 10))).toThrow(ReassemblyError);

    // An out-of-order index: skipped, repeated, or a first frame that is not index 0.
    const skip = new Reassembler();
    skip.push(frame(1, 0, 3, PAYLOAD));
    expect(() => skip.push(frame(1, 2, 3, PAYLOAD))).toThrow(ReassemblyError);
    const repeat = new Reassembler();
    repeat.push(frame(1, 0, 3, PAYLOAD));
    expect(() => repeat.push(frame(1, 0, 3, PAYLOAD))).toThrow(ReassemblyError);
    expect(() => new Reassembler().push(frame(1, 1, 3, PAYLOAD))).toThrow(ReassemblyError);

    // A count that differs from the first frame's.
    const changed = new Reassembler();
    changed.push(frame(1, 0, 3, PAYLOAD));
    expect(() => changed.push(frame(1, 1, 4, PAYLOAD))).toThrow(ReassemblyError);

    // A frame over 16 KiB, and one shorter than its header.
    expect(() => new Reassembler().push(frame(1, 0, 1, PAYLOAD + 1))).toThrow(ReassemblyError);
    expect(() => new Reassembler().push(new Uint8Array(FRAME_HEADER_BYTES - 1))).toThrow(ReassemblyError);
  });

  it('Reassembler throws ReassemblyError on a count of 0 or above what 4 MiB needs', () => {
    expect(MAX_COUNT).toBe(257);
    expect(() => new Reassembler().push(frame(1, 0, 0))).toThrow(ReassemblyError);
    expect(() => new Reassembler().push(frame(1, 0, MAX_COUNT + 1, 1))).toThrow(ReassemblyError);
    expect(new Reassembler().push(frame(1, 0, MAX_COUNT, 1))).toBeNull();
  });

  it('Reassembler takes frames from a view into a larger buffer, and keeps messages apart by id', () => {
    const a = randomBytes(20_000);
    const b = randomBytes(100);
    const r = new Reassembler();
    const [a0, a1] = encodeFrames(a, 1);
    const [b0] = encodeFrames(b, 2);
    // Offset views (as a channel's ArrayBuffer would not give, but a caller might).
    const padded = new Uint8Array(a0.length + 5);
    padded.set(a0, 5);
    expect(r.push(padded.subarray(5))).toBeNull();
    expect(r.push(b0)).toEqual(b);
    expect(r.push(a1)).toEqual(a);
    // A finished message frees its slot: four more fit.
    for (let id = 10; id < 10 + MAX_IN_FLIGHT; id++) expect(r.push(frame(id, 0, 2, 1))).toBeNull();
  });

  it('Reassembler frees a finished message: three 3 MiB messages in a row stay under the 4 MiB cap', () => {
    const r = new Reassembler();
    for (let id = 0; id < 3; id++) {
      const message = new Uint8Array(3 * 1024 * 1024).fill(id + 1);
      let out: Uint8Array | null = null;
      for (const f of encodeFrames(message, id)) out = r.push(f);
      expect(out?.length).toBe(message.length);
      expect(out?.[0]).toBe(id + 1);
    }
  });

  it('sendWithBackpressure waits for bufferedamountlow once bufferedAmount passes 256 KiB, then sends the rest', async () => {
    const ch = new FakeChannel();
    const frames = encodeFrames(randomBytes(20 * PAYLOAD), 3);
    expect(frames.length).toBe(20);
    let done = false;
    const sending = sendWithBackpressure(asChannel(ch), frames).then(() => {
      done = true;
    });
    await settle();
    expect(ch.bufferedAmountLowThreshold).toBe(BUFFERED_LOW);
    // 16 frames are exactly 256 KiB (not past it), so the 17th goes out; then it waits.
    expect(ch.sent.length).toBe(17);
    expect(ch.bufferedAmount).toBeGreaterThan(BUFFERED_LOW);
    expect(done).toBe(false);
    await settle();
    expect(ch.sent.length).toBe(17);

    ch.drain();
    await sending;
    expect(done).toBe(true);
    expect(ch.sent.length).toBe(20);
    expect(ch.sent).toEqual(frames);
  });

  it('sendWithBackpressure rejects when the channel closes while it waits', async () => {
    const ch = new FakeChannel();
    const frames = encodeFrames(randomBytes(20 * PAYLOAD), 4);
    const sending = sendWithBackpressure(asChannel(ch), frames);
    const outcome = sending.then(
      () => 'resolved',
      (e: unknown) => e,
    );
    await settle();
    expect(ch.sent.length).toBe(17);
    ch.close();
    const e = await outcome;
    expect(e).toBeInstanceOf(ChannelClosedError);
    expect(ch.sent.length).toBe(17);

    // A channel that is not open sends nothing.
    const closed = new FakeChannel();
    closed.readyState = 'closing';
    await expect(sendWithBackpressure(asChannel(closed), frames)).rejects.toBeInstanceOf(ChannelClosedError);
    expect(closed.sent.length).toBe(0);
  });

  it('sendWithBackpressure stops waiting when its signal aborts (the link closed), even if the channel never says close', async () => {
    const ch = new FakeChannel();
    const frames = encodeFrames(randomBytes(20 * PAYLOAD), 5);
    const link = new AbortController();
    const outcome = sendWithBackpressure(asChannel(ch), frames, link.signal).then(
      () => 'resolved',
      (e: unknown) => e,
    );
    await settle();
    expect(ch.sent.length).toBe(17);
    link.abort();
    expect(await outcome).toBeInstanceOf(ChannelClosedError);
    expect(ch.sent.length).toBe(17);
    expect(ch.listeners()).toBe(0);

    // Already aborted: nothing is sent.
    const fresh = new FakeChannel();
    await expect(sendWithBackpressure(asChannel(fresh), frames, link.signal)).rejects.toBeInstanceOf(ChannelClosedError);
    expect(fresh.sent.length).toBe(0);
  });

  it('drained() removes its listeners whether the channel drains or closes', async () => {
    const frames = encodeFrames(randomBytes(20 * PAYLOAD), 6);
    const drains = new FakeChannel();
    const sending = sendWithBackpressure(asChannel(drains), frames, new AbortController().signal);
    await settle();
    expect(drains.listeners()).toBe(2);
    drains.drain();
    await sending;
    expect(drains.listeners()).toBe(0);

    const closes = new FakeChannel();
    const failing = sendWithBackpressure(asChannel(closes), frames).catch((e: unknown) => e);
    await settle();
    expect(closes.listeners()).toBe(2);
    closes.close();
    expect(await failing).toBeInstanceOf(ChannelClosedError);
    expect(closes.listeners()).toBe(0);
  });

  it('Reassembler counts the 4 MiB cap across messages: two 2.5 MiB messages open at once throw', () => {
    const half = Math.ceil((2.5 * 1024 * 1024) / PAYLOAD);
    const count = half + 1;
    const r = new Reassembler();
    for (let i = 0; i < half; i++) r.push(frame(1, i, count, PAYLOAD));
    const pushSecond = () => {
      for (let i = 0; i < half; i++) r.push(frame(2, i, count, PAYLOAD));
    };
    // Each message alone stays under 4 MiB; together they pass it.
    expect(count * PAYLOAD).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(pushSecond).toThrow(ReassemblyError);
  });

  it('Reassembler.clear() drops partial messages and their bytes', () => {
    const r = new Reassembler();
    for (let id = 1; id <= MAX_IN_FLIGHT; id++) r.push(frame(id, 0, 2, PAYLOAD));
    r.clear();
    // Message 1's next frame no longer has a message to join.
    expect(() => r.push(frame(1, 1, 2, PAYLOAD))).toThrow(ReassemblyError);
    const after = new Reassembler();
    after.push(frame(1, 0, MAX_COUNT, PAYLOAD));
    after.clear();
    // Neither the slots nor the bytes are counted any more: four new messages, one of them near 4 MiB.
    for (let i = 0; i < MAX_COUNT - 1; i++) expect(after.push(frame(9, i, MAX_COUNT, PAYLOAD))).toBeNull();
    for (let id = 10; id < 10 + MAX_IN_FLIGHT - 1; id++) expect(after.push(frame(id, 0, 2, 1))).toBeNull();
  });
});
