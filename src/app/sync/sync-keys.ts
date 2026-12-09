import { toBase64, toHex } from '../crypto/pem';
import type { RoomSide, RoomSignalKind, SignalKind, SyncEnv } from './sync-types';

/**
 * Purpose keys derived from the group key (design, "Hardening from the literature
 * review"): the group key only derives keys (NIST SP 800-108r1 §5), with HKDF-SHA256 over its raw bytes. Bundles,
 * signals, the pairing room, the room id and the fingerprint each get their own HKDF output (one key, one job); the
 * live key is derived per connection. Every AAD carries the key epoch, for a future rotation. Never log a key, the
 * bytes it comes from, or the room id.
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports.
 */

/** The key epoch every AAD carries. */
export const KEY_EPOCH = 'e1';

const BUNDLES_INFO = 'facturador-bundles-v2';
const SIGNALS_INFO = 'facturador-signals-v1';
const PAIR_INFO = 'facturador-pair-v1';
const FINGERPRINT_INFO = 'facturador-fingerprint-v1';
const LIVE_INFO = 'facturador-live-v1';
const ROOM_INFO = 'facturador-pair-room-v1';
/** Random bytes each side of a connection adds to the live key's salt (offer, then answer). */
export const LIVE_SALT_BYTES = 16;
const FINGERPRINT_BYTES = 4;
const ROOM_ID_BYTES = 32;

const enc = new TextEncoder();
const EMPTY_SALT = new Uint8Array(0);
const AES_256: AesKeyGenParams = { name: 'AES-GCM', length: 256 };

/** The group's purpose keys, all AES-GCM 256 and non-extractable, plus the two public values derived alongside. */
export interface SyncKeys {
  /** Seals mailbox bundles (v2) and the bundles sent over live links. */
  bundles: CryptoKey;
  /** Seals the presence and negotiation signals on the mailbox's signals route. */
  signals: CryptoKey;
  /** Seals the signals of a pairing room. */
  pair: CryptoKey;
  /** The pairing room's id: base64url (no padding) of the 32 bytes of HKDF `facturador-pair-room-v1`. */
  roomId: string;
  /** "Huella del grupo": the first 4 bytes of HKDF `facturador-fingerprint-v1`, as `XXXX-XXXX` (uppercase hex). */
  fingerprint: string;
}

function hkdf(salt: Uint8Array<ArrayBuffer>, info: string): HkdfParams {
  return { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) };
}

/** The group key's raw bytes as an HKDF key; the exported copy is wiped once imported. */
async function derivationKey(group: CryptoKey): Promise<CryptoKey> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', group));
  try {
    return await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
  } finally {
    raw.fill(0);
  }
}

function aesKey(base: CryptoKey, salt: Uint8Array<ArrayBuffer>, info: string): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(hkdf(salt, info), base, AES_256, false, ['encrypt', 'decrypt']);
}

function base64Url(b: Uint8Array): string {
  return toBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The bundles, signals and pair keys of a group key, its pairing room id and its fingerprint: each its own HKDF output
 * (empty salt), so only holders of the group key can compute the room id, and the id reveals nothing of the pair key.
 */
export async function deriveSyncKeys(group: CryptoKey): Promise<SyncKeys> {
  const base = await derivationKey(group);
  const [bundles, signals, pair, room, fingerprint] = await Promise.all([
    aesKey(base, EMPTY_SALT, BUNDLES_INFO),
    aesKey(base, EMPTY_SALT, SIGNALS_INFO),
    aesKey(base, EMPTY_SALT, PAIR_INFO),
    crypto.subtle.deriveBits(hkdf(EMPTY_SALT, ROOM_INFO), base, ROOM_ID_BYTES * 8),
    crypto.subtle.deriveBits(hkdf(EMPTY_SALT, FINGERPRINT_INFO), base, FINGERPRINT_BYTES * 8),
  ]);
  const fp = toHex(new Uint8Array(fingerprint)).toUpperCase();
  return { bundles, signals, pair, roomId: base64Url(new Uint8Array(room)), fingerprint: `${fp.slice(0, 4)}-${fp.slice(4)}` };
}

/**
 * The key of one live connection: HKDF over the group key with salt `offerSalt ‖ answerSalt` (16 random bytes from each
 * side) and info `facturador-live-v1|<offererId>|<answererId>`, so no key is used for more than one connection.
 */
export async function deriveLiveKey(
  group: CryptoKey,
  offerSalt: Uint8Array,
  answerSalt: Uint8Array,
  offererId: string,
  answererId: string,
): Promise<CryptoKey> {
  if (offerSalt.length !== LIVE_SALT_BYTES || answerSalt.length !== LIVE_SALT_BYTES) {
    throw new RangeError(`Each side of a live connection adds exactly ${LIVE_SALT_BYTES} salt bytes`);
  }
  const salt = new Uint8Array(LIVE_SALT_BYTES * 2);
  salt.set(offerSalt);
  salt.set(answerSalt, LIVE_SALT_BYTES);
  return aesKey(await derivationKey(group), salt, `${LIVE_INFO}|${offererId}|${answererId}`);
}

/** AAD of a v2 bundle: binds it to its workspace, register and seq range. */
export function bundleAadV2(env: SyncEnv, cuit: string, registerId: string, fromSeq: number, toSeq: number): string {
  return `facturador-sync-v2|${KEY_EPOCH}|${env}|${cuit}|${registerId}|${fromSeq}|${toSeq}`;
}

/** AAD of a signal on the mailbox's signals route; `to` null (every register of the box) is written `*`. */
export function signalAad(env: SyncEnv, cuit: string, from: string, to: string | null, kind: SignalKind): string {
  return `facturador-signal-v1|${KEY_EPOCH}|${env}|${cuit}|${from}|${to ?? '*'}|${kind}`;
}

/** Where a live connection runs: between members of a mailbox, or in a pairing room. */
export type LiveScope = { env: SyncEnv; cuit: string } | { room: string };

/** AAD of a message on a live connection, from one register to the other. */
export function liveAad(scope: LiveScope, from: string, to: string): string {
  const where = 'room' in scope ? `pair|${scope.room}` : `${scope.env}|${scope.cuit}`;
  return `facturador-live-v1|${KEY_EPOCH}|${where}|${from}|${to}`;
}

/** AAD of a signal in a pairing room. */
export function roomSignalAad(roomId: string, side: RoomSide, kind: RoomSignalKind): string {
  return `facturador-pair-v1|${KEY_EPOCH}|${roomId}|${side}|${kind}`;
}
