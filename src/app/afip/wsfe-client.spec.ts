import { caeApproved, compConsultar, compConsultarNotFound, dummy, loginCmsFault, ptosVenta, ptosVentaNone, ultimoAutorizado } from '../domain/afip/fixtures';
import { AfipSoapFault } from '../domain/afip/errors';
import { CaeRequest } from '../domain/afip/wsfe-codec';
import { FakeTransport } from './fake-transport.spec-util';
import { AfipTransportError } from './transport';
import { WsfeClient } from './wsfe-client';

const auth = { token: 't', sign: 's', cuit: '30712345671' };

describe('WsfeClient', () => {
  it('ultimoAutorizado returns 141 and targets wsfe-homo', async () => {
    const fake = new FakeTransport().reply(ultimoAutorizado);
    expect(await new WsfeClient(fake, 'homo').ultimoAutorizado(auth, 3, 6)).toBe(141);
    expect(fake.requests[0].target).toBe('wsfe-homo');
    expect(fake.requests[0].operation).toBe('FECompUltimoAutorizado');
  });

  it('solicitarCae returns the approved result', async () => {
    const req = {
      ptoVta: 3, cbteTipo: 6, concepto: 1, docTipo: 99, docNro: '0', cbteNro: 142, cbteFch: '20261205',
      totals: { neto: 0, iva: 0, exento: 0, noGravado: 0, total: 0, alicuotas: [] },
      condicionIvaReceptorId: 5,
    } as unknown as CaeRequest;
    const fake = new FakeTransport().reply(caeApproved);
    const r = await new WsfeClient(fake, 'prod').solicitarCae(auth, req);
    expect(r.resultado).toBe('A');
    expect(r.cae).toBe('76491234567890');
    expect(fake.requests[0].target).toBe('wsfe-prod');
  });

  it('consultar not found gives found false; dummy and ptos work', async () => {
    const fake = new FakeTransport().reply(compConsultarNotFound).reply(compConsultar).reply(dummy).reply(ptosVenta);
    const c = new WsfeClient(fake, 'homo');
    expect((await c.consultar(auth, 6, 142, 3)).found).toBe(false);
    expect((await c.consultar(auth, 6, 142, 3)).found).toBe(true);
    expect((await c.dummy()).appServer).toBe('OK');
    expect((await c.puntosDeVenta(auth))[0].nro).toBe(3);
  });

  it('a non-2xx SOAP fault becomes AfipSoapFault; garbage becomes bad_response', async () => {
    const c1 = new WsfeClient(new FakeTransport().reply(loginCmsFault, 500), 'homo');
    await expect(c1.ultimoAutorizado(auth, 3, 6)).rejects.toBeInstanceOf(AfipSoapFault);
    const c2 = new WsfeClient(new FakeTransport().reply('not xml <', 200), 'homo');
    const err = await c2.dummy().catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('bad_response');
  });

  it('M8: a non-2xx answer that is not a SOAP fault is bad_response, even when it parses', async () => {
    for (const [body, status] of [
      [ptosVentaNone, 502], // a well-formed WSFE body behind a proxy error
      ['<error>timeout</error>', 504], // the relay's own timeout
      [dummy, 404],
    ] as const) {
      const c = new WsfeClient(new FakeTransport().reply(body, status), 'homo');
      const err = await c.puntosDeVenta(auth).catch((e: unknown) => e);
      expect(err, `${status}`).toBeInstanceOf(AfipTransportError);
      expect((err as AfipTransportError).kind).toBe('bad_response');
      expect((err as Error).message).toContain(`HTTP ${status}`);
    }
    const d = new WsfeClient(new FakeTransport().reply(dummy, 503), 'homo');
    await expect(d.dummy()).rejects.toMatchObject({ kind: 'bad_response' });
  });
});
