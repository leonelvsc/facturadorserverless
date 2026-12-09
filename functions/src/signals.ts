import { FieldPath, FieldValue, Timestamp, type CollectionReference, type DocumentData, type Firestore, type Query } from 'firebase-admin/firestore';
import {
  atOfMillis,
  compareAt,
  fail,
  isIv,
  isBase64,
  isoAt,
  isUuid,
  jsonObject,
  pageCursor,
  parseCursor,
  queryReader,
  send,
  TTL_FIELD,
  type Cursor,
  type HttpResponse,
  type StoredAt,
} from './wire';

/**
 * Signals and pairing rooms behind `syncMailbox` (design, "Live link between members" and
 * "Pairing a new register"). Members of a box exchange encrypted WebRTC signals through
 * `/api/sync/<env>/<cuit>/signals`; a member opens a pairing room that a new device, without a certificate, reaches
 * through `/api/sync/pair/<roomId>/signals`. The server only ever sees ciphertext, kinds, register ids and times.
 * Routing, the certificate gate and the rate windows are mailbox.ts's; this module validates bodies and queries, runs
 * each route against the store, and holds the Firestore store.
 */

/** A signal is read for 2 minutes; TTL deletes it some time after. */
export const SIGNAL_TTL_MS = 120_000;
/** A pairing room is open for 10 minutes after a member opened it. */
export const ROOM_TTL_MS = 600_000;
export const MAX_SIGNAL_BYTES = 16 * 1024;
export const MAX_ROOM_OPEN_BYTES = 1024;
export const MAX_ROOM_SIGNALS = 20;
/** Documents read per signals request, before the in-memory filter. */
export const SIGNALS_PAGE = 100;
/** `mailboxes/<box>/signals` and `pairings/<roomId>/signals`: one collection group, one TTL policy. */
export const SIGNALS_COLLECTION = 'signals';
export const PAIRINGS_COLLECTION = 'pairings';
/** base64url of 32 bytes, unpadded: the room id the client derives from the group key. */
export const ROOM_ID_PATTERN = '[A-Za-z0-9_-]{43}';
export const ROOM_ID = new RegExp(`^${ROOM_ID_PATTERN}$`);
/**
 * A room's signals are read from this long before its opening, only to bound the read: which opening a signal
 * belongs to is its `gen`, so the function's clock (openedAt) is never compared with the server's (at).
 */
export const ROOM_READ_SLACK_MS = 5_000;

export type SignalKind = 'hello' | 'offer' | 'answer' | 'ice';
export type RoomSide = 'member' | 'joiner';
export type RoomSignalKind = 'offer' | 'answer' | 'ice';
const SIGNAL_KINDS: readonly string[] = ['hello', 'offer', 'answer', 'ice'] satisfies SignalKind[];
const ROOM_SIGNAL_KINDS: readonly string[] = ['offer', 'answer', 'ice'] satisfies RoomSignalKind[];

/** What a member posts. `to: null` is every register of the box. iv and ct are base64. */
export interface SignalInput {
  from: string;
  to: string | null;
  kind: SignalKind;
  iv: string;
  ct: string;
}

/** A stored signal: `to` is `'*'` for every register; `expireAt` in ms. */
export interface StoredSignal {
  id: string;
  from: string;
  to: string;
  kind: SignalKind;
  iv: string;
  ct: string;
  at: StoredAt;
  expireAt: number;
}

/** `pairings/<roomId>`. Times in ms. */
export interface Room {
  box: string;
  openedAt: number;
  expireAt: number;
  closed: boolean;
  count: number;
}

export interface RoomSignalInput {
  kind: RoomSignalKind;
  iv: string;
  ct: string;
}

/**
 * A stored room signal; `side` is set by the server from the route it came through, and `gen` is the `openedAt` of the
 * room's opening it was written in.
 */
export interface StoredRoomSignal extends RoomSignalInput {
  id: string;
  side: RoomSide;
  at: StoredAt;
  gen: number;
}

export type RoomOpening = 'created' | 'kept' | 'taken';

