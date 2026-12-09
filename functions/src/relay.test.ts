import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay, RelayRequest } from './relay';
import { VerifyInput, VerifyResult } from './signature';

const FEV1 = 'http://ar.gov.afip.dif.FEV1/';

function setup(
  opts: { timeoutMs?: number; ratePerMinute?: number; globalPerMinute?: number; fetchImpl?: typeof fetch; verify?: (i: VerifyInput) => VerifyResult } = {},
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const verified: VerifyInput[] = [];
  const logs: Record<string, unknown>[] = [];
  let t = 1_000_000;
  const fetchFn = (opts.fetchImpl ??
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response('<ok/>', { status: 200 });
    })) as typeof fetch;
  const wrapped = (async (url: string | URL | Request, init?: RequestInit) => {
    if (opts.fetchImpl) calls.push({ url: String(url), init: init ?? {} });
    return fetchFn(url, init);
  }) as typeof fetch;
  const relay = createRelay({
    fetchFn: opts.fetchImpl ? wrapped : fetchFn,
    now: () => t,
    log: (e) => logs.push(e),
    verify: (i) => {
      verified.push(i);
      // Tests name the signer through x-relay-cert; the real gate returns the certificate fingerprint.
      return opts.verify ? opts.verify(i) : { ok: true, signer: i.headers['x-relay-cert'] ?? 'cert-A', cuit: null };
    },
    timeoutMs: opts.timeoutMs,
    ratePerMinute: opts.ratePerMinute,
    globalPerMinute: opts.globalPerMinute,
  });
  return { relay, calls, logs, verified, advance: (ms: number) => (t += ms) };
}

const XML = 'text/xml; charset=utf-8';

/** A valid request; `headers` given here are merged over the defaults (Content-Type text/xml, FEDummy). */
const req = (o: Partial<RelayRequest> = {}): RelayRequest => ({
  method: 'POST',
  path: '/api/afip/wsfe-homo',
  body: '<soap/>',
  ...o,
  headers: { 'content-type': XML, soapaction: `"${FEV1}FEDummy"`, ...o.headers },
});

