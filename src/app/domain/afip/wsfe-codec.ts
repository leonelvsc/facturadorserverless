import { tr } from '../../core/i18n/tr';
import { Cents, fromAfipAmount, toAfipAmount } from '../money';
import { InvoiceTotals } from '../invoice-rules';
import { AfipMessage, AfipParseError, AfipServiceError } from './errors';
import { elementsOf, escapeXml, intOf, messagesOf, parseSoap, SoapCall, textOf } from './xml';

const NS = 'http://ar.gov.afip.dif.FEV1/';

export interface WsfeAuth {
  token: string;
  sign: string;
  cuit: string;
}

export interface CbteAsoc {
  tipo: number;
  ptoVta: number;
  nro: number;
  cuit: string;
  cbteFch: string;
}

export interface CaeRequest {
  ptoVta: number;
  cbteTipo: number;
  concepto: 1;
  docTipo: number;
  docNro: string;
  cbteNro: number;
  cbteFch: string;
  totals: InvoiceTotals;
  condicionIvaReceptorId: number;
  cbtesAsoc?: CbteAsoc[];
}

export interface CaeResult {
  resultado: 'A' | 'R' | 'P';
  cbteDesde: number;
  cae: string | null;
  caeFchVto: string | null;
  observaciones: AfipMessage[];
  errors: AfipMessage[];
}

export interface CompConsulta {
  found: boolean;
  cae: string | null;
  caeFchVto: string | null;
  docNro: string | null;
  impTotal: Cents | null;
  cbteFch: string | null;
  errors: AfipMessage[];
}

const el = (name: string, value: string | number): string => `<ar:${name}>${escapeXml(String(value))}</ar:${name}>`;

function call(op: string, inner: string): SoapCall {
  return {
    operation: op,
    soapAction: `"${NS}${op}"`,
    body:
      `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${NS}"><soap:Body>` +
      `${inner}</soap:Body></soap:Envelope>`,
  };
}

const authXml = (a: WsfeAuth): string => `<ar:Auth>${el('Token', a.token)}${el('Sign', a.sign)}${el('Cuit', a.cuit)}</ar:Auth>`;

export function buildDummy(): SoapCall {
  return call('FEDummy', '<ar:FEDummy/>');
}

export function buildUltimoAutorizado(a: WsfeAuth, ptoVta: number, cbteTipo: number): SoapCall {
  return call(
    'FECompUltimoAutorizado',
    `<ar:FECompUltimoAutorizado>${authXml(a)}${el('PtoVta', ptoVta)}${el('CbteTipo', cbteTipo)}</ar:FECompUltimoAutorizado>`,
  );
}

export function buildCaeSolicitar(a: WsfeAuth, r: CaeRequest): SoapCall {
  const t = r.totals;
  const asoc = r.cbtesAsoc?.length
    ? '<ar:CbtesAsoc>' +
      r.cbtesAsoc
        .map(
          (c) =>
            `<ar:CbteAsoc>${el('Tipo', c.tipo)}${el('PtoVta', c.ptoVta)}${el('Nro', c.nro)}${el('Cuit', c.cuit)}${el('CbteFch', c.cbteFch)}</ar:CbteAsoc>`,
        )
        .join('') +
      '</ar:CbtesAsoc>'
    : '';
  const iva = t.alicuotas.length
    ? '<ar:Iva>' +
      t.alicuotas
        .map(
          (x) =>
            `<ar:AlicIva>${el('Id', x.ivaId)}${el('BaseImp', toAfipAmount(x.base))}${el('Importe', toAfipAmount(x.importe))}</ar:AlicIva>`,
        )
        .join('') +
      '</ar:Iva>'
    : '';
  const det =
    el('Concepto', r.concepto) +
    el('DocTipo', r.docTipo) +
    el('DocNro', r.docNro) +
    el('CbteDesde', r.cbteNro) +
    el('CbteHasta', r.cbteNro) +
    el('CbteFch', r.cbteFch) +
    el('ImpTotal', toAfipAmount(t.total)) +
    el('ImpTotConc', toAfipAmount(t.noGravado)) +
    el('ImpNeto', toAfipAmount(t.neto)) +
    el('ImpOpEx', toAfipAmount(t.exento)) +
    el('ImpTrib', toAfipAmount(0)) +
    el('ImpIVA', toAfipAmount(t.iva)) +
    el('MonId', 'PES') +
    el('MonCotiz', 1) +
    el('CondicionIVAReceptorId', r.condicionIvaReceptorId) +
    asoc +
    iva;
  return call(
    'FECAESolicitar',
    `<ar:FECAESolicitar>${authXml(a)}<ar:FeCAEReq><ar:FeCabReq>${el('CantReg', 1)}${el('PtoVta', r.ptoVta)}${el('CbteTipo', r.cbteTipo)}</ar:FeCabReq>` +
      `<ar:FeDetReq><ar:FECAEDetRequest>${det}</ar:FECAEDetRequest></ar:FeDetReq></ar:FeCAEReq></ar:FECAESolicitar>`,
  );
}

