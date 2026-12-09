import { AfipSoapFault } from './errors';
import { loginCmsFault, loginCmsResponse } from './fixtures';
import { escapeXml } from './xml';
import { buildLoginCms, extractLoginCmsIn0, parseLoginCmsResponse } from './wsaa-codec';

describe('wsaa-codec', () => {
  it('escapes xml', () => {
    expect(escapeXml('<a&"b\'>')).toBe('&lt;a&amp;&quot;b&apos;&gt;');
  });

  it('builds loginCms', () => {
    const c = buildLoginCms('QUJD');
    expect(c.operation).toBe('loginCms');
    // The header must be the two quote characters: AFIP answers an empty one with "no SOAPAction header!" and the
    // relay refuses it (400) before forwarding.
    expect(c.soapAction).toBe('""');
    expect(c.body).toBe(
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>QUJD</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>',
    );
    expect(extractLoginCmsIn0(c.body)).toBe('QUJD');
    expect(extractLoginCmsIn0('<x/>')).toBeNull();
  });

  it('parses the escaped loginTicketResponse', () => {
    const r = parseLoginCmsResponse(loginCmsResponse);
    expect(r.token).toBe('PD94bWwgdmVyc2lvbj0iMS4wIj8+TOKEN');
    expect(r.sign).toBe('SIGNabc123+/=');
    expect(r.generationTime).toBe('2026-12-05T11:50:00.000-03:00');
    expect(r.expirationTime).toBe('2026-12-05T23:50:00.000-03:00');
    expect(r.destination).toBe('SERIALNUMBER=CUIT 30712345671, CN=facturador-demo');
  });

  it('throws AfipSoapFault on a fault', () => {
    try {
      parseLoginCmsResponse(loginCmsFault);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AfipSoapFault);
      const f = e as AfipSoapFault;
      expect(f.faultCode.endsWith('coe.alreadyAuthenticated')).toBe(true);
      expect(f.faultString).toContain('ya posee un TA valido');
    }
  });
});
