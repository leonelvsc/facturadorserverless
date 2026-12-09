import { tr } from '../../core/i18n/tr';
import type { RelaySigner } from '../../afip/relay-signature';
import type { ClockSample } from '../server-clock';
import { asRecord, isUuid } from '../../data/convert';
import { RELAY_REQUEST_TIMEOUT_MS, SignedFetch, fetchText } from '../signed-fetch';
import { type RoomSide, type RoomSignalKind, type SignalKind, isRoomSide, isRoomSignalKind, isSignalKind } from '../sync-types';
import { BAD_RESPONSE, ROOM_NOT_FOUND, SyncTransportError } from '../transport-error';

/**
 * The sync function's signals route and pairing rooms, as the live mesh and pairing see them (spec "Live link between
 * members", "Pairing a new register"). Every signal's content is sealed before it gets here (signal-guard.ts): these
 * transports only move `{ iv, ct }` and the routing fields. Never log what they carry.
 */

/** What a member posts on `/signals`: `to: null` is every register of the box. iv and ct are base64. */
export interface OutgoingSignal {
  from: string;
  to: string | null;
  kind: SignalKind;
  iv: string;
  ct: string;
}

/** A signal as the function returns it: its id and when the server stored it (ISO). */
export interface IncomingSignal extends OutgoingSignal {
  id: string;
  at: string;
}

export interface SignalPage {
  signals: IncomingSignal[];
  /** Pass back as `after`; null only when nothing was read yet. */
  cursor: string | null;
  more: boolean;
  /**
   * The server's time when it answered (ISO), the clock every signal's `at` is on; null when the answer did not say
   * (a function older than this field) or said something that is not a time.
   */
  now: string | null;
}

/** Presence and negotiation signals between the members of a box. */
export interface SignalTransport {
  send(s: OutgoingSignal): Promise<void>;
  /** The signals for `forId` or for every register, after `after`, from the last 2 minutes. */
  poll(forId: string, after: string | null): Promise<SignalPage>;
}

/** A pairing room's signal: `side` is set by the server from the route it came through. */
export interface RoomSignal {
  id: string;
  side: RoomSide;
  kind: RoomSignalKind;
  iv: string;
  ct: string;
  at: string;
}

export interface RoomPage {
  signals: RoomSignal[];
  cursor: string | null;
  more: boolean;
}

/** One side of a pairing room: posts its own signals and reads the other side's. */
export interface RoomTransport {
  send(kind: RoomSignalKind, sealed: { iv: string; ct: string }): Promise<void>;
  poll(after: string | null): Promise<RoomPage>;
}

/**
 * What opening a room answered: when it expires (ISO), or null when the answer did not say. A room that was open for
 * this box already is kept with its own expiry, not 10 minutes from now.
 */
export interface RoomOpened {
  expiresAt: string | null;
}

/** The member's side, which also opens the room (10 minutes) and closes it. */
export interface RoomHost extends RoomTransport {
  open(): Promise<RoomOpened>;
  close(): Promise<void>;
}

/** The function's room id: base64url of 32 bytes, no padding (sync-keys.ts). */
const ROOM_ID = /^[A-Za-z0-9_-]{43}$/;

function isIncomingSignal(v: unknown): v is IncomingSignal {
  const s = asRecord(v);
  return (
    s !== null &&
    typeof s['id'] === 'string' &&
    typeof s['from'] === 'string' &&
    isUuid(s['from']) &&
    (s['to'] === null || (typeof s['to'] === 'string' && isUuid(s['to']))) &&
    isSignalKind(s['kind']) &&
    typeof s['iv'] === 'string' &&
    typeof s['ct'] === 'string' &&
    typeof s['at'] === 'string'
  );
}

function isRoomSignal(v: unknown): v is RoomSignal {
  const s = asRecord(v);
  return (
    s !== null &&
    typeof s['id'] === 'string' &&
    isRoomSide(s['side']) &&
    isRoomSignalKind(s['kind']) &&
    typeof s['iv'] === 'string' &&
    typeof s['ct'] === 'string' &&
    typeof s['at'] === 'string'
  );
}

/** The page in `text`, every signal checked (routing ids are uuids at this boundary); else `bad_response`. */
function parsePage<T>(text: string, isSignal: (v: unknown) => v is T): { signals: T[]; cursor: string | null; more: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SyncTransportError('bad_response', tr(BAD_RESPONSE));
  }
  const p = asRecord(parsed);
  const signals = p?.['signals'];
  const cursor = p?.['cursor'];
  if (
    p === null ||
    !Array.isArray(signals) ||
    !signals.every(isSignal) ||
    !(cursor === null || typeof cursor === 'string') ||
    typeof p['more'] !== 'boolean'
  ) {
    throw new SyncTransportError('bad_response', tr(BAD_RESPONSE));
  }
  return { signals: signals.map((s) => ({ ...s })), cursor, more: p['more'] };
}

/** The `now` of a page parsePage accepted (so `text` is JSON): an ISO time, or null when absent or not a time. */
function serverNow(text: string): string | null {
  const now = asRecord(JSON.parse(text))?.['now'];
  return typeof now === 'string' && !Number.isNaN(Date.parse(now)) ? now : null;
}

