import { AfipServiceError, AfipSoapFault } from '../../domain/afip/errors';
import { buildTra } from '../../domain/afip/tra';
import { buildLoginCms } from '../../domain/afip/wsaa-codec';
import { CaeRequest } from '../../domain/afip/wsfe-codec';
import { PadronPersona } from '../../domain/afip/padron-codec';
import { signCms } from '../../crypto/cms';
import { createSelfSignedCertificate } from '../../crypto/certificates';
import { exportPkcs8, generateExtractableKeyPair, importSigningKey } from '../../crypto/keys';
import { toBase64 } from '../../crypto/pem';
import { PadronClient } from '../padron-client';
import { AfipRequest, AfipResponse, AfipTransport, AfipTransportError } from '../transport';
import { AccessTicket, SigningIdentity, TicketCache, WsaaClient } from '../wsaa-client';
import { WsfeClient } from '../wsfe-client';
import { SimState, SimStateStore, SimulatedAfip } from './simulated-afip';

class MemStore implements SimStateStore {
  state: SimState | null = null;
  saves = 0;
  async load() { return this.state ? structuredClone(this.state) : null; }
  async save(s: SimState) { this.state = structuredClone(s); this.saves++; }
}
class MemCache implements TicketCache {
  readonly map = new Map<string, AccessTicket>();
  async get(env: string, cuit: string, service: string) { return this.map.get(`${env}|${cuit}|${service}`) ?? null; }
  async put(env: string, cuit: string, service: string, t: AccessTicket) { this.map.set(`${env}|${cuit}|${service}`, t); }
}

function seeded(seed = 42): () => number {
  let s = seed;
  return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}

const now = new Date('2026-12-05T15:00:00Z');
const CUIT = '30712345671';

function req(over: Partial<CaeRequest> = {}): CaeRequest {
  return {
    ptoVta: 3, cbteTipo: 6, concepto: 1, docTipo: 99, docNro: '0', cbteNro: 1, cbteFch: '20261205',
    totals: {
      total: 5055000, neto: 4177686, iva: 877314, exento: 0, noGravado: 0,
      alicuotas: [{ ivaId: 5, base: 4177686, importe: 877314 }],
    },
    condicionIvaReceptorId: 5,
    ...over,
  };
}

