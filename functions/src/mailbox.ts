import { FieldPath, FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { ALLOWED_ORIGINS } from './relay';
import type { RelayAuthFailure, VerifyInput, VerifyResult } from './signature';
import {
  closePairing,
  listRoomSignalsFor,
  listSignalsFor,
  MAX_ROOM_OPEN_BYTES,
  MAX_SIGNAL_BYTES,
  openPairing,
  parseRoomOpen,
  parseRoomQuery,
  parseRoomSignal,
  parseSignal,
  parseSignalQuery,
  postRoomSignal,
  postSignal,
  ROOM_ID_PATTERN,
  type Outcome,
  type RoomSide,
  type SignalStore,
} from './signals';
import {
  atOfMillis,
  compareAt,
  cursorString,
  fail,
  FLOOR_ID,
  isBase64,
  isIv,
  isoAt,
  isUuid,
  jsonObject,
  millisOf,
  minusMillis,
  pagePosition,
  parseCursor,
  queryReader,
  send,
  TTL_FIELD,
  type Cursor,
  type HttpResponse,
  type StoredAt,
} from './wire';

export { TTL_FIELD, type Cursor, type StoredAt } from './wire';

/**
 * `syncMailbox`. Registers of one
 * business exchange encrypted bundles and WebRTC signals through it, and a member opens pairing rooms for a new device;
 * it only ever sees ciphertext. Every route but the pairing room's joiner side reuses the relay's certificate gate: the
 * request is signed over `signingInput('sync-' + env, METHOD + ' ' + pathWithQuery, ...)` and the certificate's CUIT
 * must be the path's CUIT. Each route family has its own rate windows, so signals and pairing never use up the
 * bundles' budget.
 */

const MAX_BODY_BYTES = 512 * 1024;
const ROOM = `(${ROOM_ID_PATTERN})`;
const BOX_PATH = /^\/api\/sync\/(homo|prod)\/(\d{11})\/(bundles|signals|pairing)$/;
const MEMBER_ROOM_PATH = new RegExp(`^/api/sync/(homo|prod)/(\\d{11})/pairing/${ROOM}(/signals)?$`);
const JOINER_ROOM_PATH = new RegExp(`^/api/sync/pair/${ROOM}/signals$`);
const MAX_SEQ_SPAN = 10_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 5_000;
const PRUNE_EVERY = 100;
const RETENTION_MS = 180 * 24 * 3_600_000;
/** A pull with `overlap=1` starts this long before its cursor, so a bundle committed late is not skipped. */
export const OVERLAP_MS = 5_000;
/**
 * A final page (no `more`) answers a cursor at least this recent: nothing exists after its last bundle, and a bundle
 * committed later is stamped after the read. So a register that keeps pulling a quiet box never ages into 410.
 */
export const FINAL_PAGE_LAG_MS = 60_000;
/** Requests a minute per pairing room, both sides together, on the room-signal routes. */
export const ROOM_REQUESTS_PER_MINUTE = 60;
/** Requests a minute on the certificate-free room route, all rooms together, per instance. */
export const PAIR_GLOBAL_PER_MINUTE = 120;
export const SIGNALS_PER_SIGNER_PER_MINUTE = 240;
export const SIGNALS_GLOBAL_PER_MINUTE = 240;
/** A member's signed pairing requests (open, close, room signals) a minute per room id. */
export const PAIR_SIGNED_PER_ROOM_PER_MINUTE = 120;
/** The same requests a minute per signing certificate, across all room ids. */
export const PAIR_SIGNED_PER_SIGNER_PER_MINUTE = 120;
/** The bundles' collection group, `mailboxes/<box>/bundles`. */
export const BUNDLES_COLLECTION = 'bundles';
const GRPC_ALREADY_EXISTS = 6;
const isAlreadyExists = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { code?: unknown }).code === GRPC_ALREADY_EXISTS;

export type Env = 'homo' | 'prod';
export type Route = 'bundles' | 'signals' | 'pairing' | 'room';

/** What a client sends and the store keeps. iv and ct are base64. */
export interface StoredBundle {
  registerId: string;
  fromSeq: number;
  toSeq: number;
  iv: string;
  ct: string;
}

export interface StoredBundleWithMeta extends StoredBundle {
  id: string;
  at: StoredAt;
}

