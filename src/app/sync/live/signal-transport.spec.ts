import { relayRefusalMessage, relaySigningInput, type RelaySigner } from '../../afip/relay-signature';
import { createSelfSignedCertificate } from '../../crypto/certificates';
import { generateExtractableKeyPair, SIGNING_ALGORITHM } from '../../crypto/keys';
import { fromBase64 } from '../../crypto/pem';
import { RELAY_REQUEST_TIMEOUT_MS } from '../signed-fetch';
import { NOT_FOUND, ROOM_NOT_FOUND, SyncTransportError } from '../transport-error';
import { JoinerRoom, MemberRoom, type OutgoingSignal, RelaySignals, type RoomPage, type SignalPage } from './signal-transport';

const CUIT = '20111111112';
const NOW = new Date(Date.UTC(2027, 0, 1));
const A = '6f1c1b8e-0000-4000-8000-00000000000a';
const B = '6f1c1b8e-0000-4000-8000-00000000000b';
const ROOM = 'WXucDINy7ox16TFeYiJ6IwfovJDh5A3gWFkwZVhcOMs';
const IV = 'AAAAAAAAAAAAAAAA';
const CT = 'Y3Q=';
const CURSOR = '1798761600.0.AbCdEfGhIjKlMnOpQrSt';

interface Call {
  url: string;
  init: RequestInit;
}

/** One certificate for the whole file: generating an RSA key per test only slows it down. */
let certificate: Promise<{ signer: RelaySigner; publicKey: CryptoKey }> | null = null;
function testCertificate(): Promise<{ signer: RelaySigner; publicKey: CryptoKey }> {
  certificate ??= (async () => {
    const pair = await generateExtractableKeyPair();
    const certificatePem = await createSelfSignedCertificate(pair, { cuit: CUIT, razonSocial: 'Prueba SA', alias: 'facturador' });
    return { signer: { privateKey: pair.privateKey, certificatePem }, publicKey: pair.publicKey };
  })();
  return certificate;
}

async function setup(respond: (c: Call) => Response | Promise<Response>) {
  const { signer, publicKey } = await testCertificate();
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const c = { url, init };
    calls.push(c);
    return respond(c);
  }) as unknown as typeof fetch;
  return { calls, fetchFn, signer: async () => signer, publicKey };
}

