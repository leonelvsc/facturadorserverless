import { argon2id } from 'hash-wasm';
import { ARGON2ID, argon2idAesKey, argon2idBytes } from './argon2';
import { Argon2Reply, Argon2Request, computeArgon2id } from './argon2-core';
import { toHex } from './pem';

/**
 * The pinned vectors come from libargon2 (the RFC 9106 reference C code) through argon2-cffi 25.1.0
 * (argon2-cffi-bindings 26.2.0, Python 3.15). To reproduce them:
 *
 *   from argon2.low_level import ARGON2_VERSION, Type, core, ffi, hash_secret_raw
 *
 *   # OURS: m = 65536 KiB, t = 3, p = 4, 32 bytes, the UTF-8 passphrase and salt 00 01 … 0f
 *   hash_secret_raw('contraseña de prueba 123'.encode('utf-8'), bytes(range(16)), time_cost=3,
 *                   memory_cost=65536, parallelism=4, hash_len=32, type=Type.ID).hex()
 *   # → f8c02b504c8cba0f3c9655881e61e54bcebc911ea2d1312753d74018411ed0ff
 *
 *   # RFC 9106 §5.3: core(ctx, Type.ID.value) == 0 on ffi.new('argon2_context *', dict(
 *   #   out=<uint8_t[32]>, outlen=32, pwd=b'\x01' * 32, pwdlen=32, salt=b'\x02' * 16, saltlen=16,
 *   #   secret=b'\x03' * 8, secretlen=8, ad=b'\x04' * 12, adlen=12, t_cost=3, m_cost=32, lanes=4, threads=4,
 *   #   version=ARGON2_VERSION (0x13), allocate_cbk=ffi.NULL, free_cbk=ffi.NULL, flags=0))
 *   # → 0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659 (the RFC's own tag)
 *   # The same with ad=ffi.NULL, adlen=0 (hash-wasm has no X input):
 *   # → 0034de3c8a75efc1148100eaf5ba9b1ce6d50ba5cdf6ae4018c54a4fc03ac10d
 */
const PASSPHRASE = 'contraseña de prueba 123';
const SALT = Uint8Array.from({ length: 16 }, (_, i) => i);
const OURS = 'f8c02b504c8cba0f3c9655881e61e54bcebc911ea2d1312753d74018411ed0ff';

type Listener = (e: unknown) => void;
type Behaviour = 'answer' | 'error-event' | 'refuse' | 'silent' | 'post-throws';

/** A Worker that runs the worker's own derivation (computeArgon2id) in this thread, or fails the way it is told to. */
class FakeWorker {
  static made: FakeWorker[] = [];
  static behaviour: Behaviour = 'answer';
  readonly listeners = new Map<string, Listener[]>();
  terminated = false;
  received: Argon2Request | null = null;
  transferred = 0;
  sourceDetached = false;
  reply: Argon2Reply | null = null;
  errorEvent: Event | null = null;

  constructor(
    readonly url: string | URL,
    readonly options?: WorkerOptions,
  ) {
    FakeWorker.made.push(this);
  }

  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  postMessage(
    data: Argon2Request,
    transfer: Transferable[] | StructuredSerializeOptions = [],
  ): void {
    if (FakeWorker.behaviour === 'post-throws') {
      throw new DOMException('could not clone', 'DataCloneError');
    }
    const list = Array.isArray(transfer) ? transfer : (transfer.transfer ?? []);
    this.transferred = list.length;
    // What the real postMessage does: a structured clone, with the transferred buffers detached at the source.
    this.received = structuredClone(data, { transfer: list });
    this.sourceDetached = data.password.byteLength === 0;
    void (async () => {
      if (FakeWorker.behaviour === 'silent') return;
      if (FakeWorker.behaviour === 'error-event') {
        this.errorEvent = new Event('error', { cancelable: true });
        return this.emit('error', this.errorEvent);
      }
      const bytes = await computeArgon2id(this.received!);
      this.reply = FakeWorker.behaviour === 'answer' ? { ok: true, bytes } : { ok: false };
      this.emit('message', new MessageEvent('message', { data: this.reply }));
    })();
  }

  terminate(): void {
    this.terminated = true;
  }