export interface SignalStore {
  /** Stores the signal with a server timestamp and a 2-minute `expireAt`; answers its id. */
  putSignal(box: string, s: SignalInput): Promise<string>;
  /**
   * Up to `limit` signals of the box ordered by `at` then id, starting after the later of `after` and `since` (ms,
   * exclusive); `more` when there are further ones. Unfiltered: the caller drops other addressees and expired ones.
   */
  listSignals(box: string, after: Cursor | null, since: number, limit: number): Promise<{ items: StoredSignal[]; more: boolean }>;
  getRoom(roomId: string): Promise<Room | null>;
  /**
   * (Re)opens a missing, closed or expired room for the box; `'kept'` when it is open for that box, `'taken'` for
   * another. `expireAt` is the room's, as it is after the call.
   */
  openRoom(roomId: string, box: string, now: number): Promise<{ outcome: RoomOpening; expireAt: number }>;
  /** Marks the room closed; false when there is no such room or it belongs to another box. */
  closeRoom(roomId: string, box: string): Promise<boolean>;
  /**
   * In one transaction: the room must be open, be `box`'s (a member's; null for the joiner, who has no box) and hold
   * fewer than 20 signals; the count goes up by one and the signal is tagged with the room's `openedAt` as `gen`.
   */
  putRoomSignal(roomId: string, side: RoomSide, box: string | null, s: RoomSignalInput, now: number): Promise<'stored' | 'full' | 'closed'>;
  /**
   * Up to `limit` signals of the room, both sides and every opening, ordered by `at` then id, starting after `after`
   * or at `since` (ms, inclusive), whichever is later. Unfiltered: the caller keeps the other side's of this opening.
   */
  listRoomSignals(roomId: string, after: Cursor | null, since: number, limit: number): Promise<{ items: StoredRoomSignal[]; more: boolean }>;
}

/** What a route answers, and what its log line counts and gives as the reason of a refusal. */
export interface Outcome {
  res: HttpResponse;
  count: number;
  reason?: string;
}

export const isRoomOpen = (r: Room, now: number): boolean => !r.closed && now - r.openedAt < ROOM_TTL_MS;

/** Where a page starts: just after the cursor, or at the floor `since` (ms), whichever is later. */
export type PageStart = { after: Cursor } | { from: StoredAt; inclusive: boolean };

/**
 * The later of the cursor and the floor. With an exclusive floor (signals: newer than 2 minutes ago) a cursor at the
 * floor is no later than it; with an inclusive one (rooms) a cursor at the floor is.
 */
export function pageStart(after: Cursor | null, since: number, inclusive: boolean): PageStart {
  const from = atOfMillis(since);
  if (after !== null && (inclusive ? compareAt(after, from) >= 0 : compareAt(after, from) > 0)) return { after };
  return { from, inclusive };
}

const refused = (status: number, error: string): Outcome => ({ res: fail(status, error), count: 0, reason: error });
const notFound = (): Outcome => refused(404, 'not_found');
const isoMillis = (ms: number): string => new Date(ms).toISOString();

// --- Validation (before the certificate gate: a malformed request never reaches verify or the store) ---

/** A valid signal, reduced to the five stored fields, or null. `to` must be present: a uuid or null. */
export function parseSignal(body: string): SignalInput | null {
  const o = jsonObject(body);
  if (o === null) return null;
  const { from, to, kind, iv, ct } = o;
  if (!isUuid(from)) return null;
  if (to !== null && !isUuid(to)) return null;
  if (typeof kind !== 'string' || !SIGNAL_KINDS.includes(kind)) return null;
  if (!isIv(iv) || !isBase64(ct)) return null;
  return { from, to, kind: kind as SignalKind, iv, ct };
}

/** `for` (required) and `after` from the query, or null when either is malformed, missing or repeated. */
export function parseSignalQuery(query: string): { forId: string; after: Cursor | null } | null {
  const one = queryReader(query);
  const forId = one('for');
  const rawAfter = one('after');
  if (forId === undefined || forId === null || !isUuid(forId) || rawAfter === null) return null;
  if (rawAfter === undefined) return { forId, after: null };
  const after = parseCursor(rawAfter);
  return after === null ? null : { forId, after };
}

/** The room id of `{ roomId }`, or null. */
export function parseRoomOpen(body: string): string | null {
  const roomId = jsonObject(body)?.['roomId'];
  return typeof roomId === 'string' && ROOM_ID.test(roomId) ? roomId : null;
}

/** A valid room signal, reduced to its three stored fields (any `side` the client sends is ignored), or null. */
export function parseRoomSignal(body: string): RoomSignalInput | null {
  const o = jsonObject(body);
  if (o === null) return null;
  const { kind, iv, ct } = o;
  if (typeof kind !== 'string' || !ROOM_SIGNAL_KINDS.includes(kind)) return null;
  if (!isIv(iv) || !isBase64(ct)) return null;
  return { kind: kind as RoomSignalKind, iv, ct };
}

/** `after` from the query, or null when it is malformed or repeated. */
export function parseRoomQuery(query: string): { after: Cursor | null } | null {
  const rawAfter = queryReader(query)('after');
  if (rawAfter === null) return null;
  if (rawAfter === undefined) return { after: null };
  const after = parseCursor(rawAfter);
  return after === null ? null : { after };
}

// --- Routes (after the gate and the rate windows) ---

