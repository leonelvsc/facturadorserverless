import type { EncryptedKey } from './keys';
import { bufferSource, toBase64 } from './pem';

/** A v1 record: what the PBKDF2 code wrote before Argon2id. */
export type LegacyV1Key = Extract<EncryptedKey, { v: 1 }>;

/**
 * Tests: a v1 record exactly as the previous encryptPkcs8 wrote it (PBKDF2-SHA256, 600,000 iterations, 16-byte salt,
 * AES-GCM 256 with a 12-byte IV), so the migration can be tested against real v1 data.
 */
export async function encryptPkcs8V1(pkcs8: Uint8Array, passphrase: string): Promise<LegacyV1Key> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase.normalize('NFC')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bufferSource(pkcs8));
  return {
    v: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: 600000,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ct)),
  };
}
