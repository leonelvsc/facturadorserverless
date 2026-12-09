import { AfipParseError, AfipServiceError } from './errors';
import {
  caeApproved, caeErrors, caeRejected, compConsultar, compConsultarNotFound, condicionIva, dummy,
  ptosVenta, ptosVentaNone, ultimoAutorizado,
} from './fixtures';
import {
  buildCaeSolicitar, buildCompConsultar, buildCondicionIvaReceptor, buildDummy, buildPtosVenta,
  buildUltimoAutorizado, CaeRequest, parseCaeSolicitar, parseCompConsultar, parseCondicionIvaReceptor,
  parseDummy, parsePtosVenta, parseUltimoAutorizado, WsfeAuth,
} from './wsfe-codec';

import { computeInvoiceTotals } from '../invoice-rules';

const auth: WsfeAuth = { token: 'TK', sign: 'SG', cuit: '30712345671' };
const req: CaeRequest = {
  ptoVta: 3, cbteTipo: 6, concepto: 1, docTipo: 99, docNro: '0', cbteNro: 142, cbteFch: '20261205',
  condicionIvaReceptorId: 5,
  totals: {
    total: 5055000, neto: 4177686, iva: 877314, exento: 0, noGravado: 0,
    alicuotas: [{ ivaId: 5, base: 4177686, importe: 877314 }],
  },
};
const ENV_OPEN =
  '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/"><soap:Body>';

describe('wsfe-codec builders', () => {
  it('Ruling 18: a Factura C sends ImpNeto = total and zero ImpTotConc, ImpOpEx and ImpIVA, with no Iva', () => {
    const totals = computeInvoiceTotals(
      [
        { unitPriceCents: 100000, qtyMilli: 1500, iva: { kind: 'gravado', ivaId: 5 } },
        { unitPriceCents: 30000, qtyMilli: 1000, iva: { kind: 'exento' } },
        { unitPriceCents: 20000, qtyMilli: 1000, iva: { kind: 'no_gravado' } },
      ],
      'C',
    );
    const body = buildCaeSolicitar(auth, { ...req, cbteTipo: 11, totals }).body;
    expect(body).toContain(
      '<ar:ImpTotal>2000.00</ar:ImpTotal><ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>2000.00</ar:ImpNeto><ar:ImpOpEx>0.00</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>0.00</ar:ImpIVA>',
    );
    expect(body).not.toContain('<ar:Iva>');
  });

  it('builds FECAESolicitar in WSDL order', () => {
    const c = buildCaeSolicitar(auth, req);
    expect(c.operation).toBe('FECAESolicitar');
    expect(c.soapAction).toBe('"http://ar.gov.afip.dif.FEV1/FECAESolicitar"');
    expect(c.body.startsWith(ENV_OPEN)).toBe(true);
    const parts = [
      '<ar:Auth><ar:Token>TK</ar:Token><ar:Sign>SG</ar:Sign><ar:Cuit>30712345671</ar:Cuit></ar:Auth>',
      '<ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>3</ar:PtoVta><ar:CbteTipo>6</ar:CbteTipo></ar:FeCabReq>',
      '<ar:Concepto>1</ar:Concepto><ar:DocTipo>99</ar:DocTipo><ar:DocNro>0</ar:DocNro><ar:CbteDesde>142</ar:CbteDesde><ar:CbteHasta>142</ar:CbteHasta><ar:CbteFch>20261205</ar:CbteFch><ar:ImpTotal>50550.00</ar:ImpTotal><ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>41776.86</ar:ImpNeto><ar:ImpOpEx>0.00</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>8773.14</ar:ImpIVA><ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>5</ar:CondicionIVAReceptorId><ar:Iva><ar:AlicIva><ar:Id>5</ar:Id><ar:BaseImp>41776.86</ar:BaseImp><ar:Importe>8773.14</ar:Importe></ar:AlicIva></ar:Iva>',
    ];
    let at = -1;
    for (const p of parts) {
      const i = c.body.indexOf(p);
      expect(i, p).toBeGreaterThan(at);
      at = i;
    }
  });

  it('omits Iva for letter C (no alicuotas)', () => {
    const c = buildCaeSolicitar(auth, { ...req, cbteTipo: 11, totals: { ...req.totals, iva: 0, alicuotas: [] } });
    expect(c.body).not.toContain('<ar:Iva>');
    expect(c.body).toContain('<ar:ImpIVA>0.00</ar:ImpIVA>');
  });

  it('puts CbtesAsoc between CondicionIVAReceptorId and Iva', () => {
    const c = buildCaeSolicitar(auth, {
      ...req, cbtesAsoc: [{ tipo: 6, ptoVta: 3, nro: 142, cuit: '30712345671', cbteFch: '20261205' }],
    });
    expect(c.body).toContain(
      '<ar:CondicionIVAReceptorId>5</ar:CondicionIVAReceptorId><ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>6</ar:Tipo><ar:PtoVta>3</ar:PtoVta><ar:Nro>142</ar:Nro><ar:Cuit>30712345671</ar:Cuit><ar:CbteFch>20261205</ar:CbteFch></ar:CbteAsoc></ar:CbtesAsoc><ar:Iva>',
    );
  });

  it('builds the other operations', () => {
    expect(buildDummy().body).toBe(ENV_OPEN + '<ar:FEDummy/></soap:Body></soap:Envelope>');
    expect(buildDummy().soapAction).toBe('"http://ar.gov.afip.dif.FEV1/FEDummy"');
    const a = '<ar:Auth><ar:Token>TK</ar:Token><ar:Sign>SG</ar:Sign><ar:Cuit>30712345671</ar:Cuit></ar:Auth>';
    expect(buildUltimoAutorizado(auth, 3, 6).body).toContain(
      `<ar:FECompUltimoAutorizado>${a}<ar:PtoVta>3</ar:PtoVta><ar:CbteTipo>6</ar:CbteTipo></ar:FECompUltimoAutorizado>`,
    );
    expect(buildCompConsultar(auth, 6, 142, 3).body).toContain(
      `<ar:FECompConsultar>${a}<ar:FeCompConsReq><ar:CbteTipo>6</ar:CbteTipo><ar:CbteNro>142</ar:CbteNro><ar:PtoVta>3</ar:PtoVta></ar:FeCompConsReq></ar:FECompConsultar>`,
    );
    expect(buildPtosVenta(auth).body).toContain(`<ar:FEParamGetPtosVenta>${a}</ar:FEParamGetPtosVenta>`);
    expect(buildCondicionIvaReceptor(auth, 'B').body).toContain(
      `<ar:FEParamGetCondicionIvaReceptor>${a}<ar:ClaseCmp>B</ar:ClaseCmp></ar:FEParamGetCondicionIvaReceptor>`,
    );
    expect(buildPtosVenta(auth).soapAction).toBe('"http://ar.gov.afip.dif.FEV1/FEParamGetPtosVenta"');
  });
});