export async function postSignal(store: SignalStore, box: string, s: SignalInput): Promise<Outcome> {
  const id = await store.putSignal(box, s);
  return { res: send(201, { id }), count: 1 };
}

/**
 * The signals for `forId` or for everyone, from the later of the cursor and 2 minutes ago, that have not expired (TTL
 * deletion is lazy). The cursor is the last document read, kept or not, so a reader never reads past ones again.
 * `now` is the server's time of the answer: with each signal's server `at`, every reader judges how old a signal is
 * on the server's clock, whatever its own clock or its sender's says.
 */
export async function listSignalsFor(store: SignalStore, box: string, q: { forId: string; after: Cursor | null }, now: number): Promise<Outcome> {
  const page = await store.listSignals(box, q.after, now - SIGNAL_TTL_MS, SIGNALS_PAGE);
  const cursor = pageCursor(page.items, q.after);
  const signals = page.items
    .filter((s) => (s.to === q.forId || s.to === '*') && s.expireAt > now)
    .map(({ id, from, to, kind, iv, ct, at }) => ({ id, from, to: to === '*' ? null : to, kind, iv, ct, at: isoAt(at) }));
  return { res: send(200, { signals, cursor, more: page.more, now: isoMillis(now) }), count: signals.length };
}

export async function openPairing(store: SignalStore, box: string, roomId: string, now: number): Promise<Outcome> {
  const { outcome, expireAt } = await store.openRoom(roomId, box, now);
  if (outcome === 'taken') return refused(409, 'room_taken');
  return { res: send(outcome === 'created' ? 201 : 200, { roomId, expiresAt: isoMillis(expireAt) }), count: 0 };
}

export async function closePairing(store: SignalStore, box: string, roomId: string): Promise<Outcome> {
  return (await store.closeRoom(roomId, box)) ? { res: send(200, {}), count: 0 } : notFound();
}

/** `box` is the member's (whose room it must be), or null for the joiner. */
export async function postRoomSignal(
  store: SignalStore,
  roomId: string,
  side: RoomSide,
  box: string | null,
  s: RoomSignalInput,
  now: number,
): Promise<Outcome> {
  const outcome = await store.putRoomSignal(roomId, side, box, s, now);
  if (outcome === 'closed') return notFound();
  if (outcome === 'full') return refused(409, 'room_full');
  return { res: send(201, {}), count: 1 };
}

/** The other side's signals of the room's current opening. `box` as for postRoomSignal. */
export async function listRoomSignalsFor(
  store: SignalStore,
  roomId: string,
  side: RoomSide,
  box: string | null,
  after: Cursor | null,
  now: number,
): Promise<Outcome> {
  const room = await store.getRoom(roomId);
  if (room === null || (box !== null && room.box !== box) || !isRoomOpen(room, now)) return notFound();
  const page = await store.listRoomSignals(roomId, after, room.openedAt - ROOM_READ_SLACK_MS, SIGNALS_PAGE);
  const cursor = pageCursor(page.items, after);
  const signals = page.items
    .filter((s) => s.gen === room.openedAt && s.side !== side)
    .map(({ id, side: from, kind, iv, ct, at }) => ({ id, side: from, kind, iv, ct, at: isoAt(at) }));
  return { res: send(200, { signals, cursor, more: page.more }), count: signals.length };
}

// --- Firestore ---

const millisOfField = (v: unknown): number | null => (v instanceof Timestamp ? v.toMillis() : null);
const atOfField = (v: unknown): StoredAt => (v instanceof Timestamp ? { seconds: v.seconds, nanos: v.nanoseconds } : { seconds: 0, nanos: 0 });

function roomOf(data: DocumentData | undefined): Room | null {
  if (data === undefined) return null;
  const openedAt = millisOfField(data['openedAt']);
  const expireAt = millisOfField(data[TTL_FIELD]);
  if (typeof data['box'] !== 'string' || openedAt === null || expireAt === null) return null;
  const count = data['count'];
  return { box: data['box'], openedAt, expireAt, closed: data['closed'] === true, count: typeof count === 'number' ? count : MAX_ROOM_SIGNALS };
}

/**
 * Ordered by `at` then id, starting after the cursor or from `since` (ms; exclusive, or inclusive for rooms), whichever
 * is later. Only single-field indexes: the addressee and side filters run in memory.
 */
function pageQuery(base: CollectionReference, after: Cursor | null, since: number, inclusive: boolean, limit: number): Query {
  const start = pageStart(after, since, inclusive);
  const ordered = (q: Query) => q.orderBy('at').orderBy(FieldPath.documentId());
  const q =
    'after' in start
      ? ordered(base).startAfter(new Timestamp(start.after.seconds, start.after.nanos), start.after.id)
      : ordered(base.where('at', start.inclusive ? '>=' : '>', new Timestamp(start.from.seconds, start.from.nanos)));
  return q.limit(limit + 1);
}

