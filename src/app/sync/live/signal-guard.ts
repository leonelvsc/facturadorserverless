import { fromBase64 } from '../../crypto/pem';
import { asRecord, isCount, isUuid } from '../../data/convert';
import { type RegisterIdentity, prove, proves } from '../register-identity';
import { SealedOpenError, openJson, sealJson } from '../sync-crypto';
import { LIVE_SALT_BYTES } from '../sync-keys';
import type { SignalKind } from '../sync-types';

/**
 * What a signal says once opened, and the checks a receiver runs on it (spec "Signals cannot be replayed"). Each body
 * carries a random session id and its sender's time; a receiver drops a body more than SIGNAL_MAX_AGE_MS away from its
 * own clock, and any body of a session it closed. Bodies are sealed with the signals key (or the pair key in a room)
 * under the signal's AAD (signalAad, roomSignalAad), so the server only sees ciphertext. Between members each body also
 * carries its sender's proof (`sig`), DTLS fingerprint included: holding the group key is not enough to answer, or to be
 * online, as another register. Never log a body: it carries SDP and ICE candidates (with addresses).
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports.
 */

/** The longest a signal is accepted from its sender's time, either way (the function keeps signals 2 minutes). */
export const SIGNAL_MAX_AGE_MS = 120_000;
/**
 * How long a guard keeps a closed session: well past SIGNAL_MAX_AGE_MS, after which every signal sent in that session is
 * refused by its age anyway, so a guard that lives as long as the mesh stays bounded.
 */
export const CLOSED_SESSION_KEEP_MS = 600_000;

export type SignalBody =
  | { kind: 'hello'; session: string; at: number }
  | { kind: 'offer'; session: string; at: number; sdp: string; salt: string; joinerId?: string }
  | { kind: 'answer'; session: string; at: number; sdp: string; salt: string }
  | { kind: 'ice'; session: string; at: number; candidates: RTCIceCandidateInit[] };

const MAX_SDP_BYTES = 12 * 1024;
/** An `ice` signal carries at most this many candidates (PeerLink batches by it)... */
export const MAX_CANDIDATES = 20;
/** ...of at most this many bytes each. */
export const MAX_CANDIDATE_BYTES = 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const enc = new TextEncoder();
const byteLength = (s: string): number => enc.encode(s).length;

const isSdp = (v: unknown): v is string => typeof v === 'string' && byteLength(v) <= MAX_SDP_BYTES;

function isSalt(v: unknown): v is string {
  if (typeof v !== 'string' || !BASE64.test(v)) return false;
  try {
    return fromBase64(v).length === LIVE_SALT_BYTES;
  } catch {
    return false;
  }
}

const isOptional = <T>(v: unknown, test: (x: unknown) => x is T): boolean => v === undefined || v === null || test(v);
const isString = (v: unknown): v is string => typeof v === 'string';

/** One ICE candidate, reduced to RTCIceCandidateInit's fields; null when malformed or over 1 KiB. */
function parseCandidate(v: unknown): RTCIceCandidateInit | null {
  const c = asRecord(v);
  if (c === null || typeof c['candidate'] !== 'string' || byteLength(c['candidate']) > MAX_CANDIDATE_BYTES) return null;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = c;
  if (!isOptional(sdpMid, isString) || !isOptional(sdpMLineIndex, isCount) || !isOptional(usernameFragment, isString)) return null;
  const out: RTCIceCandidateInit = { candidate };
  if (sdpMid !== undefined) out.sdpMid = sdpMid as string | null;
  if (sdpMLineIndex !== undefined) out.sdpMLineIndex = sdpMLineIndex as number | null;
  if (usernameFragment !== undefined) out.usernameFragment = usernameFragment as string | null;
  return out;
}

/**
 * An opened signal's body, checked and reduced to its kind's fields, or null. `kind` is the envelope's (the signal's
 * `kind` field, also bound by its AAD): the body must say the same. `session` (and an offer's `joinerId`) are uuids,
 * `at` a safe integer, `sdp` at most 12 KiB, `salt` base64 of 16 bytes, and an ICE batch at most 20 candidates of at
 * most 1 KiB each.
 */