async function verifies(publicKey: CryptoKey, init: RequestInit, target: string, action: string, body: string): Promise<boolean> {
  const h = init.headers as Record<string, string>;
  const input = new TextEncoder().encode(await relaySigningInput(target, action, h['X-Relay-Time'], body));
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

const signalPage: SignalPage = {
  signals: [
    { id: 'AbCdEfGhIjKlMnOpQrSt', from: B, to: null, kind: 'hello', iv: IV, ct: CT, at: '2027-01-01T00:00:00.000Z' },
    { id: 'BbCdEfGhIjKlMnOpQrSt', from: B, to: A, kind: 'offer', iv: IV, ct: CT, at: '2027-01-01T00:00:01.000Z' },
  ],
  cursor: CURSOR,
  more: false,
  now: '2027-01-01T00:00:05.000Z',
};

const roomPage: RoomPage = {
  signals: [{ id: 'AbCdEfGhIjKlMnOpQrSt', side: 'joiner', kind: 'offer', iv: IV, ct: CT, at: '2027-01-01T00:00:00.000Z' }],
  cursor: CURSOR,
  more: false,
};

describe('signal transports', () => {
  it('RelaySignals POSTs the signal and GETs ?for=…&after=…, signed over sync-<env>', async () => {
    const { calls, fetchFn, signer, publicKey } = await setup((c) => (c.init.method === 'POST' ? json({ id: 'x' }, 201) : json(signalPage)));
    const signals = new RelaySignals({ env: 'homo', cuit: CUIT, signer, fetchFn, clock: () => NOW });
    const path = `/api/sync/homo/${CUIT}/signals`;

    const offer: OutgoingSignal = { from: A, to: B, kind: 'offer', iv: IV, ct: CT };
    await signals.send(offer);
    const body = JSON.stringify({ from: A, to: B, kind: 'offer', iv: IV, ct: CT });
    expect(calls[0].url).toBe(path);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe(body);
    const h = calls[0].init.headers as Record<string, string>;
    expect(h['Content-Type']).toBe('application/json');
    expect(h['X-Relay-Time']).toBe(String(NOW.getTime()));
    expect(await verifies(publicKey, calls[0].init, 'sync-homo', `POST ${path}`, body)).toBe(true);
    // A hello to every register keeps `to: null` in the body (the function needs it present).
    await signals.send({ from: A, to: null, kind: 'hello', iv: IV, ct: CT });
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ from: A, to: null, kind: 'hello', iv: IV, ct: CT });

    expect(await signals.poll(A, null)).toEqual(signalPage);
    expect(calls[2].url).toBe(`${path}?for=${A}`);
    expect(calls[2].init.method).toBe('GET');
    expect(calls[2].init.body).toBeUndefined();
    expect(await verifies(publicKey, calls[2].init, 'sync-homo', `GET ${path}?for=${A}`, '')).toBe(true);
    await signals.poll(A, CURSOR);
    expect(calls[3].url).toBe(`${path}?for=${A}&after=${CURSOR}`);
    expect(await verifies(publicKey, calls[3].init, 'sync-homo', `GET ${path}?for=${A}&after=${CURSOR}`, '')).toBe(true);

    const prod = await setup(() => json({ id: 'x' }, 201));
    await new RelaySignals({ env: 'prod', cuit: CUIT, signer: prod.signer, fetchFn: prod.fetchFn, clock: () => NOW }).send(offer);
    expect(prod.calls[0].url).toBe(`/api/sync/prod/${CUIT}/signals`);
    expect(await verifies(prod.publicKey, prod.calls[0].init, 'sync-prod', `POST /api/sync/prod/${CUIT}/signals`, body)).toBe(true);
    expect(await verifies(prod.publicKey, prod.calls[0].init, 'sync-homo', `POST /api/sync/prod/${CUIT}/signals`, body)).toBe(false);
  });

  it("RelaySignals gives the server's time of the page (now), or null when the answer has none or it is not a time", async () => {
    const { signals: _signals, ...rest } = signalPage;
    for (const [answer, now] of [
      [{ ...rest, signals: [] }, '2027-01-01T00:00:05.000Z'],
      [{ signals: [], cursor: CURSOR, more: false }, null],
      [{ signals: [], cursor: CURSOR, more: false, now: 'ayer' }, null],
      [{ signals: [], cursor: CURSOR, more: false, now: 5 }, null],
    ] as const) {
      const m = await setup(() => json(answer));
      const relay = new RelaySignals({ env: 'homo', cuit: CUIT, signer: m.signer, fetchFn: m.fetchFn, clock: () => NOW });
      expect(await relay.poll(A, null)).toEqual({ signals: [], cursor: CURSOR, more: false, now });
    }
  });

  it('RelaySignals refuses a malformed page, maps the gate and the status codes, and sends nothing without a certificate', async () => {
    const malformed = [
      { nope: 1 },
      { signals: [{ ...signalPage.signals[0], from: 'caja' }], cursor: null, more: false },
      { signals: [{ ...signalPage.signals[0], to: 'todos' }], cursor: null, more: false },
      { signals: [{ ...signalPage.signals[0], kind: 'bye' }], cursor: null, more: false },
      { signals: [{ ...signalPage.signals[0], at: 5 }], cursor: null, more: false },
      { signals: [], cursor: 5, more: false },
      { signals: [], cursor: null, more: 'no' },
    ];
    for (const bad of malformed) {
      const m = await setup(() => json(bad));
      const signals = new RelaySignals({ env: 'homo', cuit: CUIT, signer: m.signer, fetchFn: m.fetchFn, clock: () => NOW });
      expect((await failure(signals.poll(A, null)))?.kind).toBe('bad_response');
    }
    const refused = await setup(() => new Response('', { status: 401, headers: { 'X-Relay-Error': 'cuit_mismatch' } }));
    const r = new RelaySignals({ env: 'homo', cuit: CUIT, signer: refused.signer, fetchFn: refused.fetchFn, clock: () => NOW });
    expect(await failure(r.send({ from: A, to: null, kind: 'hello', iv: IV, ct: CT }))).toEqual({ kind: 'refused', message: relayRefusalMessage('cuit_mismatch') });
    const busy = await setup(() => json({ error: 'rate_limited' }, 429));
    const b = new RelaySignals({ env: 'homo', cuit: CUIT, signer: busy.signer, fetchFn: busy.fetchFn, clock: () => NOW });
    expect((await failure(b.poll(A, null)))?.kind).toBe('rate_limited');

    const none = await setup(() => json({}));
    const n = new RelaySignals({ env: 'homo', cuit: CUIT, signer: async () => null, fetchFn: none.fetchFn, clock: () => NOW });
    expect((await failure(n.poll(A, null)))?.kind).toBe('no_certificate');
    expect(none.calls.length).toBe(0);
  });

  it('MemberRoom opens with POST {roomId}, sends, polls, and closes with a signed DELETE', async () => {
    const base = `/api/sync/homo/${CUIT}/pairing`;
    const { calls, fetchFn, signer, publicKey } = await setup((c) => {
      if (c.init.method === 'DELETE') return json({});
      if (c.init.method === 'GET') return json(roomPage);
      return c.url === base ? json({ roomId: ROOM, expiresAt: '2027-01-01T00:10:00.000Z' }, 201) : json({}, 201);
    });
    const room = new MemberRoom({ env: 'homo', cuit: CUIT, roomId: ROOM, signer, fetchFn, clock: () => NOW });

    // The opening's answer says when the room expires (a kept room keeps its own expiry).
    expect(await room.open()).toEqual({ expiresAt: '2027-01-01T00:10:00.000Z' });
    const openBody = JSON.stringify({ roomId: ROOM });
    expect(calls[0].url).toBe(base);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe(openBody);
    expect(await verifies(publicKey, calls[0].init, 'sync-homo', `POST ${base}`, openBody)).toBe(true);

    await room.send('answer', { iv: IV, ct: CT });
    const sendBody = JSON.stringify({ kind: 'answer', iv: IV, ct: CT });
    expect(calls[1].url).toBe(`${base}/${ROOM}/signals`);
    expect(calls[1].init.method).toBe('POST');
    expect(calls[1].init.body).toBe(sendBody);
    expect(await verifies(publicKey, calls[1].init, 'sync-homo', `POST ${base}/${ROOM}/signals`, sendBody)).toBe(true);

    expect(await room.poll(null)).toEqual(roomPage);
    expect(calls[2].url).toBe(`${base}/${ROOM}/signals`);
    expect(calls[2].init.method).toBe('GET');
    expect(await verifies(publicKey, calls[2].init, 'sync-homo', `GET ${base}/${ROOM}/signals`, '')).toBe(true);
    await room.poll(CURSOR);
    expect(calls[3].url).toBe(`${base}/${ROOM}/signals?after=${CURSOR}`);

    await room.close();
    expect(calls[4].url).toBe(`${base}/${ROOM}`);
    expect(calls[4].init.method).toBe('DELETE');
    expect(calls[4].init.body).toBeUndefined();
    expect((calls[4].init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    expect(await verifies(publicKey, calls[4].init, 'sync-homo', `DELETE ${base}/${ROOM}`, '')).toBe(true);

    // Another register's box holds the room: conflict. A malformed room page: bad_response.
    // An answer that does not say when (an older deploy, say): the room is open, its expiry unknown.
    const vague = await setup(() => json({ roomId: ROOM }, 200));
    expect(await new MemberRoom({ env: 'homo', cuit: CUIT, roomId: ROOM, signer: vague.signer, fetchFn: vague.fetchFn, clock: () => NOW }).open()).toEqual({
      expiresAt: null,
    });
    const taken = await setup(() => json({ error: 'room_taken' }, 409));
    const t = new MemberRoom({ env: 'homo', cuit: CUIT, roomId: ROOM, signer: taken.signer, fetchFn: taken.fetchFn, clock: () => NOW });
    expect((await failure(t.open()))?.kind).toBe('conflict');
    const odd = await setup(() => json({ signals: [{ ...roomPage.signals[0], side: 'server' }], cursor: null, more: false }));
    const o = new MemberRoom({ env: 'homo', cuit: CUIT, roomId: ROOM, signer: odd.signer, fetchFn: odd.fetchFn, clock: () => NOW });
    expect((await failure(o.poll(null)))?.kind).toBe('bad_response');
    // A closed, expired or unknown room: the room wording, on every member request. The signals route keeps the
    // generic one (a 404 there is not a room).
    const closed = await setup(() => json({ error: 'not_found' }, 404));
    const c = new MemberRoom({ env: 'homo', cuit: CUIT, roomId: ROOM, signer: closed.signer, fetchFn: closed.fetchFn, clock: () => NOW });
    for (const call of [() => c.poll(null), () => c.send('ice', { iv: IV, ct: CT }), () => c.close()]) {
      expect(await failure(call())).toEqual({ kind: 'not_found', message: ROOM_NOT_FOUND });
    }
    const s404 = new RelaySignals({ env: 'homo', cuit: CUIT, signer: closed.signer, fetchFn: closed.fetchFn, clock: () => NOW });
    expect(await failure(s404.poll(A, null))).toEqual({ kind: 'not_found', message: NOT_FOUND });
    // A room id that is not one: refused before anything is built.
    expect(() => new MemberRoom({ env: 'homo', cuit: CUIT, roomId: '../bundles', signer, fetchFn })).toThrow(RangeError);
  });

  it('JoinerRoom sends no X-Relay headers; a 404 is not_found', async () => {
    const calls: Call[] = [];
    let status = 201;
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (status === 404) return json({ error: 'not_found' }, 404);
      return init.method === 'GET' ? json(roomPage) : json({}, 201);
    }) as unknown as typeof fetch;
    const room = new JoinerRoom({ roomId: ROOM, fetchFn });
    const path = `/api/sync/pair/${ROOM}/signals`;

    await room.send('offer', { iv: IV, ct: CT });
    expect(calls[0].url).toBe(path);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe(JSON.stringify({ kind: 'offer', iv: IV, ct: CT }));
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(RELAY_REQUEST_TIMEOUT_MS).toBe(20_000);

    expect(await room.poll(null)).toEqual(roomPage);
    await room.poll(CURSOR);
    expect(calls.slice(1).map((c) => [c.init.method, c.url])).toEqual([
      ['GET', path],
      ['GET', `${path}?after=${CURSOR}`],
    ]);
    for (const c of calls) {
      expect(Object.keys(c.init.headers ?? {}).some((k) => k.toLowerCase().startsWith('x-relay'))).toBe(false);
    }

    status = 404;
    expect(await failure(room.poll(CURSOR))).toEqual({ kind: 'not_found', message: ROOM_NOT_FOUND });
    expect(await failure(room.send('ice', { iv: IV, ct: CT }))).toEqual({ kind: 'not_found', message: ROOM_NOT_FOUND });

    const elsewhere: Call[] = [];
    const other = new JoinerRoom({
      roomId: ROOM,
      baseUrl: 'https://sync.example/api/sync',
      fetchFn: (async (url: string, init: RequestInit) => {
        elsewhere.push({ url, init });
        return json(roomPage);
      }) as unknown as typeof fetch,
    });
    await other.poll(null);
    expect(elsewhere[0].url).toBe(`https://sync.example/api/sync/pair/${ROOM}/signals`);

    const net = new JoinerRoom({ roomId: ROOM, fetchFn: (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch });
    const failed = await failure(net.poll(null));
    expect(failed?.kind).toBe('network');
    expect(failed?.message).not.toContain('Failed to fetch');
  });
});
