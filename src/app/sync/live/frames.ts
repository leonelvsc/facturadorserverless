import { bufferSource } from '../../crypto/pem';

/**
 * Framing on the live data channel (spec "Live link between members", "Bounded reassembly"). A sealed message is cut
 * into frames of at most 16 KiB, RFC 8831's size that works without message interleaving (§6.6). Each frame starts with
 * an 8-byte header: msgId u32, index u16, count u16, all big-endian. The receiver puts a message back together only
 * from frames in order, and holds at most 4 messages and 4 MiB at once (RFC 8831 §7). Anything else throws
 * ReassemblyError, and the link closes. The sender waits on bufferedAmountLowThreshold, so it never queues more than
 * about 256 KiB on the channel.
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports.
 */

export const MAX_FRAME_BYTES = 16 * 1024;
export const FRAME_HEADER_BYTES = 8;
/** The largest message, sealed, that goes on the channel or is reassembled from it. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Messages a receiver holds unfinished at once. */
export const MAX_IN_FLIGHT = 4;
/** The sender stops queueing above this many buffered bytes until the channel says `bufferedamountlow`. */
export const BUFFERED_LOW = 256 * 1024;

const FRAME_PAYLOAD_BYTES = MAX_FRAME_BYTES - FRAME_HEADER_BYTES;
/** Frames of a MAX_MESSAGE_BYTES message (257): no valid message has more. */
const MAX_FRAME_COUNT = Math.ceil(MAX_MESSAGE_BYTES / FRAME_PAYLOAD_BYTES);
const MAX_MSG_ID = 0xffff_ffff;

/** Frames that do not make a message: malformed, out of order, too many at once, or too large. The link closes. */
export class ReassemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReassemblyError';
  }
}

/** The data channel is not open, or closed while frames were waiting to go out. */
export class ChannelClosedError extends Error {
  constructor(message = 'The data channel is not open') {
    super(message);
    this.name = 'ChannelClosedError';
  }
}

/** A message's frames, in order. A RangeError above MAX_MESSAGE_BYTES or for a msgId that is not a u32. */
export function encodeFrames(message: Uint8Array, msgId: number): Uint8Array<ArrayBuffer>[] {
  if (message.length > MAX_MESSAGE_BYTES) throw new RangeError(`A live message is at most ${MAX_MESSAGE_BYTES} bytes`);
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > MAX_MSG_ID) throw new RangeError('A frame msgId is a u32');
  const count = Math.max(1, Math.ceil(message.length / FRAME_PAYLOAD_BYTES));
  const frames: Uint8Array<ArrayBuffer>[] = [];
  for (let index = 0; index < count; index++) {
    const part = message.subarray(index * FRAME_PAYLOAD_BYTES, (index + 1) * FRAME_PAYLOAD_BYTES);
    const frame = new Uint8Array(FRAME_HEADER_BYTES + part.length);
    const header = new DataView(frame.buffer);
    header.setUint32(0, msgId);
    header.setUint16(4, index);
    header.setUint16(6, count);
    frame.set(part, FRAME_HEADER_BYTES);
    frames.push(frame);
  }
  return frames;
}

interface OpenMessage {
  count: number;
  next: number;
  parts: Uint8Array[];
}

/**
 * Puts messages back together from frames, one connection's worth. It throws ReassemblyError on a frame shorter than
 * its header or over 16 KiB, a count of 0 or more than a 4 MiB message needs, an index that is not the next one of its
 * message, a count that differs from the message's first frame, a fifth message open, or more than 4 MiB held across
 * the open messages. After a throw the connection is to be closed: the state is not repaired.
 */
export class Reassembler {
  private readonly open = new Map<number, OpenMessage>();
  private held = 0;

  /** Drops every unfinished message and its bytes (the link closed). */
  clear(): void {
    this.open.clear();
    this.held = 0;
  }

  /** The whole message when `frame` was its last, else null. */
  push(frame: Uint8Array): Uint8Array | null {
    if (frame.length < FRAME_HEADER_BYTES) throw new ReassemblyError('A frame is shorter than its header');
    if (frame.length > MAX_FRAME_BYTES) throw new ReassemblyError('A frame is over 16 KiB');
    const header = new DataView(frame.buffer, frame.byteOffset, FRAME_HEADER_BYTES);
    const msgId = header.getUint32(0);
    const index = header.getUint16(4);
    const count = header.getUint16(6);
    if (count === 0 || count > MAX_FRAME_COUNT) throw new ReassemblyError('A frame count is out of range');

    let msg = this.open.get(msgId);
    if (msg === undefined) {
      if (index !== 0) throw new ReassemblyError('A message does not start at frame 0');
      if (this.open.size >= MAX_IN_FLIGHT) throw new ReassemblyError(`More than ${MAX_IN_FLIGHT} messages in flight`);
      msg = { count, next: 0, parts: [] };
      this.open.set(msgId, msg);
    } else if (index !== msg.next) {
      throw new ReassemblyError('A frame is out of order');
    } else if (count !== msg.count) {
      throw new ReassemblyError('A frame count changed within a message');
    }

    const payload = frame.subarray(FRAME_HEADER_BYTES);
    this.held += payload.length;
    if (this.held > MAX_MESSAGE_BYTES) throw new ReassemblyError(`More than ${MAX_MESSAGE_BYTES} bytes held`);
    // A copy: the caller's buffer may be reused.
    msg.parts.push(payload.slice());
    msg.next++;
    if (msg.next < msg.count) return null;

    this.open.delete(msgId);
    const size = msg.parts.reduce((n, p) => n + p.length, 0);
    this.held -= size;
    const out = new Uint8Array(size);
    let at = 0;
    for (const p of msg.parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

/** What sendWithBackpressure needs of an RTCDataChannel. */
export type FrameChannel = Pick<
  RTCDataChannel,
  'send' | 'bufferedAmount' | 'bufferedAmountLowThreshold' | 'readyState' | 'addEventListener' | 'removeEventListener'
>;

/**
 * Resolves on the channel's next `bufferedamountlow`; rejects with ChannelClosedError if the channel closes or `signal`
 * aborts first. Removes its listeners either way.
 */
function drained(channel: FrameChannel, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onClose);
    };
    const onLow = () => {
      done();
      resolve();
    };
    const onClose = () => {
      done();
      reject(new ChannelClosedError('The link closed while frames were waiting'));
    };
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
    signal?.addEventListener('abort', onClose);
  });
}

/**
 * Sends the frames in order, waiting for `bufferedamountlow` whenever more than BUFFERED_LOW bytes are buffered. Rejects
 * with ChannelClosedError when the channel is not open, or closes while it waits, or `signal` aborts: the link's own
 * close ends the wait even if the channel never fires `close`. Callers serialize their calls, so the frames of two
 * messages never interleave.
 */
export async function sendWithBackpressure(channel: FrameChannel, frames: readonly Uint8Array[], signal?: AbortSignal): Promise<void> {
  channel.bufferedAmountLowThreshold = BUFFERED_LOW;
  const closed = () => signal?.aborted === true || channel.readyState !== 'open';
  for (const frame of frames) {
    if (closed()) throw new ChannelClosedError();
    if (channel.bufferedAmount > BUFFERED_LOW) await drained(channel, signal);
    if (closed()) throw new ChannelClosedError();
    channel.send(bufferSource(frame));
  }
}