const afterQuery = (after: string | null): string => (after === null ? '' : `?after=${encodeURIComponent(after)}`);

/** A room's 404 (closed, expired, or never opened) in the room's own words, on either side. */
async function inRoom<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (e) {
    if (e instanceof SyncTransportError && e.kind === 'not_found') throw new SyncTransportError('not_found', tr(ROOM_NOT_FOUND));
    throw e;
  }
}

function checkedRoomId(roomId: string): string {
  if (!ROOM_ID.test(roomId)) throw new RangeError('Not a pairing room id');
  return roomId;
}

/** The signed `/api/sync/<env>/<cuit>/signals` route of the sync function. */
export class RelaySignals implements SignalTransport {
  private readonly fetcher: SignedFetch;
  private readonly path: string;

  constructor(opts: {
    env: 'homo' | 'prod';
    cuit: string;
    signer: () => Promise<RelaySigner | null>;
    fetchFn?: typeof fetch;
    clock?: () => Date;
    serverClock?: { observe(s: ClockSample): void };
  }) {
    this.fetcher = new SignedFetch(opts);
    this.path = `/api/sync/${opts.env}/${opts.cuit}/signals`;
  }

  async send(s: OutgoingSignal): Promise<void> {
    // Exactly the five fields, `to` always present (null for every register): the function refuses a missing `to`.
    const body = JSON.stringify({ from: s.from, to: s.to, kind: s.kind, iv: s.iv, ct: s.ct });
    await this.fetcher.call('POST', this.path, body);
  }

  async poll(forId: string, after: string | null): Promise<SignalPage> {
    const query = `?for=${encodeURIComponent(forId)}${after === null ? '' : `&after=${encodeURIComponent(after)}`}`;
    const text = await this.fetcher.call('GET', `${this.path}${query}`, '');
    return { ...parsePage(text, isIncomingSignal), now: serverNow(text) };
  }
}

/**
 * The member's side of a pairing room, signed like every member request: `POST .../pairing` opens it, `DELETE
 * .../pairing/<roomId>` closes it, and `.../pairing/<roomId>/signals` carries its signals.
 */
export class MemberRoom implements RoomHost {
  private readonly fetcher: SignedFetch;
  private readonly roomId: string;
  private readonly base: string;

  constructor(opts: {
    env: 'homo' | 'prod';
    cuit: string;
    roomId: string;
    signer: () => Promise<RelaySigner | null>;
    fetchFn?: typeof fetch;
    clock?: () => Date;
    serverClock?: { observe(s: ClockSample): void };
  }) {
    this.roomId = checkedRoomId(opts.roomId);
    this.fetcher = new SignedFetch(opts);
    this.base = `/api/sync/${opts.env}/${opts.cuit}/pairing`;
  }

  /** The function answers `{ roomId, expiresAt }` (201 created, 200 kept); an answer without a valid time gives null. */
  async open(): Promise<RoomOpened> {
    const text = await this.fetcher.call('POST', this.base, JSON.stringify({ roomId: this.roomId }));
    let expiresAt: unknown = null;
    try {
      expiresAt = asRecord(JSON.parse(text))?.['expiresAt'] ?? null;
    } catch {
      // Not JSON: the room is open all the same (a 2xx), only its expiry is unknown.
    }
    return { expiresAt: typeof expiresAt === 'string' && !Number.isNaN(Date.parse(expiresAt)) ? expiresAt : null };
  }

  async close(): Promise<void> {
    await inRoom(this.fetcher.call('DELETE', `${this.base}/${this.roomId}`, ''));
  }

  async send(kind: RoomSignalKind, sealed: { iv: string; ct: string }): Promise<void> {
    await inRoom(this.fetcher.call('POST', `${this.base}/${this.roomId}/signals`, JSON.stringify({ kind, iv: sealed.iv, ct: sealed.ct })));
  }

  async poll(after: string | null): Promise<RoomPage> {
    return parsePage(await inRoom(this.fetcher.call('GET', `${this.base}/${this.roomId}/signals${afterQuery(after)}`, '')), isRoomSignal);
  }
}

/**
 * The new register's side of a pairing room: `/api/sync/pair/<roomId>/signals`, the function's one route without a
 * certificate (the room id, derived from the group code, is its only secret). Unsigned, with the same 20 s timeout
 * and error mapping as every other request.
 */
export class JoinerRoom implements RoomTransport {
  private readonly fetchFn: typeof fetch;
  private readonly path: string;

  constructor(opts: { roomId: string; fetchFn?: typeof fetch; baseUrl?: string }) {
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.path = `${opts.baseUrl ?? '/api/sync'}/pair/${checkedRoomId(opts.roomId)}/signals`;
  }

  async send(kind: RoomSignalKind, sealed: { iv: string; ct: string }): Promise<void> {
    await inRoom(fetchText(this.fetchFn, 'POST', this.path, JSON.stringify({ kind, iv: sealed.iv, ct: sealed.ct }), {}, RELAY_REQUEST_TIMEOUT_MS));
  }

  async poll(after: string | null): Promise<RoomPage> {
    const text = await inRoom(fetchText(this.fetchFn, 'GET', `${this.path}${afterQuery(after)}`, '', {}, RELAY_REQUEST_TIMEOUT_MS));
    return parsePage(text, isRoomSignal);
  }
}