describe('wsfe-codec parsers', () => {
  it('parses dummy and ultimo autorizado', () => {
    expect(parseDummy(dummy)).toEqual({ appServer: 'OK', dbServer: 'OK', authServer: 'OK' });
    expect(parseUltimoAutorizado(ultimoAutorizado)).toBe(141);
  });

  it('parses CAE approved, rejected and errors', () => {
    expect(parseCaeSolicitar(caeApproved)).toEqual({
      resultado: 'A', cbteDesde: 142, cae: '76491234567890', caeFchVto: '20261215', observaciones: [], errors: [],
    });
    const r = parseCaeSolicitar(caeRejected);
    expect(r.resultado).toBe('R');
    expect(r.cae).toBeNull();
    expect(r.caeFchVto).toBeNull();
    expect(r.observaciones[0].code).toBe(10016);
    const e = parseCaeSolicitar(caeErrors);
    expect(e.errors[0].code).toBe(600);
    expect(e.resultado).toBe('R');
    expect(e.cae).toBeNull();
  });

  it('rejects a CAE response with neither detail nor errors', () => {
    const empty = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><FECAESolicitarResponse><FECAESolicitarResult/></FECAESolicitarResponse></soap:Body></soap:Envelope>';
    expect(() => parseCaeSolicitar(empty)).toThrow(AfipParseError);
  });

  it('throws AfipParseError on missing or non-numeric numeric fields', () => {
    expect(() => parseCaeSolicitar(caeApproved.replace('<CbteDesde>142</CbteDesde>', '<CbteDesde>abc</CbteDesde>'))).toThrow(AfipParseError);
    expect(() => parseCaeSolicitar(caeErrors.replace('<Code>600</Code>', '<Code>x</Code>'))).toThrow(AfipParseError);
    expect(() => parseUltimoAutorizado(ultimoAutorizado.replace('<CbteNro>141</CbteNro>', '<CbteNro></CbteNro>'))).toThrow(AfipParseError);
    expect(() => parsePtosVenta(ptosVenta.replace('<Nro>3</Nro>', '<Nro>q</Nro>'))).toThrow(AfipParseError);
    expect(() => parseCondicionIvaReceptor(condicionIva.replace('<Id>1</Id>', ''))).toThrow(AfipParseError);
  });

  it('parses FECompConsultar', () => {
    expect(parseCompConsultar(compConsultar)).toEqual({
      found: true, cae: '76491234567890', caeFchVto: '20261215', docNro: '0', impTotal: 5055000,
      cbteFch: '20261205', errors: [],
    });
    const nf = parseCompConsultar(compConsultarNotFound);
    expect(nf.found).toBe(false);
    expect(nf.errors[0].code).toBe(602);
    expect(nf.cae).toBeNull();
  });

  it('parses points of sale and treats 602 as empty', () => {
    expect(parsePtosVenta(ptosVenta)).toEqual([{ nro: 3, emisionTipo: 'CAE', bloqueado: false, fchBaja: null }]);
    expect(parsePtosVenta(ptosVentaNone)).toEqual([]);
  });

  it('throws AfipServiceError on Errors/Err for ultimo autorizado and ptos venta', () => {
    expect(() => parseUltimoAutorizado(caeErrors.replaceAll('FECAESolicitar', 'FECompUltimoAutorizado'))).toThrow(
      AfipServiceError,
    );
    expect(() => parsePtosVenta(caeErrors)).toThrow(AfipServiceError);
  });

  it('parses condicion IVA receptor', () => {
    const l = parseCondicionIvaReceptor(condicionIva);
    expect(l).toHaveLength(3);
    expect(l[1]).toEqual({ id: 5, desc: 'Consumidor Final', clase: 'B' });
  });
});
