import { padronMono, padronRI } from './fixtures';
import { buildGetPersonaV2, parseGetPersonaV2 } from './padron-codec';

describe('padron-codec', () => {
  it('builds getPersona_v2 with unqualified children', () => {
    const c = buildGetPersonaV2('T', 'S', '30712345671', '20123456786');
    // Like WSAA: the two quote characters, never an empty header (AFIP and the relay refuse that).
    expect(c.soapAction).toBe('""');
    expect(c.body).toContain('xmlns:a5="http://a5.soap.ws.server.puc.sr/"');
    expect(c.body).toContain(
      '<a5:getPersona_v2><token>T</token><sign>S</sign><cuitRepresentada>30712345671</cuitRepresentada><idPersona>20123456786</idPersona></a5:getPersona_v2>',
    );
  });

  it('maps a responsable inscripto', () => {
    const p = parseGetPersonaV2(padronRI);
    expect(p.emitterCondition).toBe('RI');
    expect(p.receiverCondId).toBe(1);
    expect(p.razonSocial).toBe('FACTURADOR DEMO SA');
    expect(p.cuit).toBe('30712345671');
    expect(p.domicilio).toBe('AV SANTA FE 1234, PALERMO, CAPITAL FEDERAL');
  });

  it('maps a monotributista, falling back to apellido, nombre', () => {
    const p = parseGetPersonaV2(padronMono);
    expect(p.emitterCondition).toBe('MONO');
    expect(p.receiverCondId).toBe(6);
    expect(p.razonSocial).toBe('PEREZ, JUAN');
  });
});
