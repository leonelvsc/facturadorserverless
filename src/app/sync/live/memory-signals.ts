import { tr } from '../../core/i18n/tr';
import { isUuid } from '../../data/convert';
import { indexCursor } from '../mailbox-cursor';
import { type RoomSide, type RoomSignalKind, isRoomSignalKind, isSignalKind } from '../sync-types';
import { CONFLICT, ROOM_NOT_FOUND, SyncTransportError, TOO_LARGE, httpErrorMessage } from '../transport-error';
import type {
  IncomingSignal,
  OutgoingSignal,
  RoomHost,
  RoomOpened,
  RoomPage,
  RoomSignal,
  RoomTransport,
  SignalPage,
  SignalTransport,
} from './signal-transport';

/**
 * In-process stand-ins for the sync function's signals route and pairing rooms, with its semantics
 * (functions/src/signals.ts): the stub every later test of the live mesh and pairing runs on. Cursors are indexes
 * (the index after the last signal read), opaque to callers like the function's.
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports (signal-transport.ts only for
 * its types, so the signed fetch and the certificate code stay out).
 */

/** A signal is read for 2 minutes after it was stored. */
const SIGNAL_TTL_MS = 120_000;
/** A pairing room is open for 10 minutes after a member opened it. */
const ROOM_TTL_MS = 600_000;
const MAX_ROOM_SIGNALS = 20;
/** The function's cap on a signal request's body. */
const MAX_SIGNAL_BYTES = 16 * 1024;
/** Signals read per request, kept or not. */
const PAGE = 100;

const enc = new TextEncoder();
const bodyBytes = (v: unknown): number => enc.encode(JSON.stringify(v)).length;
const iso = (ms: number): string => new Date(ms).toISOString();
const badRequest = () => new SyncTransportError('http', httpErrorMessage(400));
const roomNotFound = () => new SyncTransportError('not_found', tr(ROOM_NOT_FOUND));

interface StoredSignal extends IncomingSignal {
  expireAt: number;
}

/**
 * The signals route of one box. `stored` is everything posted, expired or not, like Firestore before TTL deletes it
 * (tests inspect what reached the server).
 */
export class MemorySignalHub {
  private readonly signals: StoredSignal[] = [];

  constructor(private readonly now: () => number = () => Date.now()) {}

  get stored(): readonly IncomingSignal[] {
    return this.signals.map(({ expireAt: _expireAt, ...s }) => s);
  }

  /** One register's view of the route; every transport of a hub shares its signals. */
  transport(): SignalTransport {
    return {
      send: async (s) => this.put(s),
      poll: async (forId, after) => this.list(forId, after),
    };
  }

  /** Like the function: 413 over 16 KiB, then 400 for a `from` or `to` that is not a uuid, or an unknown kind. */
  private put(s: OutgoingSignal): void {
    const body = { from: s.from, to: s.to, kind: s.kind, iv: s.iv, ct: s.ct };
    if (bodyBytes(body) > MAX_SIGNAL_BYTES) throw new SyncTransportError('too_large', tr(TOO_LARGE));
    if (!isUuid(s.from) || (s.to !== null && !isUuid(s.to)) || !isSignalKind(s.kind)) throw badRequest();
    const at = this.now();
    this.signals.push({ ...body, id: `signal-${this.signals.length + 1}`, at: iso(at), expireAt: at + SIGNAL_TTL_MS });
  }

  /**
   * Up to PAGE unexpired signals after the cursor, kept only when addressed to `forId` or to everyone; the cursor is
   * past the last one read, kept or not, and stays as it was when none was read. `now` is the hub's time, as the
   * function answers its own.
   */
  private list(forId: string, after: string | null): SignalPage {
    const now = this.now();
    const read: StoredSignal[] = [];
    let last = -1;
    let next = indexCursor(after, this.signals.length);
    for (; next < this.signals.length && read.length < PAGE; next++) {
      if (this.signals[next].expireAt <= now) continue;
      read.push(this.signals[next]);
      last = next;
    }
    return {
      signals: read.filter((s) => s.to === forId || s.to === null).map(({ expireAt: _expireAt, ...s }) => s),
      cursor: last < 0 ? after : String(last + 1),
      more: this.signals.slice(next).some((s) => s.expireAt > now),
      now: iso(now),
    };
  }
}

