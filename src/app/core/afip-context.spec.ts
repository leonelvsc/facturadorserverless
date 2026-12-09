import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import { AfipTransportError } from '../afip/transport';
import { createSelfSignedCertificate } from '../crypto/certificates';
import { KeyStore } from '../crypto/key-store';
import { encryptPkcs8, exportPkcs8, generateExtractableKeyPair, importSigningKey } from '../crypto/keys';
import { Database } from '../data/database';
import { MemoryDb, openMemoryDb } from '../data/memory-db.spec-util';
import { AfipContext } from './afip-context';
import { KEY_STORE } from './key-store-token';
import { WorkspaceService } from './workspace';

describe('AfipContext', () => {
  let mem: MemoryDb;
  let seq = 0;
  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  async function demoContext() {
    await mem.reset();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    TestBed.configureTestingModule({ providers: [{ provide: KEY_STORE, useValue: new KeyStore(`facturador-keys-ctx-${++seq}`) }] });
    const db = TestBed.inject(Database);
    vi.spyOn(db, 'open').mockImplementation(async () => db.openWith(mem.db));
    await TestBed.inject(WorkspaceService).choose('demo');
    return TestBed.inject(AfipContext);
  }
  afterEach(() => vi.unstubAllGlobals());

  it('demo: the transport is recorded and the environment is homo', async () => {
    const ctx = await demoContext();
    expect(ctx.env()).toBe('homo');
    expect(ctx.simulator()).not.toBeNull();
    expect(ctx.recorder.exchanges()).toHaveLength(0);
    await ctx.wsfe().dummy();
    const [x] = ctx.recorder.exchanges();
    expect(ctx.recorder.exchanges()).toHaveLength(1);
    expect(x.operation).toBe('FEDummy');
    expect(x.destination).toBe('AFIP simulado (en tu navegador)');
    expect(x.simulated).toBe(true);
  });

  it('demo: identity() is the demo certificate with the company CUIT', async () => {
    const ctx = await demoContext();
    const id = await ctx.identity();
    expect(id?.cuit).toBe('30712345671');
    expect(id?.privateKey.extractable).toBe(false);
  });

  it('demo: signs in against the simulator and looks up the seeded padrón', async () => {
    const ctx = await demoContext();
    const id = (await ctx.identity())!;
    const ticket = await ctx.wsaa().getTicket('homo', id, 'ws_sr_constancia_inscripcion');
    const p = await ctx.padron().getPersona(ticket, id.cuit, '27123456780');
    expect(p.receiverCondId).toBe(6);
  });

  async function realContext(withCertificate: boolean) {
    await mem.reset();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response('<x/>', { status: 200 }));
    vi.stubGlobal('fetch', fetchFn);
    const keyStore = new KeyStore(`facturador-keys-ctx-${++seq}`);
    if (withCertificate) {
      const pair = await generateExtractableKeyPair();
      const pkcs8 = await exportPkcs8(pair.privateKey);
      await keyStore.put('real', {
        privateKey: await importSigningKey(pkcs8),
        publicKey: pair.publicKey,
        certificatePem: await createSelfSignedCertificate(pair, { cuit: '20111111112', razonSocial: 'Prueba', alias: 'x' }),
        encrypted: await encryptPkcs8(pkcs8, 'clave'),
        createdAt: new Date().toISOString(),
      });
    }
    TestBed.configureTestingModule({ providers: [{ provide: KEY_STORE, useValue: keyStore }] });
    const db = TestBed.inject(Database);
    vi.spyOn(db, 'open').mockImplementation(async () => db.openWith(mem.db));
    await TestBed.inject(WorkspaceService).choose('real');
    return { ctx: TestBed.inject(AfipContext), fetchFn };
  }

  it('real without a certificate: nothing is sent to the relay (relay_refused) and nothing is recorded', async () => {
    const { ctx, fetchFn } = await realContext(false);
    expect(ctx.simulator()).toBeNull();
    expect(ctx.env()).toBe('homo');
    expect(await ctx.identity()).toBeNull();
    const err = await ctx.wsfe().dummy().catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('relay_refused');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(ctx.recorder.exchanges()).toHaveLength(0);
  });

  it('real with a certificate: signs each relay request and records the headers with the relay destination', async () => {
    const { ctx, fetchFn } = await realContext(true);
    await ctx.wsfe().dummy().catch(() => undefined);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const sent = fetchFn.mock.calls[0][1].headers as Record<string, string>;
    expect(Object.keys(sent).sort()).toEqual(['Content-Type', 'SOAPAction', 'X-Relay-Cert', 'X-Relay-Signature', 'X-Relay-Time']);
    const [x] = ctx.recorder.exchanges();
    expect(x.destination).toBe('relay → wswhomo.afip.gov.ar');
    expect(x.simulated).toBe(false);
    expect(x.requestHeaders?.['X-Relay-Signature']).toBe(sent['X-Relay-Signature']);
  });

  it('demo: requests are signed with the demo certificate too, so the drawer shows the same headers', async () => {
    const ctx = await demoContext();
    await ctx.identity(); // ensures the demo certificate exists
    await ctx.wsfe().dummy();
    expect(Object.keys(ctx.recorder.exchanges()[0].requestHeaders ?? {}).sort()).toEqual([
      'X-Relay-Cert', 'X-Relay-Signature', 'X-Relay-Time',
    ]);
  });
});