describe('relay', () => {
  it('forwards a wsfe call and returns the upstream response', async () => {
    const { relay, calls } = setup();
    const r = await relay(req());
    assert.equal(r.status, 200);
    assert.equal(r.body, '<ok/>');
    assert.equal(r.headers['Content-Type'], 'text/xml; charset=utf-8');
    assert.equal(r.headers['Cache-Control'], 'no-store');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx');
    assert.equal(calls[0].init.method, 'POST');
    const h = calls[0].init.headers as Record<string, string>;
    assert.equal(h['Content-Type'], 'text/xml; charset=utf-8');
    assert.equal(h['SOAPAction'], `"${FEV1}FEDummy"`);
  });

  it('maps all six targets', async () => {
    const urls: Record<string, string> = {
      'wsaa-homo': 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
      'wsaa-prod': 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
      'wsfe-prod': 'https://servicios1.afip.gov.ar/wsfev1/service.asmx',
      'padron-homo': 'https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5',
      'padron-prod': 'https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA5',
    };
    for (const [target, url] of Object.entries(urls)) {
      const { relay, calls } = setup();
      const soap = target.startsWith('wsfe') ? `"${FEV1}FEDummy"` : '""';
      const r = await relay(req({ path: `/api/afip/${target}`, headers: { soapaction: soap } }));
      assert.equal(r.status, 200, target);
      assert.equal(calls[0].url, url);
      assert.equal((calls[0].init.headers as Record<string, string>)['SOAPAction'], soap);
    }
  });

  it('404 for a wrong path or unknown target', async () => {
    const { relay, calls } = setup();
    for (const path of ['/', '/api/afip/', '/api/afip/nope', '/api/other/wsfe-homo', '/api/afip/wsfe-homo/extra', '/api/afip/__proto__', '/api/afip/constructor']) {
      assert.equal((await relay(req({ path }))).status, 404, path);
    }
    assert.equal(calls.length, 0);
  });

  it('405 when the method is not POST', async () => {
    const { relay } = setup();
    assert.equal((await relay(req({ method: 'GET' }))).status, 405);
    assert.equal((await relay(req({ method: 'OPTIONS' }))).status, 405);
  });

  it('403 for a foreign Origin, allowed with no Origin or an allowed one', async () => {
    const { relay, calls } = setup();
    assert.equal((await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, origin: 'https://evil.example' } }))).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await relay(req())).status, 200);
    for (const origin of ['https://facturador.franchelli.dev', 'http://localhost:4200']) {
      assert.equal((await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, origin } }))).status, 200, origin);
    }
  });

  it('413 when the body is over 65 536 bytes (counted in bytes)', async () => {
    const { relay, calls } = setup();
    assert.equal((await relay(req({ body: '<' + 'a'.repeat(65_536) }))).status, 413);
    assert.equal((await relay(req({ body: '<' + 'é'.repeat(32_768) }))).status, 413);
    assert.equal(calls.length, 0);
    assert.equal((await relay(req({ body: '<' + 'a'.repeat(65_535) }))).status, 200);
  });

  it('400 when the body does not start with <', async () => {
    const { relay } = setup();
    assert.equal((await relay(req({ body: 'hello' }))).status, 400);
    assert.equal((await relay(req({ body: '' }))).status, 400);
    assert.equal((await relay(req({ body: '  \n<soap/>' }))).status, 200);
  });

  it('400 for a bad SOAPAction', async () => {
    const { relay, calls } = setup();
    const bad = (path: string, soapaction: string | undefined) => relay(req({ path, headers: { soapaction } }));
    assert.equal((await bad('/api/afip/wsfe-homo', `"${FEV1}FECAEASolicitar"`)).status, 400);
    assert.equal((await bad('/api/afip/wsfe-homo', '""')).status, 400);
    assert.equal((await bad('/api/afip/wsfe-homo', undefined)).status, 400);
    assert.equal((await bad('/api/afip/wsfe-homo', `${FEV1}FEDummy`)).status, 400);
    assert.equal((await bad('/api/afip/wsaa-homo', `"${FEV1}FEDummy"`)).status, 400);
    assert.equal((await bad('/api/afip/padron-prod', 'x')).status, 400);
    assert.equal((await bad('/api/afip/wsaa-homo', undefined)).status, 400);
    assert.equal(calls.length, 0);
  });

  it('accepts every allowed WSFE method', async () => {
    const { relay } = setup();
    for (const m of ['FEDummy', 'FECompUltimoAutorizado', 'FECAESolicitar', 'FECompConsultar', 'FEParamGetPtosVenta', 'FEParamGetCondicionIvaReceptor']) {
      assert.equal((await relay(req({ headers: { soapaction: `"${FEV1}${m}"` } }))).status, 200, m);
    }
  });

  it('415 unless the Content-Type is text/xml (what RelayTransport sends)', async () => {
    const { relay, calls } = setup();
    for (const type of [undefined, '', 'text/plain', 'application/json', 'application/soap+xml', 'text/xmlx']) {
      assert.equal((await relay(req({ headers: { 'content-type': type } }))).status, 415, String(type));
    }
    assert.equal(calls.length, 0);
    for (const type of ['text/xml', 'text/xml; charset=utf-8', 'TEXT/XML;charset=UTF-8']) {
      assert.equal((await relay(req({ headers: { 'content-type': type } }))).status, 200, type);
    }
  });

  it('429 on the 61st request in a minute from one certificate, other certificates unaffected', async () => {
    const { relay, advance } = setup({ globalPerMinute: 1_000 });
    for (let i = 0; i < 60; i++) assert.equal((await relay(req())).status, 200);
    assert.equal((await relay(req())).status, 429);
    assert.equal((await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': 'cert-B' } }))).status, 200);
    advance(60_001);
    assert.equal((await relay(req())).status, 200);
  });

  it('the per-certificate limit ignores x-forwarded-for, so rotating it does not help', async () => {
    const { relay } = setup({ globalPerMinute: 1_000 });
    for (let i = 0; i < 60; i++) await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-forwarded-for': `10.0.0.${i}` } }));
    assert.equal((await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-forwarded-for': '10.9.9.9' } }))).status, 429);
  });

  it('homologación traffic cannot use up the producción budget (one global cap per environment)', async () => {
    const { relay } = setup();
    const cert = (i: number) => ({ soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': `homo-${i}` });
    for (let i = 0; i < 60; i++) assert.equal((await relay(req({ headers: cert(i) }))).status, 200);
    assert.equal((await relay(req({ headers: cert(99) }))).status, 429);
    assert.equal((await relay(req({ path: '/api/afip/wsfe-prod', headers: { soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': 'prod-1' } }))).status, 200);
  });

  it('504 with <error>timeout</error> on upstream timeout', async () => {
    const fetchImpl = ((_u: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => {
        // AbortSignal.timeout's timer is unref'd; on Node 22 the runner would see an idle loop and cancel the test.
        const keepAlive = setTimeout(() => undefined, 5_000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          rej(new DOMException('aborted', 'TimeoutError'));
        });
      })) as unknown as typeof fetch;
    const { relay } = setup({ timeoutMs: 20, fetchImpl });
    const r = await relay(req());
    assert.equal(r.status, 504);
    assert.equal(r.body, '<error>timeout</error>');
  });

  it('502 on an upstream network error', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const { relay } = setup({ fetchImpl });
    assert.equal((await relay(req())).status, 502);
  });

  it('passes AFIP error statuses through', async () => {
    const fetchImpl = (async () => new Response('<fault/>', { status: 500 })) as unknown as typeof fetch;
    const { relay } = setup({ fetchImpl });
    const r = await relay(req());
    assert.equal(r.status, 500);
    assert.equal(r.body, '<fault/>');
  });

  it('log entries carry only target, status, ms and bytes', async () => {
    const { relay, logs } = setup();
    await relay(req({ body: '<secret-token/>' }));
    assert.equal(logs.length, 1);
    assert.deepEqual(Object.keys(logs[0]).sort(), ['bytes', 'ms', 'status', 'target']);
    assert.equal(logs[0].target, 'wsfe-homo');
    assert.equal(logs[0].status, 200);
    assert.ok(!JSON.stringify(logs).includes('secret-token'));
  });

  it('global limit trips even when every request has a different certificate', async () => {
    const { relay, calls } = setup({ globalPerMinute: 300 });
    const cert = (i: number | string) => ({ soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': `c${i}` });
    for (let i = 0; i < 300; i++) assert.equal((await relay(req({ headers: cert(i) }))).status, 200);
    assert.equal((await relay(req({ headers: cert('last') }))).status, 429);
    assert.equal(calls.length, 300);
  });

  it('Ruling 20: the global limit defaults to 60 per minute per instance and recovers after the window', async () => {
    const { relay, advance, calls } = setup();
    const cert = (i: number | string) => ({ soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': `r${i}` });
    for (let i = 0; i < 60; i++) assert.equal((await relay(req({ headers: cert(i) }))).status, 200);
    assert.equal((await relay(req({ headers: cert('fresh') }))).status, 429);
    assert.equal(calls.length, 60);
    advance(60_001);
    assert.equal((await relay(req({ headers: cert('fresh') }))).status, 200);
  });

  it('a non-positive globalPerMinute falls back to the default of 60', async () => {
    const { relay } = setup({ globalPerMinute: 0 });
    for (let i = 0; i < 60; i++) await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': `g${i}` } }));
    assert.equal((await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': 'g-last' } }))).status, 429);
  });

  it('never tracks more than 5 000 certificates', async () => {
    const { relay } = setup({ globalPerMinute: 1_000_000 });
    for (let i = 0; i < 5_500; i++) await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': `s${i}` } }));
    assert.ok(relay.trackedSigners() <= 5_000, `tracked ${relay.trackedSigners()}`);
  });

  it('a non-positive ratePerMinute falls back to the default', async () => {
    const { relay } = setup({ ratePerMinute: 0 });
    assert.equal((await relay(req())).status, 200);
  });

  it('never follows redirects (redirect: error) and maps the failure to 502', async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      seen = init;
      throw new TypeError('fetch failed: unexpected redirect');
    }) as unknown as typeof fetch;
    const { relay } = setup({ fetchImpl });
    const r = await relay(req());
    assert.equal(seen?.redirect, 'error');
    assert.equal(r.status, 502);
  });

  it('certificate gate: verifies every request with its target, SOAPAction, body, headers and the current time', async () => {
    const { relay, verified } = setup();
    const r = req({ path: '/api/afip/wsaa-prod', body: '<login/>', headers: { soapaction: '""', 'x-relay-time': '42' } });
    assert.equal((await relay(r)).status, 200);
    assert.equal(verified.length, 1);
    assert.equal(verified[0].target, 'wsaa-prod');
    assert.equal(verified[0].soapAction, '""');
    assert.equal(verified[0].body, '<login/>');
    assert.equal(verified[0].headers['x-relay-time'], '42');
    assert.equal(verified[0].now, 1_000_000);
  });

  it('certificate gate: 401 with X-Relay-Error and a relayError body, nothing forwarded, reason logged', async () => {
    const { relay, calls, logs } = setup({ verify: () => ({ ok: false, reason: 'untrusted_certificate' }) });
    const r = await relay(req({ body: '<secret-token/>' }));
    assert.equal(r.status, 401);
    assert.equal(r.headers['X-Relay-Error'], 'untrusted_certificate');
    assert.equal(r.headers['Cache-Control'], 'no-store');
    assert.equal(r.body, '<relayError code="untrusted_certificate"/>');
    assert.equal(calls.length, 0);
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0], { target: 'wsfe-homo', status: 401, ms: 0, bytes: 0, reason: 'untrusted_certificate' });
    assert.ok(!JSON.stringify(logs).includes('secret-token'));
  });

  it('certificate gate: runs after the cheap checks, so malformed requests are refused without verifying', async () => {
    const { relay, verified } = setup();
    await relay(req({ path: '/api/afip/nope' }));
    await relay(req({ method: 'GET' }));
    await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, origin: 'https://evil.example' } }));
    await relay(req({ body: '<' + 'a'.repeat(65_536) }));
    await relay(req({ headers: { 'content-type': 'text/plain' } }));
    await relay(req({ body: 'hello' }));
    await relay(req({ headers: { soapaction: '""' } }));
    assert.equal(verified.length, 0);
  });

  it('certificate gate: refused requests do not use up the forwarding limits', async () => {
    let allow = false;
    const { relay } = setup({ verify: () => (allow ? { ok: true, signer: 'cert-A', cuit: null } : { ok: false, reason: 'missing_signature' }) });
    for (let i = 0; i < 200; i++) assert.equal((await relay(req())).status, 401);
    allow = true;
    assert.equal((await relay(req())).status, 200);
  });

  it('certificate gate: the x-relay headers are never forwarded to AFIP', async () => {
    const { relay, calls } = setup();
    await relay(req({ headers: { soapaction: `"${FEV1}FEDummy"`, 'x-relay-cert': 'AAAA', 'x-relay-time': '1', 'x-relay-signature': 'AAAA' } }));
    assert.deepEqual(Object.keys(calls[0].init.headers as Record<string, string>).sort(), ['Content-Type', 'SOAPAction']);
  });
});
