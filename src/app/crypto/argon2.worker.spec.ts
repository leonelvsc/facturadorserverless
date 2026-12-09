import type { argon2id as Argon2id } from 'hash-wasm';
import type { Argon2Reply, Argon2Request } from './argon2-core';

const argon2id = vi.fn<typeof Argon2id>();
/** The worker module's own 'message' listener, captured when the module is loaded (see beforeEach). */
let onMessage: (e: MessageEvent<Argon2Request>) => void;

type Posted = { reply: Argon2Reply; options: unknown };

function request(): Argon2Request {
  return {
    password: new TextEncoder().encode('frase de prueba 456'),
    salt: Uint8Array.from({ length: 16 }, (_, i) => i),
    m: 65536,
    t: 3,
    p: 4,
    outBytes: 32,
  };
}

/** Sends one request to the worker's listener and returns what it posted back once it has answered. */
async function ask(
  req: Argon2Request,
  post: (reply: Argon2Reply, options: unknown) => void = () => undefined,
): Promise<Posted[]> {
  const posted: Posted[] = [];
  vi.stubGlobal('postMessage', (reply: Argon2Reply, options?: StructuredSerializeOptions) => {
    post(reply, options);
    // What the real postMessage does: the page gets a structured clone, and transferred buffers are detached here.
    posted.push({ reply: structuredClone(reply, { transfer: options?.transfer ?? [] }), options });
  });
  onMessage(new MessageEvent('message', { data: req }));
  await vi.waitFor(() => {
    if (!posted.length) throw new Error('no answer yet');
  });
  // Let the worker's finally (zeroing) run.
  await new Promise((r) => setTimeout(r));
  return posted;
}

describe('argon2.worker', () => {
  beforeEach(async () => {
    // The runner does not isolate test files (isolate: false): another file in this worker may already have loaded
    // the real hash-wasm, and a hoisted vi.mock would not replace it. A fresh module graph with the mock registered
    // first makes this file independent of the order.
    vi.resetModules();
    vi.doMock('hash-wasm', () => ({ argon2id }));
    // Load the worker module itself, keeping its 'message' listener here instead of on this shared global scope.
    vi.stubGlobal('addEventListener', (type: string, listener: typeof onMessage) => {
      if (type === 'message') onMessage = listener;
    });
    await import('./argon2.worker');
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(argon2id).mockReset();
  });

  afterAll(() => {
    // Later files in this worker get the real hash-wasm again.
    vi.doUnmock('hash-wasm');
    vi.resetModules();
  });

  it('derives with exactly the request, transfers a 32-byte reply and zeroes the passphrase bytes', async () => {
    const out = new Uint8Array(32).fill(7);
    vi.mocked(argon2id).mockResolvedValueOnce(out);
    const req = request();
    const posted = await ask(req);
    expect(vi.mocked(argon2id)).toHaveBeenCalledWith({
      password: req.password,
      salt: req.salt,
      iterations: 3,
      parallelism: 4,
      memorySize: 65536,
      hashLength: 32,
      outputType: 'binary',
    });
    expect(posted).toHaveLength(1);
    const [{ reply, options }] = posted;
    expect(Object.keys(reply).sort()).toEqual(['bytes', 'ok']);
    expect(reply.ok).toBe(true);
    expect(Array.from((reply as { bytes: Uint8Array }).bytes)).toEqual(Array(32).fill(7));
    expect((options as StructuredSerializeOptions).transfer).toHaveLength(1);
    // Transferred: the worker no longer holds the bytes (and zeroing a detached array must not throw).
    expect(out.byteLength).toBe(0);
    expect(Array.from(req.password).every((b) => b === 0)).toBe(true);
  });

  it('answers { ok: false } without details when the derivation fails, and zeroes the passphrase bytes', async () => {
    vi.mocked(argon2id).mockRejectedValueOnce(
      new RangeError('Invalid typed array length: 67109888'),
    );
    const req = request();
    const posted = await ask(req);
    expect(posted).toEqual([{ reply: { ok: false }, options: undefined }]);
    expect(Array.from(req.password).every((b) => b === 0)).toBe(true);
  });

  it('still answers { ok: false } when sending the result throws, and zeroes the result', async () => {
    const out = new Uint8Array(32).fill(9);
    vi.mocked(argon2id).mockResolvedValueOnce(out);
    const req = request();
    const posted = await ask(req, (reply) => {
      if (reply.ok) throw new DOMException('could not clone', 'DataCloneError');
    });
    expect(posted.map((p) => p.reply)).toEqual([{ ok: false }]);
    expect(Array.from(out).every((b) => b === 0)).toBe(true);
    expect(Array.from(req.password).every((b) => b === 0)).toBe(true);
  });
});