export function parseSignalBody(v: unknown, kind: SignalKind): SignalBody | null {
  const o = asRecord(v);
  if (o === null || o['kind'] !== kind) return null;
  const session = o['session'];
  const at = o['at'];
  if (typeof session !== 'string' || !isUuid(session) || !Number.isSafeInteger(at)) return null;
  const base = { session, at: at as number };
  switch (kind) {
    case 'hello':
      return { kind, ...base };
    case 'offer': {
      const { sdp, salt, joinerId } = o;
      if (!isSdp(sdp) || !isSalt(salt)) return null;
      if (joinerId === undefined) return { kind, ...base, sdp, salt };
      return typeof joinerId === 'string' && isUuid(joinerId) ? { kind, ...base, sdp, salt, joinerId } : null;
    }
    case 'answer': {
      const { sdp, salt } = o;
      return isSdp(sdp) && isSalt(salt) ? { kind, ...base, sdp, salt } : null;
    }
    case 'ice': {
      const raw = o['candidates'];
      if (!Array.isArray(raw) || raw.length > MAX_CANDIDATES) return null;
      const candidates = raw.map(parseCandidate);
      return candidates.every((c): c is RTCIceCandidateInit => c !== null) ? { kind, ...base, candidates } : null;
    }
    default:
      return null;
  }
}

/**
 * Seals a body for a signal of its kind, with `identity`'s proof of it under that AAD (which names who it is from and to);
 * a pairing room's has none, the new register having no id yet. A body its receivers would refuse (parseSignalBody) is a
 * RangeError.
 */
export async function sealSignal(key: CryptoKey, aad: string, body: SignalBody, identity?: RegisterIdentity): Promise<{ iv: string; ct: string }> {
  const parsed = parseSignalBody(body, body.kind);
  if (parsed === null) throw new RangeError('The signal body is malformed or too large');
  return sealJson(key, aad, identity === undefined ? parsed : { ...parsed, sig: await prove(identity, aad, parsed) });
}

/**
 * The body of a sealed signal of kind `kind`, or null when it does not open with this key and AAD, is malformed, or, with
 * `from` (a member's signal), does not carry that register's proof.
 */
export async function openSignal(
  key: CryptoKey,
  aad: string,
  sealed: { iv: string; ct: string },
  kind: SignalKind,
  from?: string,
): Promise<SignalBody | null> {
  let value: unknown;
  try {
    value = await openJson(key, aad, sealed);
  } catch (e) {
    if (e instanceof SealedOpenError) return null;
    throw e;
  }
  const body = parseSignalBody(value, kind);
  if (body === null || from === undefined) return body;
  return (await proves(from, aad, body, asRecord(value)?.['sig'])) ? body : null;
}

/**
 * The replay check every receiver runs on an opened body: false when its time is more than SIGNAL_MAX_AGE_MS from
 * this clock (either way), or its session was closed here. A closed session is kept CLOSED_SESSION_KEEP_MS after its
 * closing (closing it again restarts that), then forgotten, so one guard can serve the mesh for as long as it runs.
 */
export class SignalGuard {
  /** Lowercase session id → when it was (last) closed, oldest first. */
  private readonly closed = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  accept(body: SignalBody): boolean {
    this.forgetExpired();
    if (this.closed.has(body.session.toLowerCase())) return false;
    return Math.abs(this.now() - body.at) <= SIGNAL_MAX_AGE_MS;
  }

  closeSession(session: string): void {
    this.forgetExpired();
    const id = session.toLowerCase();
    // Re-inserted, so the map stays in closing order.
    this.closed.delete(id);
    this.closed.set(id, this.now());
  }

  /** Drops the sessions closed more than CLOSED_SESSION_KEEP_MS ago (from the oldest; stops at the first kept). */
  private forgetExpired(): void {
    const now = this.now();
    for (const [id, closedAt] of this.closed) {
      if (now - closedAt <= CLOSED_SESSION_KEEP_MS) return;
      this.closed.delete(id);
    }
  }
}
