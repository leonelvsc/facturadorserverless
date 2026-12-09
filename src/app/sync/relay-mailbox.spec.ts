import { relayRefusalMessage, relaySigningInput, RelaySigner } from '../afip/relay-signature';
import { createSelfSignedCertificate } from '../crypto/certificates';
import { generateExtractableKeyPair, SIGNING_ALGORITHM } from '../crypto/keys';
import { fromBase64 } from '../crypto/pem';
import { RELAY_MAILBOX_TIMEOUT_MS, RelayMailbox, SyncTransportError } from './relay-mailbox';
import { transportErrorFor } from './signed-fetch';
import { OutgoingBundle } from './sync-types';
import { HISTORY_EXPIRED } from './transport-error';

const CUIT = '20111111112';
const NOW = new Date(Date.UTC(2027, 0, 1));
const PATH = `/api/sync/homo/${CUIT}/bundles`;
const bundle: OutgoingBundle = { registerId: 'r1', fromSeq: 1, toSeq: 2, iv: 'aXY=', ct: 'Y3Q=' };

interface Call {
  url: string;
  init: RequestInit;
}

async function setup(respond: (c: Call) => Response | Promise<Response>, withSigner = true) {
  const pair = await generateExtractableKeyPair();
  const certificatePem = await createSelfSignedCertificate(pair, { cuit: CUIT, razonSocial: 'Prueba SA', alias: 'facturador' });
  const signer: RelaySigner = { privateKey: pair.privateKey, certificatePem };
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const c = { url, init };
    calls.push(c);
    return respond(c);
  }) as unknown as typeof fetch;
  const mailbox = new RelayMailbox({ env: 'homo', cuit: CUIT, signer: async () => (withSigner ? signer : null), fetchFn, clock: () => NOW });
  return { mailbox, calls, publicKey: pair.publicKey };
}

async function verifies(publicKey: CryptoKey, init: RequestInit, action: string, body: string): Promise<boolean> {
  const h = init.headers as Record<string, string>;
  const input = new TextEncoder().encode(await relaySigningInput('sync-homo', action, h['X-Relay-Time'], body));
  return crypto.subtle.verify(SIGNING_ALGORITHM, publicKey, fromBase64(h['X-Relay-Signature']), input);
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

async function failure(p: Promise<unknown>): Promise<{ kind: string; message: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof SyncTransportError) return { kind: e.kind, message: e.message };
    throw e;
  }
}

