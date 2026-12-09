import { asRecord } from '../data/convert';
import { bufferSource, fromBase64, toBase64, toHex } from '../crypto/pem';
import type { Handover, SyncConflict, SyncEvent } from './sync-types';

/**
 * Who wrote what. Each register has an Ed25519 key pair whose private
 * half never leaves this browser, and its register id is a hash of the public half: the id itself says which key may
 * write under it, so no one has to vouch for keys.
 *
 * A proof is base64(public key ‖ signature) and checks on its own: the key must hash to the id, and the signature must
 * verify over `<label>|<canonical JSON of the value>`. Never log a key, a proof or what it signs.
 *
 * Loaded by the WebRTC browser test as is: no Angular, no PGlite, only relative imports.
 */

const ED25519 = 'Ed25519';
const ID_LABEL = 'facturador-register-v1';
const EVENT_LABEL = 'facturador-event-v1';
const HANDOVER_LABEL = 'facturador-handover-v1';
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
/** 96 bytes as base64. */
const PROOF_CHARS = 128;
/** An Ed25519 private key as PKCS#8 (RFC 8410) is this, then its 32-byte seed. */
const PKCS8_PREFIX = '302e020100300506032b657004220420';
/** Public keys kept imported: more than the registers of any group. */
const MAX_IMPORTED = 200;

const SIGNED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const enc = new TextEncoder();

/** A register's id and keys. The private key is not extractable. */
export interface RegisterIdentity {
  /** registerIdOf(publicKey), lowercase. */
  readonly id: string;
  /** The raw 32 bytes. */
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly privateKey: CryptoKey;
}

/** The register id of a public key: the first 16 bytes of SHA-256(label ‖ key) as a version 8 uuid, lowercase. */
export async function registerIdOf(publicKey: Uint8Array): Promise<string> {
  const label = enc.encode(ID_LABEL);
  const input = new Uint8Array(label.length + publicKey.length);
  input.set(label);
  input.set(publicKey, label.length);
  const id = new Uint8Array(await crypto.subtle.digest('SHA-256', input)).slice(0, 16);
  id[6] = (id[6] & 0x0f) | 0x80;
  id[8] = (id[8] & 0x3f) | 0x80;
  const hex = toHex(id);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** Whether a register id was made from a key (version 8). The random ids from before signatures (version 4) sign nothing. */
export function isSignedId(id: string): boolean {
  return SIGNED_ID.test(id);
}

export async function generateRegisterIdentity(): Promise<RegisterIdentity> {
  const pair = (await crypto.subtle.generateKey(ED25519, false, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { id: await registerIdOf(publicKey), publicKey, privateKey: pair.privateKey };
}

const fromHex = (hex: string): Uint8Array<ArrayBuffer> => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

/**
 * The identity whose key comes from a text (its seed is SHA-256 of it), so it is the same every time and written nowhere.
 * Anyone can make it again: only for the demo's simulated register and the specs, never a real one.
 */
export async function identityFromLabel(label: string): Promise<RegisterIdentity> {
  const seed = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(label))));
  const pkcs8 = fromHex(PKCS8_PREFIX + seed);
  // The only way Web Crypto gives a private key's public half is its JWK.
  const { x } = await crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, true, ['sign']));
  if (x === undefined) throw new TypeError('The key has no public half');
  const publicKey = new Uint8Array(fromBase64(x.replaceAll('-', '+').replaceAll('_', '/') + '='));
  return { id: await registerIdOf(publicKey), publicKey, privateKey: await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, false, ['sign']) };
}

/**
 * JSON with one spelling per value (RFC 8785): keys sorted by UTF-16 code units at every level, no spaces, numbers and
 * strings as JSON.stringify writes them. Fields that are undefined are left out, as JSON does. A payload keeps its
 * spelling through jsonb and JSON, which reorder keys and drop a numeric's trailing zeros. Throws a TypeError for what
 * JSON cannot say.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(',')}]`;
  const o = asRecord(value);
  if (o === null) throw new TypeError('The value has no JSON form');
  const fields = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`);
  return `{${fields.join(',')}}`;
}

const message = (label: string, value: unknown): Uint8Array<ArrayBuffer> => bufferSource(enc.encode(`${label}|${canonicalJson(value)}`));

/** The proof that `identity` says `value` under `label`. Ed25519 is deterministic: always the same one. */
export async function prove(identity: RegisterIdentity, label: string, value: unknown): Promise<string> {
  const proof = new Uint8Array(PUBLIC_KEY_BYTES + SIGNATURE_BYTES);
  proof.set(identity.publicKey);
  proof.set(new Uint8Array(await crypto.subtle.sign(ED25519, identity.privateKey, message(label, value))), PUBLIC_KEY_BYTES);
  return toBase64(proof);
}