/**
 * The Firestore-backed store, in the `facturador` database: signals at `mailboxes/<box>/signals/<auto id>`, rooms at
 * `pairings/<roomId>` and their signals at `pairings/<roomId>/signals/<auto id>`. Every document carries `expireAt`
 * for the TTL policies in firestore.indexes.json; reads filter on it too, because TTL deletion is lazy.
 */
export function firestoreSignalStore(db: Firestore, now: () => number = () => Date.now()): SignalStore {
  const boxSignals = (box: string) => db.collection('mailboxes').doc(box).collection(SIGNALS_COLLECTION);
  const roomRef = (roomId: string) => db.collection(PAIRINGS_COLLECTION).doc(roomId);
  const roomSignals = (roomId: string) => roomRef(roomId).collection(SIGNALS_COLLECTION);
  return {
    async putSignal(box, s) {
      const ref = boxSignals(box).doc();
      await ref.create({
        from: s.from,
        to: s.to ?? '*',
        kind: s.kind,
        iv: s.iv,
        ct: s.ct,
        at: FieldValue.serverTimestamp(),
        [TTL_FIELD]: Timestamp.fromMillis(now() + SIGNAL_TTL_MS),
      });
      return ref.id;
    },
    async listSignals(box, after, since, limit) {
      const snap = await pageQuery(boxSignals(box), after, since, false, limit).get();
      const items = snap.docs.slice(0, limit).map((d): StoredSignal => {
        const data = d.data();
        return {
          id: d.id,
          from: String(data['from']),
          to: String(data['to']),
          kind: data['kind'] as SignalKind,
          iv: String(data['iv']),
          ct: String(data['ct']),
          at: atOfField(data['at']),
          expireAt: millisOfField(data[TTL_FIELD]) ?? 0,
        };
      });
      return { items, more: snap.docs.length > limit };
    },
    async getRoom(roomId) {
      return roomOf((await roomRef(roomId).get()).data());
    },
    async openRoom(roomId, box, t) {
      return db.runTransaction(async (tx): Promise<{ outcome: RoomOpening; expireAt: number }> => {
        const room = roomOf((await tx.get(roomRef(roomId))).data());
        if (room !== null && isRoomOpen(room, t)) return { outcome: room.box === box ? 'kept' : 'taken', expireAt: room.expireAt };
        tx.set(roomRef(roomId), {
          box,
          openedAt: Timestamp.fromMillis(t),
          [TTL_FIELD]: Timestamp.fromMillis(t + ROOM_TTL_MS),
          closed: false,
          count: 0,
        });
        return { outcome: 'created', expireAt: t + ROOM_TTL_MS };
      });
    },
    async closeRoom(roomId, box) {
      return db.runTransaction(async (tx): Promise<boolean> => {
        const room = roomOf((await tx.get(roomRef(roomId))).data());
        if (room === null || room.box !== box) return false;
        tx.update(roomRef(roomId), { closed: true });
        return true;
      });
    },
    async putRoomSignal(roomId, side, box, s, t) {
      return db.runTransaction(async (tx): Promise<'stored' | 'full' | 'closed'> => {
        const room = roomOf((await tx.get(roomRef(roomId))).data());
        if (room === null || !isRoomOpen(room, t) || (box !== null && room.box !== box)) return 'closed';
        if (room.count >= MAX_ROOM_SIGNALS) return 'full';
        tx.create(roomSignals(roomId).doc(), {
          side,
          kind: s.kind,
          iv: s.iv,
          ct: s.ct,
          at: FieldValue.serverTimestamp(),
          gen: room.openedAt,
          [TTL_FIELD]: Timestamp.fromMillis(room.expireAt),
        });
        tx.update(roomRef(roomId), { count: room.count + 1 });
        return 'stored';
      });
    },
    async listRoomSignals(roomId, after, since, limit) {
      const snap = await pageQuery(roomSignals(roomId), after, since, true, limit).get();
      const items = snap.docs.slice(0, limit).map((d): StoredRoomSignal => {
        const data = d.data();
        return {
          id: d.id,
          side: data['side'] === 'member' ? 'member' : 'joiner',
          kind: data['kind'] as RoomSignalKind,
          iv: String(data['iv']),
          ct: String(data['ct']),
          at: atOfField(data['at']),
          // A signal without a numeric gen belongs to no opening, so no reader keeps it.
          gen: typeof data['gen'] === 'number' ? data['gen'] : -1,
        };
      });
      return { items, more: snap.docs.length > limit };
    },
  };
}
