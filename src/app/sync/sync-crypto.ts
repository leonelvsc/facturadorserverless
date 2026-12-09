import { tr } from '../core/i18n/tr';
import { bufferSource, fromBase64, toBase64 } from '../crypto/pem';
import type { SyncEvent } from './sync-types';

/** The pairing code does not decode to a group key (wrong length, a character outside the alphabet, or a bad checksum). */
export class PairingCodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingCodeError';
  }
}

/** The bundle could not be decrypted: another group's key, tampered data, or a different register, range or workspace. */
export class BundleDecryptError extends Error {
  constructor(message = tr('No se pudo descifrar el paquete: la clave del grupo no coincide o los datos están dañados.')) {
    super(message);
    this.name = 'BundleDecryptError';
  }
}

/** A sealed message (sealJson, sealBytes) did not open: another key, another AAD, or tampered or truncated data. */
export class SealedOpenError extends Error {
  constructor(message = tr('No se pudo abrir el mensaje cifrado: la clave no coincide o los datos están dañados.')) {
    super(message);
    this.name = 'SealedOpenError';
  }
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_BYTES = 32;
const CHECK_BYTES = 2;
const CODE_CHARS = Math.ceil(((KEY_BYTES + CHECK_BYTES) * 8) / 5);
const GROUP = 5;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BAD_CODE = 'El código de vinculación no es válido. Revisá que esté completo y copiado tal cual.';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A new random AES-GCM 256 group key, extractable so it can be shown as a pairing code. */
export function generateGroupKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

function importKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

async function checksum(raw: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).subarray(0, CHECK_BYTES);
}

function base32(bytes: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(KEY_BYTES + CHECK_BYTES);
  let acc = 0;
  let bits = 0;
  let n = 0;
  for (const ch of text) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new PairingCodeError(tr(BAD_CODE));
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[n++] = (acc >> (bits - 8)) & 255;
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  }
  // The code ends with zero padding bits; anything else is not a code this app produced.
  if (acc !== 0) throw new PairingCodeError(tr(BAD_CODE));
  return out;
}

/** The group key as Crockford base32 with a 2-byte SHA-256 checksum, in dash-separated groups of 5. */
export async function pairingCode(key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  const all = new Uint8Array(KEY_BYTES + CHECK_BYTES);
  all.set(raw);
  all.set(await checksum(bufferSource(raw)), KEY_BYTES);
  return base32(all).match(/.{1,5}/g)!.join('-');
}

export async function keyFromPairingCode(code: string): Promise<CryptoKey> {
  const text = code.toUpperCase().replace(/[-\s]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (text.length !== CODE_CHARS) throw new PairingCodeError(tr('El código de vinculación está incompleto o tiene de más. Copialo de nuevo desde la otra caja.'));
  const bytes = unbase32(text);
  const raw = bytes.slice(0, KEY_BYTES);
  const expected = await checksum(raw);
  if (!expected.every((b, i) => b === bytes[KEY_BYTES + i])) {
    throw new PairingCodeError(tr('El código de vinculación tiene un error de tipeo (no coincide la verificación). Revisalo y probá de nuevo.'));
  }
  return importKey(raw);
}

async function pipe(data: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  // A ReadableStream over the bytes rather than Blob.stream(), which the jsdom test environment lacks.
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const out = source.pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** Events as JSON, gzip, then AES-GCM with a random 12-byte IV; both parts base64. */
export async function encryptBundle(key: CryptoKey, aad: string, events: SyncEvent[]): Promise<{ iv: string; ct: string }> {
  const gz = await pipe(enc.encode(JSON.stringify(events)), new CompressionStream('gzip'));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, gz));
  return { iv: toBase64(iv), ct: toBase64(ct) };
}

/** The events of a bundle. Anything but a JSON array after decryption is refused like a bundle that does not decrypt. */
export async function decryptBundle(key: CryptoKey, aad: string, b: { iv: string; ct: string }): Promise<SyncEvent[]> {
  let parsed: unknown;
  try {
    const gz = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(b.iv), additionalData: enc.encode(aad) }, key, fromBase64(b.ct)),
    );
    const json = dec.decode(await pipe(bufferSource(gz), new DecompressionStream('gzip')));
    parsed = JSON.parse(json);
  } catch {
    throw new BundleDecryptError();
  }
  if (!Array.isArray(parsed)) throw new BundleDecryptError();
  return parsed as SyncEvent[];
}

/** A JSON value sealed with AES-GCM and a random 12-byte IV, both parts base64 (no gzip: signals are small). */
export async function sealJson(key: CryptoKey, aad: string, value: unknown): Promise<{ iv: string; ct: string }> {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('sealJson: the value has no JSON form');
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(json)));
  return { iv: toBase64(iv), ct: toBase64(ct) };
}

/** The value sealJson sealed. Anything that does not open and parse throws SealedOpenError. */
export async function openJson(key: CryptoKey, aad: string, sealed: { iv: string; ct: string }): Promise<unknown> {
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(sealed.iv), additionalData: enc.encode(aad) },
      key,
      fromBase64(sealed.ct),
    );
    return JSON.parse(dec.decode(plain));
  } catch {
    throw new SealedOpenError();
  }
}

/** Bytes sealed with AES-GCM: a random 12-byte IV, then the ciphertext and its 16-byte tag. */
export async function sealBytes(key: CryptoKey, aad: string, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, bufferSource(data)));
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv);
  out.set(ct, IV_BYTES);
  return out;
}

/** The bytes sealBytes sealed. Anything that does not open (truncated included) throws SealedOpenError. */
export async function openBytes(key: CryptoKey, aad: string, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new SealedOpenError();
  const bytes = bufferSource(sealed);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: enc.encode(aad) },
        key,
        bytes.subarray(IV_BYTES),
      ),
    );
  } catch {
    throw new SealedOpenError();
  }
}