  private emit(type: string, e: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

/** The one Spanish error for a device that cannot run Argon2id at all (the UI shows it as is). */
const DEVICE_ERROR =
  'Este dispositivo no pudo proteger la clave con la frase de acceso. Cerrá otras pestañas o apps y probá de nuevo.';

/** Every passphrase byte array argon2idBytes makes (TextEncoder.encode), to check each is zeroed or transferred. */
function recordEncodes(): Uint8Array[] {
  const made: Uint8Array[] = [];
  const encode = TextEncoder.prototype.encode;
  vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
    this: TextEncoder,
    s?: string,
  ) {
    const bytes = encode.call(this, s);
    made.push(bytes);
    return bytes;
  });
  return made;
}

/** hash-wasm cannot instantiate its WASM, as when 64 MiB cannot be allocated. */
function failWasm(): void {
  vi.spyOn(WebAssembly, 'instantiate').mockRejectedValue(
    new RangeError('Invalid typed array length: 67109888'),
  );
}

describe('argon2', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeWorker.made = [];
    FakeWorker.behaviour = 'answer';
  });

  it('uses RFC 9106 §4, second recommended option: m = 64 MiB, t = 3, p = 4, 16-byte salt, 32-byte output', () => {
    expect(ARGON2ID).toEqual({ m: 65536, t: 3, p: 4, saltBytes: 16, outBytes: 32 });
  });

  it('hash-wasm gives the RFC 9106 §5.3 Argon2id result for the RFC inputs it accepts', async () => {
    // RFC 9106 §5.3: P = 32 × 01, S = 16 × 02, K = 8 × 03, X = 12 × 04, m = 32 KiB, t = 3, p = 4, T = 32 bytes,
    // Tag = 0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659. hash-wasm 4.13.0 has no input for the
    // associated data X, so this is the same vector with X empty. Its value comes from libargon2 (argon2-cffi), which
    // reproduces the RFC tag above when X is given.
    const tag = await argon2id({
      password: new Uint8Array(32).fill(0x01),
      salt: new Uint8Array(16).fill(0x02),
      secret: new Uint8Array(8).fill(0x03),
      iterations: 3,
      parallelism: 4,
      memorySize: 32,
      hashLength: 32,
      outputType: 'binary',
    });
    expect(toHex(tag)).toBe('0034de3c8a75efc1148100eaf5ba9b1ce6d50ba5cdf6ae4018c54a4fc03ac10d');
  });

  it('derives the known answer for our parameters (libargon2), from the NFC form of the passphrase', async () => {
    expect(typeof Worker).toBe('undefined'); // here (Node) it runs on this thread
    expect(toHex(await argon2idBytes(PASSPHRASE, SALT))).toBe(OURS);
    // The same passphrase typed with a combining tilde (n + U+0303) is the same passphrase.
    expect(toHex(await argon2idBytes('contraseña de prueba 123', SALT))).toBe(OURS);
  });

  it('runs in a module worker: sends the passphrase bytes away, gets back only the 32 bytes, ends the worker', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const bytes = await argon2idBytes(PASSPHRASE, SALT);
    expect(toHex(bytes)).toBe(OURS);
    expect(FakeWorker.made).toHaveLength(1);
    const w = FakeWorker.made[0];
    expect(w.options).toEqual({ type: 'module' });
    expect(w.received).toMatchObject({ m: 65536, t: 3, p: 4, outBytes: 32 });
    expect(Array.from(w.received!.salt)).toEqual(Array.from(SALT));
    // The passphrase bytes are transferred (gone from this thread), and the worker zeroes them after use.
    expect(w.transferred).toBe(1);
    expect(w.sourceDetached).toBe(true);
    expect(Object.keys(w.reply!).sort()).toEqual(['bytes', 'ok']);
    expect(w.terminated).toBe(true);
  });

  it('runs on this thread when the worker cannot start', async () => {
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new DOMException('blocked', 'SecurityError');
        }
      },
    );
    expect(toHex(await argon2idBytes(PASSPHRASE, SALT))).toBe(OURS);
  });

  it('runs on this thread when the worker fails to load or answers with a failure', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    for (const behaviour of ['error-event', 'refuse'] as const) {
      FakeWorker.made = [];
      FakeWorker.behaviour = behaviour;
      expect(toHex(await argon2idBytes(PASSPHRASE, SALT))).toBe(OURS);
      expect(FakeWorker.made).toHaveLength(1);
      const w = FakeWorker.made[0];
      expect(w.terminated).toBe(true);
      // A load error is handled here, not reported as an uncaught error.
      if (behaviour === 'error-event') expect(w.errorEvent?.defaultPrevented).toBe(true);
    }
  });

  it('imports the 32 bytes at once as a non-extractable AES-GCM 256 key and zeroes them', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const key = await argon2idAesKey(PASSPHRASE, SALT, 'decrypt');
    expect(key.type).toBe('secret');
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toEqual({ name: 'AES-GCM', length: 256 });
    expect(key.usages).toEqual(['decrypt']);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    expect(importKey).toHaveBeenCalledTimes(1);
    const [format, raw, , extractable] = importKey.mock.calls[0];
    expect(format).toBe('raw');
    expect(extractable).toBe(false);
    expect((raw as Uint8Array).length).toBe(32);
    expect(Array.from(raw as Uint8Array).every((b) => b === 0)).toBe(true);
  });

  it('zeroes the worker’s bytes too once the key is imported', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    await argon2idAesKey(PASSPHRASE, SALT, 'encrypt');
    const reply = FakeWorker.made[0].reply;
    expect(reply?.ok).toBe(true);
    // The fake hands over its own array, as a transfer would: the caller must have zeroed it.
    expect(Array.from((reply as { bytes: Uint8Array }).bytes).every((b) => b === 0)).toBe(true);
  });
  it('falls back to this thread when the worker does not answer within 30 s, and ends the worker', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', FakeWorker);
    FakeWorker.behaviour = 'silent';
    const result = argon2idBytes(PASSPHRASE, SALT);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(FakeWorker.made[0].terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWorker.made[0].terminated).toBe(true);
    vi.useRealTimers();
    expect(toHex(await result)).toBe(OURS);
  });

  it('zeroes or transfers every passphrase byte array it makes, whatever happens to the worker', async () => {
    const throwing = class {
      constructor() {
        throw new DOMException('blocked', 'SecurityError');
      }
    };
    for (const behaviour of [
      'constructor-throws',
      'answer',
      'error-event',
      'refuse',
      'post-throws',
    ] as const) {
      const made = recordEncodes();
      if (behaviour === 'constructor-throws') vi.stubGlobal('Worker', throwing);
      else {
        vi.stubGlobal('Worker', FakeWorker);
        FakeWorker.behaviour = behaviour;
      }
      expect(toHex(await argon2idBytes(PASSPHRASE, SALT))).toBe(OURS);
      expect(made.length, behaviour).toBeGreaterThan(0);
      // A transferred array is detached (byteLength 0); every other one must be all zeros.
      for (const bytes of made) {
        expect(bytes.byteLength === 0 || Array.from(bytes).every((b) => b === 0), behaviour).toBe(
          true,
        );
      }
      // The passphrase bytes are only built once the worker exists: no copy is made for a worker that never started.
      if (behaviour === 'constructor-throws') expect(made).toHaveLength(1);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('zeroes the passphrase bytes when the code for this thread cannot be loaded (a chunk that fails to download)', async () => {
    // A fresh module graph whose argon2-core fails to load (its hash-wasm import throws), as a lazy chunk does offline.
    // The runner mocks bare specifiers only, so the failure comes through argon2-core's own import.
    vi.resetModules();
    vi.doMock('hash-wasm', () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    try {
      const fresh = await import('./argon2');
      const made = recordEncodes();
      const err = await fresh.argon2idBytes(PASSPHRASE, SALT).catch((e: unknown) => e);
      expect((err as Error).name).toBe('KeyDerivationError');
      expect((err as Error).message).toBe(DEVICE_ERROR);
      expect(made).toHaveLength(1);
      expect(Array.from(made[0]).every((b) => b === 0)).toBe(true);
    } finally {
      vi.doUnmock('hash-wasm');
      vi.resetModules();
    }
  });

  it('throws one Spanish error when Argon2id cannot run on this thread either (no worker)', async () => {
    failWasm();
    const err = await argon2idBytes(PASSPHRASE, SALT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('KeyDerivationError');
    expect((err as Error).message).toBe(DEVICE_ERROR);
  });

  it('throws the same Spanish error when the worker fails and so does this thread', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    FakeWorker.behaviour = 'error-event';
    failWasm();
    await expect(argon2idAesKey(PASSPHRASE, SALT, 'decrypt')).rejects.toThrow(DEVICE_ERROR);
  });
});