export function buildCompConsultar(a: WsfeAuth, cbteTipo: number, cbteNro: number, ptoVta: number): SoapCall {
  return call(
    'FECompConsultar',
    `<ar:FECompConsultar>${authXml(a)}<ar:FeCompConsReq>${el('CbteTipo', cbteTipo)}${el('CbteNro', cbteNro)}${el('PtoVta', ptoVta)}</ar:FeCompConsReq></ar:FECompConsultar>`,
  );
}

export function buildPtosVenta(a: WsfeAuth): SoapCall {
  return call('FEParamGetPtosVenta', `<ar:FEParamGetPtosVenta>${authXml(a)}</ar:FEParamGetPtosVenta>`);
}

export function buildCondicionIvaReceptor(a: WsfeAuth, claseCmp: 'A' | 'B' | 'C'): SoapCall {
  return call(
    'FEParamGetCondicionIvaReceptor',
    `<ar:FEParamGetCondicionIvaReceptor>${authXml(a)}${el('ClaseCmp', claseCmp)}</ar:FEParamGetCondicionIvaReceptor>`,
  );
}

export function parseDummy(xml: string): { appServer: string; dbServer: string; authServer: string } {
  const d = parseSoap(xml);
  return {
    appServer: textOf(d, 'AppServer') ?? '',
    dbServer: textOf(d, 'DbServer') ?? '',
    authServer: textOf(d, 'AuthServer') ?? '',
  };
}

export function parseUltimoAutorizado(xml: string): number {
  const d = parseSoap(xml);
  const errors = messagesOf(d, 'Err');
  if (errors.length) throw new AfipServiceError(errors);
  return intOf(textOf(d, 'CbteNro'), 'CbteNro');
}

const orNull = (s: string | null): string | null => (s ? s : null);

export function parseCaeSolicitar(xml: string): CaeResult {
  const d = parseSoap(xml);
  const errors = messagesOf(d, 'Err');
  const det = elementsOf(d, 'FECAEDetResponse')[0];
  if (!det) {
    if (!errors.length) throw new AfipParseError(tr('Respuesta sin FECAEDetResponse ni Errors'));
    return { resultado: 'R', cbteDesde: 0, cae: null, caeFchVto: null, observaciones: [], errors };
  }
  const res = textOf(det, 'Resultado');
  return {
    resultado: res === 'A' || res === 'P' ? res : 'R',
    cbteDesde: intOf(textOf(det, 'CbteDesde'), 'CbteDesde'),
    cae: orNull(textOf(det, 'CAE')),
    caeFchVto: orNull(textOf(det, 'CAEFchVto')),
    observaciones: messagesOf(det, 'Obs'),
    errors,
  };
}

export function parseCompConsultar(xml: string): CompConsulta {
  const d = parseSoap(xml);
  const errors = messagesOf(d, 'Err');
  const r = elementsOf(d, 'ResultGet')[0];
  if (!r) {
    return { found: false, cae: null, caeFchVto: null, docNro: null, impTotal: null, cbteFch: null, errors };
  }
  const total = textOf(r, 'ImpTotal');
  return {
    found: true,
    cae: orNull(textOf(r, 'CodAutorizacion')),
    caeFchVto: orNull(textOf(r, 'FchVto')),
    docNro: textOf(r, 'DocNro'),
    impTotal: total === null ? null : fromAfipAmount(total),
    cbteFch: textOf(r, 'CbteFch'),
    errors,
  };
}

export function parsePtosVenta(
  xml: string,
): { nro: number; emisionTipo: string; bloqueado: boolean; fchBaja: string | null }[] {
  const d = parseSoap(xml);
  const errors = messagesOf(d, 'Err');
  if (errors.length) {
    if (errors.every((e) => e.code === 602)) return [];
    throw new AfipServiceError(errors);
  }
  return elementsOf(d, 'PtoVenta').map((p) => {
    const baja = textOf(p, 'FchBaja');
    return {
      nro: intOf(textOf(p, 'Nro'), 'Nro'),
      emisionTipo: textOf(p, 'EmisionTipo') ?? '',
      bloqueado: textOf(p, 'Bloqueado') === 'S',
      fchBaja: baja && baja !== 'NULL' ? baja : null,
    };
  });
}

export function parseCondicionIvaReceptor(xml: string): { id: number; desc: string; clase: string }[] {
  const d = parseSoap(xml);
  const errors = messagesOf(d, 'Err');
  if (errors.length) throw new AfipServiceError(errors);
  return elementsOf(d, 'CondicionIvaReceptor').map((c) => ({
    id: intOf(textOf(c, 'Id'), 'Id'),
    desc: textOf(c, 'Desc') ?? '',
    clase: textOf(c, 'Cmp_Clase') ?? '',
  }));
}
