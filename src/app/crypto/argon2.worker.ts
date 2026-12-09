/// <reference lib="webworker" />
import { Argon2Reply, Argon2Request, computeArgon2id } from './argon2-core';

// One derivation per worker: the page terminates it as soon as it answers, which also frees the 64 MiB.
addEventListener('message', (e: MessageEvent<Argon2Request>) => void answer(e.data));

async function answer(req: Argon2Request): Promise<void> {
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    bytes = await computeArgon2id(req);
    postMessage({ ok: true, bytes } satisfies Argon2Reply, { transfer: [bytes.buffer] });
  } catch {
    // The derivation failed, or its result could not be sent: the page derives on its own thread instead.
    postMessage({ ok: false } satisfies Argon2Reply);
  } finally {
    req.password.fill(0);
    // Once transferred the array is detached (byteLength 0), and fill() on it would throw.
    if (bytes && bytes.byteLength > 0) bytes.fill(0);
  }
}