export interface MailboxStore {
  /** Creates the bundle; `'exists'` when that id is already stored (a retry), which is a success for the caller. */
  put(box: string, id: string, b: StoredBundle): Promise<'created' | 'exists'>;
  /**
   * Up to `limit` bundles ordered by `at` then id, after the cursor; `more` when there are further ones. With
   * `overlapMs`, from `at` ≥ the cursor's time − overlapMs instead, with no id tiebreak.
   */
  list(box: string, after: Cursor | null, limit: number, overlapMs?: number): Promise<{ items: StoredBundleWithMeta[]; more: boolean }>;
  /** Creates `mailboxes/<box>` with `createdAt` = the oldest bundle's `at`, else server time; nothing if it exists. */
  ensureBox(box: string): Promise<void>;
  /** `createdAt` of `mailboxes/<box>` in ms; without that document, the oldest bundle's `at`, or null. */
  boxCreatedAt(box: string): Promise<number | null>;
}

export interface MailboxRequest {
  method: string;
  /** The path with its query string, exactly as the client signed it (`req.originalUrl`). */
  path: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export type MailboxResponse = HttpResponse;

export type MailboxRefusal = RelayAuthFailure | 'cuit_mismatch';

export interface MailboxLogEntry {
  /** The environment, or `'pair'` for the certificate-free room route. */
  env: Env | 'pair';
  route: Route;
  status: number;
  ms: number;
  count: number;
  reason?: string;
}

export interface MailboxDeps {
  store: MailboxStore;
  signals: SignalStore;
  /** The certificate gate (signature.ts). */
  verify: (input: VerifyInput) => VerifyResult;
  now: () => number;
  /** Only env, route, status, duration, count and a reason code. Never bodies, room ids, certificates or contents. */
  log: (entry: MailboxLogEntry) => void;
  /** Bundle requests per minute per signing certificate (default 120). */
  ratePerMinute?: number;
  /** Bundle requests per minute per environment across all clients on this instance (default 120). */
  globalPerMinute?: number;
}

/** A matched route: who it is for, and what it accepts. */
interface Target {
  route: Route;
  env: Env | 'pair';
  /** The box (`<env>-<cuit>`) and the CUIT the certificate must carry; null on the joiner's route. */
  box: string | null;
  cuit: string | null;
  roomId: string | null;
  /** On the room-signal routes: which side the request speaks for. */
  side: RoomSide | null;
  methods: readonly string[];
  maxBody: number;
}

function match(path: string): Target | null {
  const box = BOX_PATH.exec(path);
  if (box !== null) {
    const [, env, cuit, name] = box;
    const common = { env: env as Env, box: `${env}-${cuit}`, cuit, roomId: null, side: null };
    if (name === 'bundles') return { ...common, route: 'bundles', methods: ['GET', 'POST'], maxBody: MAX_BODY_BYTES };
    if (name === 'signals') return { ...common, route: 'signals', methods: ['GET', 'POST'], maxBody: MAX_SIGNAL_BYTES };
    return { ...common, route: 'pairing', methods: ['POST'], maxBody: MAX_ROOM_OPEN_BYTES };
  }
  const member = MEMBER_ROOM_PATH.exec(path);
  if (member !== null) {
    const [, env, cuit, roomId, signals] = member;
    const common = { env: env as Env, box: `${env}-${cuit}`, cuit, roomId };
    return signals === undefined
      ? { ...common, route: 'pairing', side: null, methods: ['DELETE'], maxBody: 0 }
      : { ...common, route: 'room', side: 'member', methods: ['GET', 'POST'], maxBody: MAX_SIGNAL_BYTES };
  }
  const joiner = JOINER_ROOM_PATH.exec(path);
  if (joiner !== null) {
    return { route: 'room', env: 'pair', box: null, cuit: null, roomId: joiner[1], side: 'joiner', methods: ['GET', 'POST'], maxBody: MAX_SIGNAL_BYTES };
  }
  return null;
}

const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

/** A valid bundle, reduced to the five stored fields, or null. */
function parseBundle(body: string): StoredBundle | null {
  const o = jsonObject(body);
  if (o === null) return null;
  const { registerId, fromSeq, toSeq, iv, ct } = o;
  if (!isUuid(registerId)) return null;
  if (!isSeq(fromSeq) || !isSeq(toSeq) || toSeq < fromSeq || toSeq - fromSeq >= MAX_SEQ_SPAN) return null;
  if (!isIv(iv) || !isBase64(ct)) return null;
  return { registerId, fromSeq, toSeq, iv, ct };
}

interface BundleQuery {
  after: Cursor | null;
  limit: number;
  overlap: boolean;
}

/** `after`, `limit` and `overlap` from a query string, or null when any is malformed or repeated. Unknown keys are ignored. */
function parseBundleQuery(query: string): BundleQuery | null {
  const one = queryReader(query);
  const rawLimit = one('limit');
  const rawAfter = one('after');
  const rawOverlap = one('overlap');
  if (rawLimit === null || rawAfter === null || rawOverlap === null) return null;
  if (rawOverlap !== undefined && rawOverlap !== '1') return null;
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    if (!/^\d{1,3}$/.test(rawLimit)) return null;
    limit = Number(rawLimit);
    if (limit < 1 || limit > MAX_LIMIT) return null;
  }
  let after: Cursor | null = null;
  if (rawAfter !== undefined) {
    after = parseCursor(rawAfter);
    if (after === null) return null;
  }
  return { after, limit, overlap: rawOverlap === '1' };
}