describe('RelayMailbox', () => {
  it('push POSTs the signed JSON body', async () => {
    const { mailbox, calls, publicKey } = await setup(() => json({ id: 'r1-1-2' }, 201));
    await mailbox.push(bundle);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(PATH);
    expect(calls[0].init.method).toBe('POST');
    const h = calls[0].init.headers as Record<string, string>;
    expect(h['Content-Type']).toBe('application/json');
    expect(h['X-Relay-Time']).toBe(String(NOW.getTime()));
    expect(calls[0].init.body).toBe(JSON.stringify(bundle));
    expect(await verifies(publicKey, calls[0].init, `POST ${PATH}`, JSON.stringify(bundle))).toBe(true);
  });

  it('pull GETs with after then limit, signed over the path with the query and an empty body', async () => {
    const page = { bundles: [{ ...bundle, id: 'r1-1-2', at: '2026-12-06T10:00:00.000Z' }], cursor: 'c2', more: false };
    const { mailbox, calls, publicKey } = await setup(() => json(page));
    expect(await mailbox.pull('c1', 10)).toEqual(page);
    expect(calls[0].url).toBe(`${PATH}?after=c1&limit=10`);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.body).toBeUndefined();
    expect(await verifies(publicKey, calls[0].init, `GET ${PATH}?after=c1&limit=10`, '')).toBe(true);
  });

  it('pull with overlap sends after, then limit, then overlap=1, and signs that query', async () => {
    const { mailbox, calls, publicKey } = await setup(() => json({ bundles: [], cursor: 'c1', more: false }));
    await mailbox.pull('c1', 10, { overlap: true });
    expect(calls[0].url).toBe(`${PATH}?after=c1&limit=10&overlap=1`);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.body).toBeUndefined();
    expect(await verifies(publicKey, calls[0].init, `GET ${PATH}?after=c1&limit=10&overlap=1`, '')).toBe(true);
    // Signed over the query as sent: the same request without overlap=1 does not verify.
    expect(await verifies(publicKey, calls[0].init, `GET ${PATH}?after=c1&limit=10`, '')).toBe(false);

    await mailbox.pull('c1', undefined, { overlap: true });
    await mailbox.pull('c1', 10, { overlap: false });
    await mailbox.pull('c1', 10, {});
    expect(calls.slice(1).map((c) => c.url)).toEqual([`${PATH}?after=c1&overlap=1`, `${PATH}?after=c1&limit=10`, `${PATH}?after=c1&limit=10`]);
  });

  it('410 with X-Relay-Error cursor_expired is a cursor_expired error with HISTORY_EXPIRED', async () => {
    const expired = await setup(() => new Response('{"error":"cursor_expired"}', { status: 410, headers: { 'X-Relay-Error': 'cursor_expired' } }));
    expect(await failure(expired.mailbox.pull('c1', undefined, { overlap: true }))).toEqual({ kind: 'cursor_expired', message: HISTORY_EXPIRED });
    expect(HISTORY_EXPIRED).toBe('Faltan cambios de más de 180 días: abrí otra caja del grupo para completar la sincronización.');
    // A 410 without the header is not the mailbox's answer (a proxy, say): an HTTP error.
    const bare = await setup(() => new Response('', { status: 410 }));
    expect(await failure(bare.mailbox.pull('c1'))).toEqual({ kind: 'http', message: 'El servidor de sincronización respondió con el error 410.' });
  });

  it('404, 409 and 429 map to not_found, conflict and rate_limited', async () => {
    const cases: [number, string, string][] = [
      [404, 'not_found', 'not_found'],
      [409, 'room_full', 'conflict'],
      [429, 'rate_limited', 'rate_limited'],
    ];
    for (const [status, code, kind] of cases) {
      const m = await setup(() => json({ error: code }, status));
      const f = await failure(m.mailbox.pull(null));
      expect(f?.kind).toBe(kind);
      // A fixed Spanish sentence, never the server's code.
      expect(f?.message).toMatch(/^[A-ZÁÉÍÓÚ][^]*\.$/);
      expect(f?.message).not.toContain(code);
    }
  });

  it('pull omits after when null and limit when not given', async () => {
    const { mailbox, calls } = await setup(() => json({ bundles: [], cursor: null, more: false }));
    await mailbox.pull(null);
    await mailbox.pull(null, 5);
    await mailbox.pull('x y');
    expect(calls.map((c) => c.url)).toEqual([PATH, `${PATH}?limit=5`, `${PATH}?after=x%20y`]);
  });

  it('without a certificate nothing is sent', async () => {
    const { mailbox, calls } = await setup(() => json({}), false);
    expect((await failure(mailbox.push(bundle)))?.kind).toBe('no_certificate');
    expect((await failure(mailbox.pull(null)))?.kind).toBe('no_certificate');
    expect(calls.length).toBe(0);
  });

  it('maps a refusal, a network error, an HTTP error and a malformed answer', async () => {
    const refused = await setup(() => new Response('', { status: 401, headers: { 'X-Relay-Error': 'cuit_mismatch' } }));
    expect(await failure(refused.mailbox.pull(null))).toEqual({ kind: 'refused', message: relayRefusalMessage('cuit_mismatch') });

    const net = await setup(() => Promise.reject(new TypeError('fallo')));
    expect((await failure(net.mailbox.push(bundle)))?.kind).toBe('network');

    const http = await setup(() => new Response('boom', { status: 500 }));
    expect((await failure(http.mailbox.push(bundle)))?.kind).toBe('http');
    expect((await failure(http.mailbox.pull(null)))?.kind).toBe('http');
    // 413: the bundle is over the server's limit (the engine splits it).
    const large = await setup(() => new Response('{"error":"payload_too_large"}', { status: 413 }));
    const tooLarge = await failure(large.mailbox.push(bundle));
    expect(tooLarge?.kind).toBe('too_large');
    expect(tooLarge?.message).toMatch(/^[A-ZÁÉÍÓÚ].*grande/);

    const malformed = [{ nope: 1 }, { bundles: [{ id: 'x' }], cursor: null, more: false }, { bundles: [], cursor: 5, more: false }, { bundles: [], cursor: null, more: 'si' }];
    for (const bad of malformed) {
      const m = await setup(() => json(bad));
      expect((await failure(m.mailbox.pull(null)))?.kind).toBe('bad_response');
    }
    const notJson = await setup(() => new Response('<html>', { status: 200 }));
    expect((await failure(notJson.mailbox.pull(null)))?.kind).toBe('bad_response');
  });

  it("a network failure carries a fixed Spanish message, never the browser's raw text", async () => {
    const net = await setup(() => Promise.reject(new TypeError('Failed to fetch')));
    const f = await failure(net.mailbox.pull(null));
    expect(f?.kind).toBe('network');
    expect(f?.message).not.toContain('Failed to fetch');
    expect(f?.message).toMatch(/^No se pudo conectar con el servidor de sincronización/);
    const broken = { ok: true, status: 200, headers: new Headers(), text: () => Promise.reject(new TypeError('network error')) };
    const body = await setup(() => broken as unknown as Response);
    expect(await failure(body.mailbox.pull(null))).toEqual(f);
  });

  it('every request carries a 20 s timeout signal', async () => {
    const { mailbox, calls } = await setup(() => json({ bundles: [], cursor: null, more: false }));
    await mailbox.pull(null);
    await mailbox.push(bundle);
    for (const c of calls) {
      expect(c.init.signal).toBeInstanceOf(AbortSignal);
      expect(c.init.signal?.aborted).toBe(false);
    }
    expect(RELAY_MAILBOX_TIMEOUT_MS).toBe(20_000);
  });

  it('a server that does not answer in time is a network error with a fixed Spanish message', async () => {
    const pair = await generateExtractableKeyPair();
    const certificatePem = await createSelfSignedCertificate(pair, { cuit: CUIT, razonSocial: 'Prueba SA', alias: 'facturador' });
    // Never answers, and ignores the signal: the mailbox must give up on its own.
    const fetchFn = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const mailbox = new RelayMailbox({
      env: 'homo',
      cuit: CUIT,
      signer: async () => ({ privateKey: pair.privateKey, certificatePem }),
      fetchFn,
      clock: () => NOW,
      timeoutMs: 30,
    });
    const f = await failure(mailbox.pull(null));
    expect(f?.kind).toBe('network');
    expect(f?.message).toMatch(/^El servidor de sincronización tardó demasiado en responder/);

    // The same when the answer starts but its body never finishes.
    const stalled = { ok: true, status: 200, headers: new Headers(), text: () => new Promise<string>(() => undefined) };
    const slowBody = new RelayMailbox({
      env: 'homo',
      cuit: CUIT,
      signer: async () => ({ privateKey: pair.privateKey, certificatePem }),
      fetchFn: (async () => stalled) as unknown as typeof fetch,
      clock: () => NOW,
      timeoutMs: 30,
    });
    expect(await failure(slowBody.pull(null))).toEqual(f);
  });

  it('a 401 without X-Relay-Error (Cloud Run IAM, not the gate) is an HTTP error', async () => {
    const iam = await setup(() => new Response('Unauthorized', { status: 401 }));
    expect(await failure(iam.mailbox.pull(null))).toEqual({
      kind: 'http',
      message: 'El servidor de sincronización respondió con el error 401.',
    });
  });

  it('a local signing failure has its own kind and sends nothing', async () => {
    const pair = await generateExtractableKeyPair();
    const certificatePem = await createSelfSignedCertificate(pair, { cuit: CUIT, razonSocial: 'Prueba SA', alias: 'facturador' });
    const calls: unknown[] = [];
    const fetchFn = (async (...a: unknown[]) => {
      calls.push(a);
      return json({});
    }) as unknown as typeof fetch;
    // A public key cannot sign: WebCrypto rejects, as it would for a key the browser can no longer use.
    const mailbox = new RelayMailbox({
      env: 'homo',
      cuit: CUIT,
      signer: async () => ({ privateKey: pair.publicKey, certificatePem }),
      fetchFn,
      clock: () => NOW,
    });
    const f = await failure(mailbox.push(bundle));
    expect(f?.kind).toBe('sign_failed');
    expect(f?.message).toMatch(/^No se pudo firmar el pedido/);
    expect(calls.length).toBe(0);
  });
});

