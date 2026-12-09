/**
 * The wire format shared by every route of `syncMailbox` (mailbox.ts, signals.ts): JSON replies, the checks on uuids
 * and base64, and the `<seconds>.<nanos>.<id>` cursor over Firestore server timestamps.
 */

export const JSON_TYPE = 'application/json; charset=utf-8';
/** When a document may go: the TTL policies in firestore.indexes.json delete it after this time. */
export const TTL_FIELD = 'expireAt';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** `<seconds>.<nanos>.<id>`: digits, dots, letters and dashes, none of which encodeURIComponent ever changes. */
const CURSOR = /^(\d{1,12})\.(\d{1,9})\.([A-Za-z0-9-]{1,100})$/;
const IV_BYTES = 12;

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** A server timestamp, as Firestore keeps it. */
export interface StoredAt {
  seconds: number;
  nanos: number;
}

/**
 * Position after which to read: the `at` and id of the last document seen. The string form is `<seconds>.<nanos>.<id>`
 * (dots, not colons: a client percent-encodes `:` in the query it signs, and a proxy may decode it on the way).
 */
export interface Cursor extends StoredAt {
  id: string;
}

export const send = (status: number, payload: unknown): HttpResponse => ({
  status,
  headers: { 'Content-Type': JSON_TYPE, 'Cache-Control': 'no-store' },
  body: JSON.stringify(payload),
});

export const fail = (status: number, error: string, extra: Record<string, string> = {}): HttpResponse => ({
  ...send(status, { error }),
  headers: { 'Content-Type': JSON_TYPE, 'Cache-Control': 'no-store', ...extra },
});

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
export const isBase64 = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && BASE64.test(v);
/** base64 of exactly 12 bytes, an AES-GCM nonce. */
export const isIv = (v: unknown): v is string => isBase64(v) && Buffer.from(v, 'base64').length === IV_BYTES;

/** The body as a JSON object, or null for anything else (bad JSON, an array, null, a scalar). */
export function jsonObject(body: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/** Reads one query parameter: undefined when absent, null when repeated, else its value. */
export function queryReader(query: string): (key: string) => string | null | undefined {
  const params = new URLSearchParams(query);
  return (key) => {
    const all = params.getAll(key);
    return all.length === 0 ? undefined : all.length === 1 ? all[0] : null;
  };
}

export function parseCursor(raw: string): Cursor | null {
  const m = CURSOR.exec(raw);
  if (m === null || Number(m[2]) > 999_999_999) return null;
  return { seconds: Number(m[1]), nanos: Number(m[2]), id: m[3] };
}

export const cursorString = (c: Cursor): string => `${c.seconds}.${c.nanos}.${c.id}`;

/** The smallest id a cursor may carry: a cursor at a time with it reads every document stamped at that time. */
export const FLOOR_ID = '-';

/** Where a page leaves its reader: its last document's position, else the one it was asked from, else null. */
export function pagePosition(items: ReadonlyArray<{ id: string; at: StoredAt }>, after: Cursor | null): Cursor | null {
  const last = items.at(-1);
  return last !== undefined ? { ...last.at, id: last.id } : after;
}

/** The cursor a page answers, as a string. */
export function pageCursor(items: ReadonlyArray<{ id: string; at: StoredAt }>, after: Cursor | null): string | null {
  const position = pagePosition(items, after);
  return position === null ? null : cursorString(position);
}
export const millisOf = (a: StoredAt): number => a.seconds * 1000 + a.nanos / 1_000_000;
export const isoAt = (a: StoredAt): string => new Date(a.seconds * 1000 + Math.floor(a.nanos / 1_000_000)).toISOString();
/** The timestamp of a whole number of milliseconds. */
export const atOfMillis = (ms: number): StoredAt => ({ seconds: Math.floor(ms / 1000), nanos: (ms - Math.floor(ms / 1000) * 1000) * 1_000_000 });

/** Negative, zero or positive as `a` is before, at or after `b`. */
export const compareAt = (a: StoredAt, b: StoredAt): number => a.seconds - b.seconds || a.nanos - b.nanos;

/** `at` moved back by a whole number of milliseconds, never before the epoch. */
export function minusMillis(at: StoredAt, ms: number): StoredAt {
  let seconds = at.seconds - Math.floor(ms / 1000);
  let nanos = at.nanos - (ms % 1000) * 1_000_000;
  if (nanos < 0) {
    nanos += 1_000_000_000;
    seconds -= 1;
  }
  return seconds < 0 ? { seconds: 0, nanos: 0 } : { seconds, nanos };
}