/**
 * One rolling minute per key, in memory and per instance. The key map is bounded: past MAX_TRACKED_KEYS the least
 * recently used key goes. True when the key is over its limit (that request is not counted).
 */
function slidingWindow(limit: number, now: () => number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  let sincePrune = 0;
  return (key) => {
    const t = now();
    if (++sincePrune >= PRUNE_EVERY) {
      sincePrune = 0;
      for (const [k, v] of hits) if (t - v[v.length - 1] >= WINDOW_MS) hits.delete(k);
    }
    const existing = hits.get(key);
    if (existing === undefined && hits.size >= MAX_TRACKED_KEYS) {
      const oldest = hits.keys().next();
      if (!oldest.done) hits.delete(oldest.value);
    }
    const recent = (existing ?? []).filter((x) => t - x < WINDOW_MS);
    hits.delete(key);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return true;
    }
    recent.push(t);
    hits.set(key, recent);
    return false;
  };
}

export type Mailbox = (r: MailboxRequest) => Promise<MailboxResponse>;

export function createMailbox(deps: MailboxDeps): Mailbox {
  const bundleSignerLimit = deps.ratePerMinute !== undefined && deps.ratePerMinute > 0 ? deps.ratePerMinute : 120;
  const bundleEnvLimit = deps.globalPerMinute !== undefined && deps.globalPerMinute > 0 ? deps.globalPerMinute : 120;

  // Rate windows, each its own counter. Signed ones are checked after the gate (keyed by the signing certificate,
  // whose fingerprint cannot be rotated without another AFIP-issued certificate, by environment or by room id), so
  // unsigned traffic cannot use them up. The certificate-free room route has its own instance-wide window, checked
  // before any store read, so a flood of guessed room ids costs no Firestore reads past it.
  const windows = {
    bundleSigner: slidingWindow(bundleSignerLimit, deps.now),
    bundleEnv: slidingWindow(bundleEnvLimit, deps.now),
    signalSigner: slidingWindow(SIGNALS_PER_SIGNER_PER_MINUTE, deps.now),
    signalEnv: slidingWindow(SIGNALS_GLOBAL_PER_MINUTE, deps.now),
    pairSigner: slidingWindow(PAIR_SIGNED_PER_SIGNER_PER_MINUTE, deps.now),
    pairSigned: slidingWindow(PAIR_SIGNED_PER_ROOM_PER_MINUTE, deps.now),
    room: slidingWindow(ROOM_REQUESTS_PER_MINUTE, deps.now),
    unsigned: slidingWindow(PAIR_GLOBAL_PER_MINUTE, deps.now),
  };
  // A member's pairing requests meet their signer's window first, so a signer past it (inventing room ids, say)
  // creates no per-room counts and cannot push real rooms' counts out of the bounded map.
  function limited(t: Target, signer: string | null, roomId: string | null): boolean {
    switch (t.route) {
      case 'bundles':
        return windows.bundleSigner(signer ?? '') || windows.bundleEnv(t.env);
      case 'signals':
        return windows.signalSigner(signer ?? '') || windows.signalEnv(t.env);
      case 'pairing':
        return windows.pairSigner(signer ?? '') || windows.pairSigned(roomId ?? '');
      case 'room':
        return t.side === 'member'
          ? windows.pairSigner(signer ?? '') || windows.pairSigned(roomId ?? '') || windows.room(roomId ?? '')
          : windows.unsigned('pair') || windows.room(roomId ?? '');
    }
  }

  // Boxes whose document this instance has already ensured (one per business and environment: small).
  const ensured = new Set<string>();

  async function postBundle(box: string, bundle: StoredBundle): Promise<Outcome> {
    if (!ensured.has(box)) {
      await deps.store.ensureBox(box);
      ensured.add(box);
    }
    const id = `${bundle.registerId}-${bundle.fromSeq}-${bundle.toSeq}`;
    const outcome = await deps.store.put(box, id, bundle);
    return { res: send(outcome === 'created' ? 201 : 200, { id }), count: 1 };
  }

  async function listBundles(box: string, { after, limit, overlap }: BundleQuery): Promise<Outcome> {
    // History older than the retention may be gone: say so rather than answer with a silent gap.
    const now = deps.now();
    const from = after !== null ? millisOf(after) : await deps.store.boxCreatedAt(box);
    if (from !== null && now - from > RETENTION_MS) {
      return { res: fail(410, 'cursor_expired', { 'X-Relay-Error': 'cursor_expired' }), count: 0, reason: 'cursor_expired' };
    }
    const page = await deps.store.list(box, after, limit, overlap && after !== null ? OVERLAP_MS : 0);
    let position = pagePosition(page.items, after);
    if (!page.more) {
      const floor: Cursor = { ...atOfMillis(now - FINAL_PAGE_LAG_MS), id: FLOOR_ID };
      if (position === null || compareAt(floor, position) > 0) position = floor;
    }
    const cursor = position === null ? null : cursorString(position);
    const items = page.items.map(({ id, registerId, fromSeq, toSeq, iv, ct, at }) => ({ id, registerId, fromSeq, toSeq, iv, ct, at: isoAt(at) }));
    return { res: send(200, { bundles: items, cursor, more: page.more }), count: items.length };
  }

  return async (r) => {
    const q = r.path.indexOf('?');
    const query = q >= 0 ? r.path.slice(q + 1) : '';
    const t = match(q >= 0 ? r.path.slice(0, q) : r.path);
    if (t === null) return fail(404, 'not_found');
    const started = deps.now();
    const done = (res: MailboxResponse, count = 0, reason?: string): MailboxResponse => {
      deps.log({ env: t.env, route: t.route, status: res.status, ms: deps.now() - started, count, ...(reason === undefined ? {} : { reason }) });
      return res;
    };
    const refuse = (status: number, error: string): MailboxResponse => done(fail(status, error), 0, error);

    if (!t.methods.includes(r.method)) return refuse(405, 'method_not_allowed');
    const origin = r.headers['origin'];
    if (origin !== undefined && !ALLOWED_ORIGINS.includes(origin)) return refuse(403, 'forbidden_origin');

    const isPost = r.method === 'POST';
    if (isPost) {
      if (Buffer.byteLength(r.body, 'utf8') > t.maxBody) return refuse(413, 'payload_too_large');
      if (!/^application\/json\s*(;|$)/i.test(r.headers['content-type'] ?? '')) return refuse(415, 'unsupported_media_type');
    }

    // Validation, before the gate: a malformed request never reaches verify, a rate window or the store.
    const box = t.box ?? '';
    const roomId = t.roomId ?? '';
    const side = t.side ?? 'joiner';
    const member = t.box; // the box a member's room request must match; null for the joiner
    let run: () => Promise<Outcome>;
    let windowRoom = t.roomId;
    switch (t.route) {
      case 'bundles': {
        if (isPost) {
          const bundle = parseBundle(r.body);
          if (bundle === null) return refuse(400, 'bad_request');
          run = () => postBundle(box, bundle);
        } else {
          const bq = parseBundleQuery(query);
          if (bq === null) return refuse(400, 'bad_request');
          run = () => listBundles(box, bq);
        }
        break;
      }
      case 'signals': {
        if (isPost) {
          const s = parseSignal(r.body);
          if (s === null) return refuse(400, 'bad_request');
          run = () => postSignal(deps.signals, box, s);
        } else {
          const sq = parseSignalQuery(query);
          if (sq === null) return refuse(400, 'bad_request');
          run = () => listSignalsFor(deps.signals, box, sq, deps.now());
        }
        break;
      }
      case 'pairing': {
        if (isPost) {
          const opened = parseRoomOpen(r.body);
          if (opened === null) return refuse(400, 'bad_request');
          windowRoom = opened;
          run = () => openPairing(deps.signals, box, opened, deps.now());
        } else {
          run = () => closePairing(deps.signals, box, roomId);
        }
        break;
      }
      case 'room': {
        if (isPost) {
          const s = parseRoomSignal(r.body);
          if (s === null) return refuse(400, 'bad_request');
          run = () => postRoomSignal(deps.signals, roomId, side, member, s, deps.now());
        } else {
          const rq = parseRoomQuery(query);
          if (rq === null) return refuse(400, 'bad_request');
          run = () => listRoomSignalsFor(deps.signals, roomId, side, member, rq.after, deps.now());
        }
        break;
      }
    }

    // Certificate gate: only a request signed with an AFIP certificate for this environment, whose CUIT is the
    // box's, gets further. The joiner's room route is the one route without it: its room id is its only secret.
    let signer: string | null = null;
    if (t.cuit !== null) {
      const auth = deps.verify({
        target: `sync-${t.env}`,
        soapAction: `${r.method} ${r.path}`,
        body: isPost ? r.body : '',
        headers: r.headers,
        now: deps.now(),
      });
      if (!auth.ok) return done(fail(401, auth.reason, { 'X-Relay-Error': auth.reason }), 0, auth.reason);
      if (auth.cuit !== t.cuit) return done(fail(401, 'cuit_mismatch', { 'X-Relay-Error': 'cuit_mismatch' }), 0, 'cuit_mismatch');
      signer = auth.signer;
    }
    if (limited(t, signer, windowRoom)) return refuse(429, 'rate_limited');

    try {
      const out = await run();
      return done(out.res, out.count, out.reason);
    } catch {
      // The error may carry document paths, room ids or contents: none is logged nor returned.
      return refuse(500, 'store_error');
    }
  };
}

