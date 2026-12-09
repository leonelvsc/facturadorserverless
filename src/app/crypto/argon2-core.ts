import { argon2id } from 'hash-wasm';

/** What the page sends the Argon2id worker: the NFC UTF-8 passphrase bytes (transferred), the salt and the cost. */
export interface Argon2Request {
  password: Uint8Array<ArrayBuffer>;
  salt: Uint8Array<ArrayBuffer>;
  m: number;
  t: number;
  p: number;
  outBytes: number;
}

/** The worker's answer: only the derived bytes (transferred), or a failure without details. */
export type Argon2Reply = { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false };

/**
 * Argon2id (RFC 9106, version 0x13) with hash-wasm, on the calling thread. Shared by the worker and the main-thread
 * fallback. It zeroes nothing: the caller owns the request and the result.
 */
export async function computeArgon2id(r: Argon2Request): Promise<Uint8Array<ArrayBuffer>> {
  const out = await argon2id({
    password: r.password,
    salt: r.salt,
    iterations: r.t,
    parallelism: r.p,
    memorySize: r.m,
    hashLength: r.outBytes,
    outputType: 'binary',
  });
  if (out.buffer instanceof ArrayBuffer) return out as Uint8Array<ArrayBuffer>;
  const copy = new Uint8Array(out);
  out.fill(0);
  return copy;
}
