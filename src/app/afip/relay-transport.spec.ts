import { RelayTransport } from './relay-transport';
import { AFIP_TARGET_URLS, AfipTransportError, targetFor } from './transport';

const req = { target: 'wsfe-homo' as const, operation: 'FEDummy', soapAction: '"x"', body: '<a/>' };

describe('RelayTransport', () => {
  it('maps service and env to targets and has the spec URLs', () => {
    expect(targetFor('wsaa', 'prod')).toBe('wsaa-prod');
    expect(targetFor('padron', 'homo')).toBe('padron-homo');
    expect(AFIP_TARGET_URLS['wsfe-homo']).toBe('https://wswhomo.afip.gov.ar/wsfev1/service.asmx');
    expect(AFIP_TARGET_URLS['wsfe-prod']).toBe('https://servicios1.afip.gov.ar/wsfev1/service.asmx');
  });

  it('posts to the relay with exact headers and returns status and body', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('<fault/>', { status: 500 });
    }) as unknown as typeof fetch;
    const res = await new RelayTransport({ fetchFn }).send(req);
    expect(seen!.url).toBe('/api/afip/wsfe-homo');
    expect(seen!.init.method).toBe('POST');
    expect(seen!.init.headers).toEqual({ 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"x"' });
    expect(seen!.init.body).toBe('<a/>');
    expect(res.status).toBe(500);
    expect(res.body).toBe('<fault/>');
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('maps a fetch rejection to network', async () => {
    const fetchFn = (async () => { throw new TypeError('boom'); }) as unknown as typeof fetch;
    const err = await new RelayTransport({ fetchFn }).send(req).catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('network');
  });

  it('maps an abort after timeoutMs to timeout', async () => {
    const fetchFn = (() => new Promise(() => undefined)) as unknown as typeof fetch;
    const err = await new RelayTransport({ fetchFn, timeoutMs: 10 }).send(req).catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('timeout');
  });

  it('sends the request headers (the certificate gate) along with the SOAP headers', async () => {
    let seen: RequestInit | undefined;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      seen = init;
      return new Response('<ok/>', { status: 200 });
    }) as unknown as typeof fetch;
    await new RelayTransport({ fetchFn }).send({ ...req, headers: { 'X-Relay-Time': '1', 'X-Relay-Cert': 'AAAA' } });
    expect(seen!.headers).toEqual({
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: '"x"',
      'X-Relay-Time': '1',
      'X-Relay-Cert': 'AAAA',
    });
  });

  it('maps a 401 with X-Relay-Error to relay_refused with Spanish guidance', async () => {
    const fetchFn = (async () =>
      new Response('<relayError code="clock_skew"/>', { status: 401, headers: { 'X-Relay-Error': 'clock_skew' } })) as unknown as typeof fetch;
    const err = await new RelayTransport({ fetchFn }).send(req).catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('relay_refused');
    expect(err.message).toContain('hora');
  });

  it('a 401 without X-Relay-Error is returned as a response, like any other status', async () => {
    const fetchFn = (async () => new Response('<x/>', { status: 401 })) as unknown as typeof fetch;
    const res = await new RelayTransport({ fetchFn }).send(req);
    expect(res.status).toBe(401);
  });
});