/** The Firestore-backed store: `mailboxes/<box>/bundles/<id>` in the `facturador` database. */
export function firestoreStore(db: Firestore, now: () => number = () => Date.now()): MailboxStore {
  const boxRef = (box: string) => db.collection('mailboxes').doc(box);
  const bundles = (box: string) => boxRef(box).collection(BUNDLES_COLLECTION);
  const oldestAt = async (box: string): Promise<Timestamp | null> => {
    const snap = await bundles(box).orderBy('at').limit(1).get();
    const at = snap.empty ? null : snap.docs[0].get('at');
    return at instanceof Timestamp ? at : null;
  };
  return {
    async put(box, id, b) {
      try {
        await bundles(box)
          .doc(id)
          .create({
            registerId: b.registerId,
            fromSeq: b.fromSeq,
            toSeq: b.toSeq,
            iv: b.iv,
            ct: b.ct,
            at: FieldValue.serverTimestamp(),
            [TTL_FIELD]: Timestamp.fromMillis(now() + RETENTION_MS),
          });
        return 'created';
      } catch (e) {
        if (isAlreadyExists(e)) return 'exists';
        throw e;
      }
    },
    async list(box, after, limit, overlapMs = 0) {
      let query = bundles(box).orderBy('at').orderBy(FieldPath.documentId());
      if (after !== null && overlapMs > 0) {
        const from = minusMillis(after, overlapMs);
        query = query.startAt(new Timestamp(from.seconds, from.nanos));
      } else if (after !== null) {
        query = query.startAfter(new Timestamp(after.seconds, after.nanos), after.id);
      }
      const snap = await query.limit(limit + 1).get();
      const items = snap.docs.slice(0, limit).map((d): StoredBundleWithMeta => {
        const data = d.data() as StoredBundle & { at: Timestamp };
        return {
          id: d.id,
          registerId: data.registerId,
          fromSeq: data.fromSeq,
          toSeq: data.toSeq,
          iv: data.iv,
          ct: data.ct,
          at: { seconds: data.at.seconds, nanos: data.at.nanoseconds },
        };
      });
      return { items, more: snap.docs.length > limit };
    },
    async ensureBox(box) {
      if ((await boxRef(box).get()).exists) return;
      const createdAt = (await oldestAt(box)) ?? FieldValue.serverTimestamp();
      try {
        await boxRef(box).create({ createdAt });
      } catch (e) {
        if (!isAlreadyExists(e)) throw e;
      }
    },
    async boxCreatedAt(box) {
      const createdAt = (await boxRef(box).get()).get('createdAt');
      if (createdAt instanceof Timestamp) return createdAt.toMillis();
      return (await oldestAt(box))?.toMillis() ?? null;
    },
  };
}
