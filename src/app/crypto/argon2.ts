import { tr } from '../core/i18n/tr';
import type { Argon2Reply, Argon2Request } from './argon2-core';

/**
 * RFC 9106 §4, second recommended option: Argon2id, m = 65536 KiB (64 MiB), t = 3 passes, p = 4 lanes, 16-byte salt,
 * 32-byte output. The only parameters a v2 encrypted key may carry.
 */
export const ARGON2ID = { m: 65536, t: 3, p: 4, saltBytes: 16, outBytes: 32 } as const;

/** How long the worker may take before it is ended and the derivation runs on this thread instead. */
export const ARGON2_WORKER_TIMEOUT_MS = 30_000;

/**
 * Argon2id could not run on this device, neither in the worker nor on this thread (most often: 64 MiB could not be
 * allocated). One plain Spanish sentence instead of whatever the browser threw.
 */
export class KeyDerivationError extends Error {
  constructor() {
    super(
      tr('Este dispositivo no pudo proteger la clave con la frase de acceso. Cerrá otras pestañas o apps y probá de nuevo.'),
    );
    this.name = 'KeyDerivationError';
  }
}

/** Fresh request: the passphrase bytes are new each time, because the worker path transfers them away. */
function request(passphrase: string, salt: Uint8Array): Argon2Request {
  return {
    password: new TextEncoder().encode(passphrase.normalize('NFC')),
    salt: new Uint8Array(salt),
    m: ARGON2ID.m,
    t: ARGON2ID.t,
    p: ARGON2ID.p,
    outBytes: ARGON2ID.outBytes,
  };
}

/**
 * One module worker per derivation, ended as soon as it answers, fails or takes longer than ARGON2_WORKER_TIMEOUT_MS.
 * Rejects in all those cases. The passphrase bytes are built only once the worker exists, and are transferred to it
 * (or zeroed here if sending them fails).
 */
function inWorker(passphrase: string, salt: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./argon2.worker', import.meta.url), { type: 'module' });
    const req = request(passphrase, salt);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      settled = true;
      clearTimeout(timer);
      worker.terminate();
    };
    const fail = () => {
      if (settled) return;
      end();
      reject(new Error(tr('El cálculo de la clave en segundo plano falló')));
    };
    worker.addEventListener('message', (e: MessageEvent<Argon2Reply>) => {
      const reply = e.data;
      if (settled || !reply.ok || !(reply.bytes instanceof Uint8Array)) {
        if (reply.ok && reply.bytes instanceof Uint8Array) reply.bytes.fill(0);
        return fail();
      }
      // Any other length would import as AES-128 or AES-192, or not at all.
      if (reply.bytes.length !== ARGON2ID.outBytes) {
        reply.bytes.fill(0);
        return fail();
      }
      end();
      resolve(reply.bytes);
    });
    worker.addEventListener('error', (e: Event) => {
      e.preventDefault(); // handled: the derivation runs on this thread instead
      fail();
    });
    worker.addEventListener('messageerror', fail);
    timer = setTimeout(fail, ARGON2_WORKER_TIMEOUT_MS);
    try {
      worker.postMessage(req, [req.password.buffer]);
    } catch {
      // Not sent, so not transferred; fill() would throw on a detached array.
      if (req.password.byteLength > 0) req.password.fill(0);
      fail();
    }
  });
}

/** The passphrase bytes are zeroed whatever happens, a chunk of argon2-core that fails to load included. */
async function onThisThread(req: Argon2Request): Promise<Uint8Array<ArrayBuffer>> {
  try {
    // Loaded only when needed: normally hash-wasm runs in the worker's own bundle.
    const { computeArgon2id } = await import('./argon2-core');
    return await computeArgon2id(req);
  } finally {
    req.password.fill(0);
  }
}

/**
 * The 32 Argon2id bytes of the passphrase (NFC, UTF-8) and salt, with the ARGON2ID parameters. They are computed in a
 * module worker so the page stays responsive, or on this thread when the worker cannot start, fails or takes too long.
 * Only called when a passphrase is entered (unlock or encrypt). Throws KeyDerivationError when neither can run it.
 * The caller zeroes the result; prefer argon2idAesKey.
 */
export async function argon2idBytes(
  passphrase: string,
  salt: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof Worker !== 'undefined') {
    try {
      return await inWorker(passphrase, salt);
    } catch {
      // The worker could not start, failed or took too long: the same derivation runs here.
    }
  }
  try {
    return await onThisThread(request(passphrase, salt));
  } catch {
    // Out of memory, no WebAssembly, or the code could not be loaded: the browser's error is not for the screen.
    throw new KeyDerivationError();
  }
}

/**
 * The passphrase's AES-GCM 256 key for one usage: the Argon2id bytes are imported at once as a non-extractable
 * CryptoKey and zeroed right after. Never log the passphrase, the bytes or the key.
 */
export async function argon2idAesKey(
  passphrase: string,
  salt: Uint8Array,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const bytes = await argon2idBytes(passphrase, salt);
  try {
    return await crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [usage]);
  } finally {
    bytes.fill(0);
  }
}
