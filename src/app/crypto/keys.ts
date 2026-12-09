import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { tr } from '../core/i18n/tr';
import { ARGON2ID, argon2idAesKey } from './argon2';
import { bufferSource, fromBase64, pemBlock, toBase64 } from './pem';

export const SIGNING_ALGORITHM = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

/** rsaEncryption, the AlgorithmIdentifier of an RSA PrivateKeyInfo. */
const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
const PBKDF2_ITERATIONS = 600000;
const IV_BYTES = 12;

/**
 * v1, written before Argon2id: the key is PBKDF2-SHA256 (600,000 iterations) of the passphrase. Still read, never
 * written; a successful unlock rewrites it as v2. The base64 fields are salt, IV and AES-GCM ciphertext+tag.
 */
export interface EncryptedKeyV1 {
  v: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: 600000;
  salt: string;
  iv: string;
  ciphertext: string;
}

/**
 * v2: the key is Argon2id of the passphrase with exactly these parameters (RFC 9106 §4, second recommended option:
 * 64 MiB, 3 passes, 4 lanes) and a 16-byte salt, imported as a non-extractable AES-GCM 256 key. Same AES-GCM fields.
 */
export interface EncryptedKeyV2 {
  v: 2;
  kdf: 'Argon2id';
  m: 65536;
  t: 3;
  p: 4;
  salt: string;
  iv: string;
  ciphertext: string;
}

/** Passphrase-encrypted PKCS#8, as stored (IndexedDB identity, table backup_secret, backups and exports). */
export type EncryptedKey = EncryptedKeyV1 | EncryptedKeyV2;

export class WrongPassphraseError extends Error {
  constructor() {
    super(tr('La frase de acceso no es correcta'));
    this.name = 'WrongPassphraseError';
  }
}

/** RSA-2048, e=65537. Extractable only so the PKCS#8 can be encrypted once; drop it afterwards. */
export function generateExtractableKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      ...SIGNING_ALGORITHM,
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ['sign', 'verify'],
  );
}

export async function exportPkcs8(k: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.exportKey('pkcs8', k));
}

/** The signing handle: extractable false, so the key can never be read back out. */
export function importSigningKey(pkcs8: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('pkcs8', bufferSource(pkcs8), SIGNING_ALGORITHM, false, ['sign']);
}

/** Big-endian unsigned bytes of a DER INTEGER, without the sign-padding zeros JWK forbids. */
function unsignedBytes(i: asn1js.Integer): Uint8Array {
  const v = i.valueBlock.valueHexView;
  let start = 0;
  while (start < v.length - 1 && v[start] === 0) start++;
  return v.subarray(start);
}

function base64Url(b: Uint8Array): string {
  return toBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The verify-only public key, read from the PKCS#8 structure itself (RSAPrivateKey modulus and
 * publicExponent): the private key is never imported as extractable nor exported as a JWK.
 */
export async function publicKeyFromPkcs8(pkcs8: Uint8Array): Promise<CryptoKey> {
  let info: pkijs.PrivateKeyInfo;
  try {
    info = pkijs.PrivateKeyInfo.fromBER(bufferSource(pkcs8));
  } catch {
    throw new Error(tr('La clave privada no es un PKCS#8 válido'));
  }
  const rsa = info.parsedKey;
  if (
    info.privateKeyAlgorithm.algorithmId !== OID_RSA_ENCRYPTION ||
    !(rsa instanceof pkijs.RSAPrivateKey)
  ) {
    throw new Error(tr('La clave privada no es una clave RSA'));
  }
  return crypto.subtle.importKey(
    'jwk',
    {
      kty: 'RSA',
      n: base64Url(unsignedBytes(rsa.modulus)),
      e: base64Url(unsignedBytes(rsa.publicExponent)),
      alg: 'RS256',
      ext: true,
    },
    SIGNING_ALGORITHM,
    true,
    ['verify'],
  );
}

/** The PEM is passphrase-protected (PKCS#8 EncryptedPrivateKeyInfo or legacy OpenSSL Proc-Type). */
export class EncryptedPemKeyError extends Error {
  constructor() {
    super(
      tr('La clave privada está cifrada. Exportala sin cifrar (por ejemplo: openssl pkey -in clave.key -out clave-sin-cifrar.key) y subí ese archivo; acá se vuelve a cifrar con tu frase.'),
    );
    this.name = 'EncryptedPemKeyError';
  }
}