describe('transportErrorFor', () => {
  const res = (status: number, headers: Record<string, string> = {}) => new Response(status === 204 ? null : '{}', { status, headers });
  const of = (r: Response) => {
    const e = transportErrorFor(r);
    return e === null ? null : { kind: e.kind, message: e.message };
  };

  it('maps every status the function answers to a kind with a fixed Spanish message, and an OK answer to null', () => {
    expect(of(res(200))).toBeNull();
    expect(of(res(201))).toBeNull();
    expect(of(res(401, { 'X-Relay-Error': 'clock_skew' }))).toEqual({ kind: 'refused', message: relayRefusalMessage('clock_skew') });
    expect(of(res(401))?.kind).toBe('http');
    expect(of(res(410, { 'X-Relay-Error': 'cursor_expired' }))).toEqual({ kind: 'cursor_expired', message: HISTORY_EXPIRED });
    expect(of(res(410, { 'X-Relay-Error': 'something_else' }))?.kind).toBe('http');
    expect(of(res(404))?.kind).toBe('not_found');
    expect(of(res(409))?.kind).toBe('conflict');
    expect(of(res(413))?.kind).toBe('too_large');
    expect(of(res(429))?.kind).toBe('rate_limited');
    expect(of(res(500))).toEqual({ kind: 'http', message: 'El servidor de sincronización respondió con el error 500.' });
    expect(of(res(400))?.kind).toBe('http');
    expect(transportErrorFor(res(404))).toBeInstanceOf(SyncTransportError);
  });
});
