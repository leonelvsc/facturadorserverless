import { loginCmsFault, loginCmsResponse } from '../domain/afip/fixtures';
import { AfipSoapFault } from '../domain/afip/errors';
import { extractLoginCmsIn0 } from '../domain/afip/wsaa-codec';
import { createSelfSignedCertificate } from '../crypto/certificates';
import { generateExtractableKeyPair, importSigningKey, exportPkcs8 } from '../crypto/keys';
import { verifyCms } from '../crypto/cms';
import { fromBase64 } from '../crypto/pem';
import { FakeTransport } from './fake-transport.spec-util';
import { AccessTicket, SigningIdentity, TicketAlreadyIssuedError, TicketCache, WsaaClient } from './wsaa-client';
import { AfipTransportError } from './transport';

class MemCache implements TicketCache {
  readonly map = new Map<string, AccessTicket>();
  async get(env: string, cuit: string, service: string) { return this.map.get(`${env}|${cuit}|${service}`) ?? null; }
  async put(env: string, cuit: string, service: string, t: AccessTicket) { this.map.set(`${env}|${cuit}|${service}`, t); }
}

describe('WsaaClient', () => {
  let id: SigningIdentity;
  const now = new Date('2026-12-05T15:00:00Z');

  beforeAll(async () => {
    const keys = await generateExtractableKeyPair();
    const cert = await createSelfSignedCertificate(keys, { cuit: '30712345671', razonSocial: 'Demo SA', alias: 'demo' });
    const pkcs8 = await exportPkcs8(keys.privateKey);
    id = { cuit: '30712345671', privateKey: await importSigningKey(pkcs8), certificatePem: cert };
  });

  it('logs in with a signed TRA for the service, then caches', async () => {
    const fake = new FakeTransport().reply(loginCmsResponse);
    const cache = new MemCache();
    const c = new WsaaClient(fake, cache, () => now);
    const t = await c.getTicket('homo', id, 'wsfe');
    expect(t.token).toBeTruthy();
    expect(fake.requests.length).toBe(1);
    expect(fake.requests[0].target).toBe('wsaa-homo');
    expect(fake.requests[0].operation).toBe('loginCms');
    const der = fromBase64(extractLoginCmsIn0(fake.requests[0].body)!);
    const v = await verifyCms(der);
    expect(v.valid).toBe(true);
    expect(new TextDecoder().decode(v.content)).toContain('<service>wsfe</service>');
    expect(cache.map.size).toBe(1);
  });

  it('reuses a cached ticket while valid and relogs inside the 5 minute margin', async () => {
    const cache = new MemCache();
    await cache.put('homo', id.cuit, 'wsfe', { token: 't', sign: 's', expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString() });
    const fake = new FakeTransport();
    const c = new WsaaClient(fake, cache, () => now);
    expect((await c.getTicket('homo', id, 'wsfe')).token).toBe('t');
    expect(fake.requests.length).toBe(0);

    await cache.put('homo', id.cuit, 'wsfe', { token: 'old', sign: 's', expiresAt: new Date(now.getTime() + 4 * 60_000).toISOString() });
    fake.reply(loginCmsResponse);
    expect((await c.getTicket('homo', id, 'wsfe')).token).not.toBe('old');
    expect(fake.requests.length).toBe(1);
  });

  it('dedupes concurrent getTicket calls into one login', async () => {
    const fake = new FakeTransport().reply(loginCmsResponse);
    const c = new WsaaClient(fake, new MemCache(), () => now);
    const [a, b] = await Promise.all([c.getTicket('homo', id, 'wsfe'), c.getTicket('homo', id, 'wsfe')]);
    expect(fake.requests.length).toBe(1);
    expect(a).toEqual(b);
  });

  it('maps coe.alreadyAuthenticated to TicketAlreadyIssuedError', async () => {
    const c = new WsaaClient(new FakeTransport().reply(loginCmsFault, 500), new MemCache(), () => now);
    await expect(c.getTicket('homo', id, 'wsfe')).rejects.toBeInstanceOf(TicketAlreadyIssuedError);
  });

  it('propagates other faults and maps garbage to bad_response', async () => {
    const other = loginCmsFault.replace('coe.alreadyAuthenticated', 'ns1:cms.bad').replace('ns1:ns1:', 'ns1:');
    const c1 = new WsaaClient(new FakeTransport().reply(other, 500), new MemCache(), () => now);
    await expect(c1.getTicket('homo', id, 'wsfe')).rejects.toBeInstanceOf(AfipSoapFault);
    const c2 = new WsaaClient(new FakeTransport().reply('<html>no', 502), new MemCache(), () => now);
    const err = await c2.getTicket('homo', id, 'wsfe').catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('bad_response');
  });
});