/** PKCS#1 RSAPrivateKey DER → PKCS#8 PrivateKeyInfo { 0, rsaEncryption + NULL, OCTET STRING(pkcs1) }. */
export function wrapPkcs1(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const info = new asn1js.Sequence({
    value: [
      new asn1js.Integer({ value: 0 }),
      new asn1js.Sequence({
        value: [new asn1js.ObjectIdentifier({ value: OID_RSA_ENCRYPTION }), new asn1js.Null()],
      }),
      new asn1js.OctetString({ valueHex: bufferSource(pkcs1) }),
    ],
  });
  return new Uint8Array(info.toBER());
}

/**
 * The PKCS#8 bytes of an unencrypted PEM private key: `BEGIN PRIVATE KEY` as is, `BEGIN RSA PRIVATE KEY`
 * (PKCS#1, what `openssl genrsa` writes) wrapped into PKCS#8. The caller zeroes the result after use.
 */
export function pkcs8FromPem(pem: string): Uint8Array<ArrayBuffer> {
  const block = pemBlock(pem);
  if (
    block?.label === 'ENCRYPTED PRIVATE KEY' ||
    /Proc-Type:\s*4,\s*ENCRYPTED/i.test(block?.body ?? '')
  ) {
    throw new EncryptedPemKeyError();
  }
  if (block?.label === 'PRIVATE KEY') return fromBase64(block.body);
  if (block?.label === 'RSA PRIVATE KEY') {
    const pkcs1 = fromBase64(block.body);
    try {
      return wrapPkcs1(pkcs1);
    } finally {
      pkcs1.fill(0);
    }
  }
  throw new Error(
    tr('El archivo no es una clave privada en formato PEM (BEGIN PRIVATE KEY o BEGIN RSA PRIVATE KEY).'),
  );
}

async function pbkdf2AesKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  usage: KeyUsage,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase.normalize('NFC')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

/** Always a v2 (Argon2id) record, with a fresh salt and IV. */
export async function encryptPkcs8(pkcs8: Uint8Array, passphrase: string): Promise<EncryptedKeyV2> {
  const salt = crypto.getRandomValues(new Uint8Array(ARGON2ID.saltBytes));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await argon2idAesKey(passphrase, salt, 'encrypt');
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bufferSource(pkcs8));
  return {
    v: 2,
    kdf: 'Argon2id',
    m: ARGON2ID.m,
    t: ARGON2ID.t,
    p: ARGON2ID.p,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ct)),
  };
}

/** True for a v1 (PBKDF2) record: once it has been opened, encrypt the PKCS#8 again (v2) and save that instead. */
export function isLegacyKey(e: EncryptedKey): e is EncryptedKeyV1 {
  return e.v === 1;
}

/**
 * The record's AES-GCM decryption key. Only the exact v1 or v2 parameters are accepted, and they are checked before
 * any derivation, so a tampered record can neither lower the cost nor ask for gigabytes of memory.
 */
async function decryptionKey(e: EncryptedKey, passphrase: string): Promise<CryptoKey> {
  if (e.v === 1 && e.kdf === 'PBKDF2-SHA256' && e.iterations === PBKDF2_ITERATIONS) {
    return pbkdf2AesKey(passphrase, fromBase64(e.salt), 'decrypt');
  }
  if (
    e.v === 2 &&
    e.kdf === 'Argon2id' &&
    e.m === ARGON2ID.m &&
    e.t === ARGON2ID.t &&
    e.p === ARGON2ID.p
  ) {
    const salt = fromBase64(e.salt);
    if (salt.length === ARGON2ID.saltBytes) return argon2idAesKey(passphrase, salt, 'decrypt');
  }
  throw new Error(tr('Formato de clave cifrada no soportado'));
}

/**
 * Throws WrongPassphraseError when AES-GCM authentication fails (OperationError: wrong passphrase or
 * altered data); any other failure is rethrown as is.
 */
export async function decryptPkcs8(
  e: EncryptedKey,
  passphrase: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await decryptionKey(e, passphrase);
  const iv = fromBase64(e.iv);
  const ciphertext = fromBase64(e.ciphertext);
  let pt: ArrayBuffer;
  try {
    pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'OperationError') {
      throw new WrongPassphraseError();
    }
    throw err;
  }
  return new Uint8Array(pt);
}