describe('SimulatedAfip', () => {
  let id: SigningIdentity;
  let otherKey: CryptoKey;

  beforeAll(async () => {
    const keys = await generateExtractableKeyPair();
    const cert = await createSelfSignedCertificate(keys, { cuit: CUIT, razonSocial: 'Demo SA', alias: 'demo' });
    id = { cuit: CUIT, privateKey: await importSigningKey(await exportPkcs8(keys.privateKey)), certificatePem: cert };
    otherKey = (await generateExtractableKeyPair()).privateKey;
  });

  async function setup(opts: { store?: MemStore; transportWrap?: (t: AfipTransport) => AfipTransport; padron?: Record<string, PadronPersona> } = {}) {
    const store = opts.store ?? new MemStore();
    const sim = new SimulatedAfip({ store, latencyMs: [0, 0], random: seeded(), clock: () => now, padron: opts.padron });
    const transport = opts.transportWrap ? opts.transportWrap(sim) : sim;
    const wsaa = new WsaaClient(transport, new MemCache(), () => now);
    const ticket = await wsaa.getTicket('homo', id, 'wsfe');
    const auth = { token: ticket.token, sign: ticket.sign, cuit: CUIT };
    return { store, sim, wsaa, ticket, auth, wsfe: new WsfeClient(transport, 'homo') };
  }

  it('full flow: login, last 0, authorize, last 1, consult', async () => {
    const { wsfe, auth, ticket } = await setup();
    expect(Date.parse(ticket.expiresAt) - now.getTime()).toBe(12 * 3600_000);
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(0);
    const r = await wsfe.solicitarCae(auth, req());
    expect(r.resultado).toBe('A');
    expect(r.cae).toMatch(/^7\d{13}$/);
    expect(r.caeFchVto).toBe('20261215');
    expect(r.cbteDesde).toBe(1);
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(1);
    const c = await wsfe.consultar(auth, 6, 1, 3);
    expect(c.found).toBe(true);
    expect(c.cae).toBe(r.cae);
    expect(c.caeFchVto).toBe('20261215');
    expect(c.impTotal).toBe(5055000);
    expect(c.cbteFch).toBe('20261205');
    expect(c.docNro).toBe('0');
  });

  it('consultar of an unknown voucher gives Err 602', async () => {
    const { wsfe, auth } = await setup();
    const c = await wsfe.consultar(auth, 6, 9, 3);
    expect(c.found).toBe(false);
    expect(c.errors[0].code).toBe(602);
  });

  it('wrong number gives 10016', async () => {
    const { wsfe, auth } = await setup();
    await wsfe.solicitarCae(auth, req());
    const r = await wsfe.solicitarCae(auth, req({ cbteNro: 3 }));
    expect(r.resultado).toBe('R');
    expect(r.observaciones[0].code).toBe(10016);
    expect(r.observaciones[0].msg).toBe('El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.');
    expect(r.cae).toBeNull();
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(1);
  });

  it('tampered total gives 10048', async () => {
    const { wsfe, auth } = await setup();
    const r = req();
    r.totals = { ...r.totals, total: r.totals.total + 1 };
    const res = await wsfe.solicitarCae(auth, r);
    expect(res.resultado).toBe('R');
    expect(res.observaciones.map((o) => o.code)).toEqual([10048]);
  });

  it('missing CondicionIVAReceptorId gives 10242', async () => {
    const strip = (t: AfipTransport): AfipTransport => ({
      send: (r: AfipRequest): Promise<AfipResponse> =>
        t.send({ ...r, body: r.body.replace(/<ar:CondicionIVAReceptorId>.*?<\/ar:CondicionIVAReceptorId>/, '') }),
    });
    const { wsfe, auth } = await setup({ transportWrap: strip });
    const res = await wsfe.solicitarCae(auth, req());
    expect(res.observaciones.map((o) => o.code)).toEqual([10242]);
    expect(res.observaciones[0].msg).toContain('Resolución General N° 5616');
  });

  it('letter C with Iva gives 10071', async () => {
    const { wsfe, auth } = await setup();
    const res = await wsfe.solicitarCae(auth, req({ cbteTipo: 11 }));
    expect(res.observaciones.map((o) => o.code)).toEqual([10071]);
    expect(res.observaciones[0].msg).toBe('Para comprobantes tipo C el objeto IVA no debe informarse.');
  });

  it('Ruling 18: a tipo C request with ImpOpEx, ImpTotConc or ImpIVA other than 0 is rejected (simulator rule)', async () => {
    const { wsfe, auth } = await setup();
    const c = { total: 50000, neto: 0, iva: 0, exento: 0, noGravado: 0, alicuotas: [] };
    for (const [nro, totals] of [
      [1, { ...c, neto: 20000, exento: 30000 }],
      [1, { ...c, neto: 20000, noGravado: 30000 }],
      [1, { ...c, neto: 40000, iva: 10000 }],
    ] as const) {
      const res = await wsfe.solicitarCae(auth, req({ cbteTipo: 11, cbteNro: nro, totals }));
      expect(res.resultado).toBe('R');
      expect(res.observaciones).toEqual([
        { code: 10000, msg: expect.stringContaining('tipo C') as string },
      ]);
    }
    const ok = await wsfe.solicitarCae(auth, req({ cbteTipo: 11, totals: { ...c, neto: 50000 } }));
    expect(ok.resultado).toBe('A');
  });

  it('DocTipo 99 at or over the threshold gives 10015', async () => {
    const { wsfe, auth } = await setup();
    const total = 1_000_000_000;
    const res = await wsfe.solicitarCae(
      auth,
      req({ totals: { total, neto: total, iva: 0, exento: 0, noGravado: 0, alicuotas: [] } }),
    );
    expect(res.observaciones.map((o) => o.code)).toEqual([10015]);
  });

  it('rejectNext(10017) rejects one call and the next succeeds', async () => {
    const { wsfe, auth, sim } = await setup();
    sim.rejectNext(10017);
    const r1 = await wsfe.solicitarCae(auth, req());
    expect(r1.resultado).toBe('R');
    expect(r1.observaciones[0]).toEqual({ code: 10017, msg: 'Rechazo simulado' });
    const r2 = await wsfe.solicitarCae(auth, req());
    expect(r2.resultado).toBe('A');
  });

  it("failNext('after') authorizes then times out; consultar shows it", async () => {
    const { wsfe, auth, sim } = await setup();
    sim.failNext('after');
    await expect(wsfe.solicitarCae(auth, req())).rejects.toMatchObject({ name: 'AfipTransportError', kind: 'timeout' });
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(1);
    expect((await wsfe.consultar(auth, 6, 1, 3)).found).toBe(true);
  });

  it("rejectNext(code, 'FECompUltimoAutorizado') is skipped by FECAESolicitar and hits the next FECompUltimoAutorizado", async () => {
    const { wsfe, auth, sim } = await setup();
    sim.rejectNext(10017, 'FECompUltimoAutorizado');
    expect((await wsfe.solicitarCae(auth, req())).resultado).toBe('A');
    await expect(wsfe.ultimoAutorizado(auth, 3, 6)).rejects.toBeInstanceOf(AfipServiceError);
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(1);
  });

  it("failNext('after') skips an intervening FECompUltimoAutorizado and hits FECAESolicitar", async () => {
    const { wsfe, auth, sim } = await setup();
    sim.failNext('after');
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(0);
    await expect(wsfe.solicitarCae(auth, req())).rejects.toMatchObject({ kind: 'timeout' });
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(1);
  });

  it("failNext('before') times out without processing", async () => {
    const { wsfe, auth, sim } = await setup();
    sim.failNext('before');
    const p = wsfe.solicitarCae(auth, req());
    await expect(p).rejects.toBeInstanceOf(AfipTransportError);
    expect(await wsfe.ultimoAutorizado(auth, 3, 6)).toBe(0);
  });

  it('an unissued token gives Err 600', async () => {
    const { wsfe } = await setup();
    const bad = { token: 'nope', sign: 'x', cuit: CUIT };
    await expect(wsfe.ultimoAutorizado(bad, 3, 6)).rejects.toBeInstanceOf(AfipServiceError);
    const r = await wsfe.solicitarCae(bad, req());
    expect(r.errors[0].code).toBe(600);
    expect(r.errors[0].msg).toBe('ValidacionDeToken: No validaron las firmas digitales');
  });

  it('a CMS signed by a different key than the embedded cert is a SOAP fault', async () => {
    const { sim } = await setup();
    const cms = await signCms(new TextEncoder().encode(buildTra('wsfe', now)), otherKey, id.certificatePem);
    const call = buildLoginCms(toBase64(cms));
    const res = await sim.send({ target: 'wsaa-homo', operation: call.operation, soapAction: call.soapAction, body: call.body });
    expect(res.status).toBe(500);
    expect(res.body).toContain('ns1:cms.sign.invalid');
    expect(res.body).toContain('Firma inválida o algoritmo no soportado');
  });

  it('an expired or future-dated TRA is cms.bad', async () => {
    const { sim } = await setup();
    for (const when of [new Date(now.getTime() - 86_400_000), new Date(now.getTime() + 3600_000)]) {
      const cms = await signCms(new TextEncoder().encode(buildTra('wsfe', when)), id.privateKey, id.certificatePem);
      const call = buildLoginCms(toBase64(cms));
      const res = await sim.send({ target: 'wsaa-homo', operation: call.operation, soapAction: call.soapAction, body: call.body });
      expect(res.status).toBe(500);
      expect(res.body).toContain('ns1:cms.bad');
      expect(res.body).toContain('Ticket de acceso vencido o no válido');
    }
  });

  it('the login failure surfaces as AfipSoapFault through the client', async () => {
    const store = new MemStore();
    const sim = new SimulatedAfip({ store, latencyMs: [0, 0], clock: () => new Date(now.getTime() + 3 * 86_400_000) });
    const wsaa = new WsaaClient(sim, new MemCache(), () => now);
    // the sim clock is 3 days ahead of the TRA, so the TRA is expired
    await expect(wsaa.getTicket('homo', id, 'wsfe')).rejects.toBeInstanceOf(AfipSoapFault);
  });

  it('state survives a new instance over the same store', async () => {
    const store = new MemStore();
    const a = await setup({ store });
    const r = await a.wsfe.solicitarCae(a.auth, req());
    expect(store.saves).toBeGreaterThan(0);
    const b = await setup({ store });
    expect(await b.wsfe.ultimoAutorizado(b.auth, 3, 6)).toBe(1);
    expect((await b.wsfe.consultar(b.auth, 6, 1, 3)).cae).toBe(r.cae);
    // tokens issued by the first instance still work on the second
    expect(await b.wsfe.ultimoAutorizado(a.auth, 3, 6)).toBe(1);
  });

  it('two live instances over one store never issue the same number', async () => {
    const store = new MemStore();
    const a = await setup({ store });
    const b = await setup({ store });
    expect((await a.wsfe.solicitarCae(a.auth, req())).resultado).toBe('A');
    expect(await b.wsfe.ultimoAutorizado(b.auth, 3, 6)).toBe(1);
    const second = await b.wsfe.solicitarCae(b.auth, req({ cbteNro: 2 }));
    expect(second.resultado).toBe('A');
    expect(await a.wsfe.ultimoAutorizado(a.auth, 3, 6)).toBe(2);
  });

  it('dummy, puntos de venta and condiciones de IVA', async () => {
    const { wsfe, auth } = await setup();
    expect(await wsfe.dummy()).toEqual({ appServer: 'OK', dbServer: 'OK', authServer: 'OK' });
    expect(await wsfe.puntosDeVenta(auth)).toEqual([{ nro: 3, emisionTipo: 'CAE - Ventanilla', bloqueado: false, fchBaja: null }]);
    const ids = async (c: 'A' | 'B' | 'C') => (await wsfe.condicionesIvaReceptor(auth, c)).map((x) => x.id);
    expect(await ids('A')).toEqual([1, 6, 13, 16]);
    expect(await ids('B')).toEqual([4, 5, 7, 8, 9, 10, 15]);
    expect((await ids('C')).length).toBe(11);
    expect((await wsfe.condicionesIvaReceptor(auth, 'A'))[0].clase).toBe('A');
  });

  it('getPersona_v2 answers from the padron map or faults', async () => {
    const persona: PadronPersona = {
      cuit: '20123456786', razonSocial: 'PEREZ, JUAN', domicilio: 'AV SANTA FE 1234, PALERMO', emitterCondition: 'MONO', receiverCondId: 6,
    };
    const { sim, ticket } = await setup({ padron: { '20123456786': persona } });
    const pc = new PadronClient(sim, 'homo');
    const got = await pc.getPersona(ticket, CUIT, '20123456786');
    expect(got.cuit).toBe('20123456786');
    expect(got.emitterCondition).toBe('MONO');
    expect(got.razonSocial).toBe('PEREZ, JUAN');
    await expect(pc.getPersona(ticket, CUIT, '20999999999')).rejects.toMatchObject({ faultString: 'No existe persona con ese Id' });
  });

  it('rejects a body whose operation does not match the declared one', async () => {
    const { sim, auth } = await setup();
    const res = await sim.send({
      target: 'wsfe-homo', operation: 'FEDummy', soapAction: '',
      body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/"><soap:Body><ar:FECompUltimoAutorizado><ar:Auth><ar:Token>${auth.token}</ar:Token></ar:Auth></ar:FECompUltimoAutorizado></soap:Body></soap:Envelope>`,
    });
    expect(res.status).toBe(500);
  });
});