interface StoredRoomSignal extends RoomSignal {
  /** The opening of the room it was written in. */
  gen: number;
}

interface Room {
  openedAt: number;
  gen: number;
  closed: boolean;
  count: number;
  /** Every signal of every opening, in order: index cursors stay valid across openings. */
  signals: StoredRoomSignal[];
  /** The index of this opening's first signal: reads start there at the earliest, like the function's floor. */
  from: number;
}

/**
 * The pairing rooms of one box: a member opens a room for 10 minutes (again while open keeps it, with its expiry, which
 * open() answers as the function does), each opening holds
 * at most 20 signals from both sides, each side reads only the other side's signals of the current opening (from the
 * opening's first signal on, whatever the cursor, as the function reads from the opening), and a closed, expired or
 * unknown room answers `not_found` with ROOM_NOT_FOUND to both sides (closing one already closed is fine, as on the
 * function). A full room answers `conflict`.
 */
export class MemoryRoomHub {
  private readonly rooms = new Map<string, Room>();
  private openings = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  host(roomId: string): RoomHost {
    return {
      open: async () => this.open(roomId),
      close: async () => this.close(roomId),
      send: async (kind, sealed) => this.put(roomId, 'member', kind, sealed),
      poll: async (after) => this.list(roomId, 'member', after),
    };
  }

  joiner(roomId: string): RoomTransport {
    return {
      send: async (kind, sealed) => this.put(roomId, 'joiner', kind, sealed),
      poll: async (after) => this.list(roomId, 'joiner', after),
    };
  }

  isOpen(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return room !== undefined && this.isOpenNow(room);
  }

  private isOpenNow(room: Room): boolean {
    return !room.closed && this.now() - room.openedAt < ROOM_TTL_MS;
  }

  private openRoom(roomId: string): Room {
    const room = this.rooms.get(roomId);
    if (room === undefined || !this.isOpenNow(room)) throw roomNotFound();
    return room;
  }

  private open(roomId: string): RoomOpened {
    const room = this.rooms.get(roomId);
    if (room !== undefined && this.isOpenNow(room)) return { expiresAt: iso(room.openedAt + ROOM_TTL_MS) };
    const signals = room?.signals ?? [];
    const openedAt = this.now();
    this.rooms.set(roomId, { openedAt, gen: ++this.openings, closed: false, count: 0, signals, from: signals.length });
    return { expiresAt: iso(openedAt + ROOM_TTL_MS) };
  }

  private close(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room === undefined) throw roomNotFound();
    room.closed = true;
  }

  private put(roomId: string, side: RoomSide, kind: RoomSignalKind, sealed: { iv: string; ct: string }): void {
    const body = { kind, iv: sealed.iv, ct: sealed.ct };
    if (bodyBytes(body) > MAX_SIGNAL_BYTES) throw new SyncTransportError('too_large', tr(TOO_LARGE));
    if (!isRoomSignalKind(kind)) throw badRequest();
    const room = this.openRoom(roomId);
    if (room.count >= MAX_ROOM_SIGNALS) throw new SyncTransportError('conflict', tr(CONFLICT));
    room.count++;
    room.signals.push({ ...body, id: `room-signal-${room.signals.length + 1}`, side, at: iso(this.now()), gen: room.gen });
  }

  private list(roomId: string, side: RoomSide, after: string | null): RoomPage {
    const room = this.openRoom(roomId);
    const start = Math.max(indexCursor(after, room.signals.length), room.from);
    const page = room.signals.slice(start, start + PAGE);
    return {
      signals: page.filter((s) => s.gen === room.gen && s.side !== side).map(({ gen: _gen, ...s }) => s),
      cursor: page.length ? String(start + page.length) : after,
      more: start + page.length < room.signals.length,
    };
  }
}