/** Public keys already imported, by their hex: each with the id it hashes to. */
const imported = new Map<string, Promise<{ id: string; key: CryptoKey }>>();

function importPublicKey(publicKey: Uint8Array<ArrayBuffer>): Promise<{ id: string; key: CryptoKey }> {
  const hex = toHex(publicKey);
  let known = imported.get(hex);
  if (known === undefined) {
    known = Promise.all([registerIdOf(publicKey), crypto.subtle.importKey('raw', publicKey, ED25519, false, ['verify'])]).then(([id, key]) => ({ id, key }));
    if (imported.size >= MAX_IMPORTED) imported.clear();
    imported.set(hex, known);
  }
  return known;
}

/** Whether `proof` is register `id`'s proof of `value` under `label`. Anything malformed is false. */
export async function proves(id: string, label: string, value: unknown, proof: unknown): Promise<boolean> {
  if (typeof proof !== 'string' || proof.length !== PROOF_CHARS) return false;
  try {
    const bytes = fromBase64(proof);
    if (bytes.length !== PUBLIC_KEY_BYTES + SIGNATURE_BYTES) return false;
    const signer = await importPublicKey(bytes.slice(0, PUBLIC_KEY_BYTES));
    if (signer.id !== id.toLowerCase()) return false;
    return await crypto.subtle.verify(ED25519, signer.key, bytes.slice(PUBLIC_KEY_BYTES), message(label, value));
  } catch {
    return false; // Not base64, not a key, or a value nested too deep to write.
  }
}

const eventValue = (registerId: string, e: SyncEvent): unknown => [registerId.toLowerCase(), e.seq, e.hlc, e.kind, e.entityId, e.payload];

/** Copies of `identity`'s own events, each with its proof as `sig`. */
export function signEvents(identity: RegisterIdentity, events: readonly SyncEvent[]): Promise<SyncEvent[]> {
  return Promise.all(events.map(async (e) => ({ ...e, sig: await prove(identity, EVENT_LABEL, eventValue(identity.id, e)) })));
}

/**
 * Whether register `registerId` wrote every one of `events`, as they are. An announcement that says it replaces other
 * registers (RegisterPayload.replaces) also needs each one's handover. The elements may be anything (a decrypted bundle).
 */
export async function verifyEvents(registerId: string, events: readonly SyncEvent[]): Promise<boolean> {
  const checks = await Promise.all(events.map((e) => verifyEvent(registerId, e)));
  return checks.every(Boolean);
}

async function verifyEvent(registerId: string, e: SyncEvent): Promise<boolean> {
  if (asRecord(e) === null || !(await proves(registerId, EVENT_LABEL, eventValue(registerId, e), e.sig))) return false;
  const replaces = e.kind === 'register' ? asRecord(e.payload)?.['replaces'] : undefined;
  if (replaces === undefined) return true;
  if (!Array.isArray(replaces)) return false;
  const proven = await Promise.all(
    replaces.map((r: unknown) => {
      const h = asRecord(r);
      const id = h?.['id'];
      return typeof id === 'string' && proves(id, HANDOVER_LABEL, [id.toLowerCase(), registerId.toLowerCase()], h?.['proof']);
    }),
  );
  return proven.every(Boolean);
}

/** The conflict for events sent in register `registerId`'s name that it did not sign, from seq `seq` on. */
export function badSignature(registerId: string, seq: number): SyncConflict & { reason: 'bad_signature' } {
  return { registerId, seq, kind: null, entityId: null, reason: 'bad_signature' };
}

/** Each former register's own word that register `newId` replaces it. */
export function handovers(former: readonly RegisterIdentity[], newId: string): Promise<Handover[]> {
  return Promise.all(former.map(async (f) => ({ id: f.id, proof: await prove(f, HANDOVER_LABEL, [f.id, newId.toLowerCase()]) })));
}
