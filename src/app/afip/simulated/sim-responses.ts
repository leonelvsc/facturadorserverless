import { PadronPersona } from '../../domain/afip/padron-codec';
import { formatAfipDateTime } from '../../domain/afip/tra';
import { escapeXml } from '../../domain/afip/xml';
import { AfipMessage } from '../../domain/afip/errors';

const FE_NS = 'http://ar.gov.afip.dif.FEV1/';
const WSAA_NS = 'http://wsaa.view.sua.dvadac.desein.afip.gov';
const A5_NS = 'http://a5.soap.ws.server.puc.sr/';
const XML = '<?xml version="1.0" encoding="utf-8"?>';
const ENV_OPEN =
  '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">';

const t = (name: string, value: string | number): string => `<${name}>${escapeXml(String(value))}</${name}>`;

function wsfeEnvelope(now: Date, inner: string): string {
  return (
    `${XML}${ENV_OPEN}<soap:Header><FEHeaderInfo xmlns="${FE_NS}"><ambiente>HomologacionExterno - efetivo</ambiente>` +
    `<fecha>${formatAfipDateTime(now)}</fecha><token>3.0.0</token></FEHeaderInfo></soap:Header><soap:Body>${inner}</soap:Body></soap:Envelope>`
  );
}

function result(op: string, now: Date, inner: string): string {
  return wsfeEnvelope(now, `<${op}Response xmlns="${FE_NS}"><${op}Result>${inner}</${op}Result></${op}Response>`);
}

const errs = (list: AfipMessage[]): string =>
  `<Errors>${list.map((e) => `<Err>${t('Code', e.code)}${t('Msg', e.msg)}</Err>`).join('')}</Errors>`;

/** WSFE-style Errors block for an operation (HTTP 200, as AFIP does). */
export function wsfeErrors(op: string, now: Date, code: number, msg: string): string {
  return result(op, now, errs([{ code, msg }]));
}

/** SOAP 1.1 Fault. `ns1` is declared only when the code is prefixed with it. */
export function soapFault(faultCode: string, faultString: string): string {
  const ns = faultCode.startsWith('ns1:') ? ` xmlns:ns1="${WSAA_NS}"` : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault>` +
    `<faultcode${ns}>${escapeXml(faultCode)}</faultcode><faultstring>${escapeXml(faultString)}</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`
  );
}

export function loginTicketResponse(p: {
  token: string; sign: string; cuit: string; now: Date; expiresAt: Date; uniqueId: number;
}): string {
  const ta =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<loginTicketResponse version="1.0"><header>' +
    '<source>CN=wsaahomo, O=AFIP, C=AR, SERIALNUMBER=CUIT 33693450239</source>' +
    `<destination>SERIALNUMBER=CUIT ${p.cuit}, CN=wsfe</destination>` +
    `<uniqueId>${p.uniqueId}</uniqueId><generationTime>${formatAfipDateTime(p.now)}</generationTime>` +
    `<expirationTime>${formatAfipDateTime(p.expiresAt)}</expirationTime></header>` +
    `<credentials><token>${escapeXml(p.token)}</token><sign>${escapeXml(p.sign)}</sign></credentials></loginTicketResponse>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body>` +
    `<ns1:loginCmsResponse xmlns:ns1="${WSAA_NS}"><ns1:loginCmsReturn>${escapeXml(ta)}</ns1:loginCmsReturn></ns1:loginCmsResponse></soapenv:Body></soapenv:Envelope>`
  );
}

export function dummyResponse(now: Date): string {
  return result('FEDummy', now, '<AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer>');
}

export function ultimoAutorizadoResponse(now: Date, ptoVta: number, cbteTipo: number, nro: number): string {
  return result('FECompUltimoAutorizado', now, t('PtoVta', ptoVta) + t('CbteTipo', cbteTipo) + t('CbteNro', nro));
}

export interface CaeDetail {
  cuit: string;
  ptoVta: number;
  cbteTipo: number;
  concepto: string;
  docTipo: string;
  docNro: string;
  cbteDesde: string;
  cbteHasta: string;
  cbteFch: string;
}

export function caeResponse(
  now: Date,
  d: CaeDetail,
  outcome: { resultado: 'A'; cae: string; caeFchVto: string } | { resultado: 'R'; obs: AfipMessage },
): string {
  const proc = formatAfipDateTime(now).replace(/[-:T]/g, '').slice(0, 14);
  const approved = outcome.resultado === 'A';
  const detail =
    t('Concepto', d.concepto) + t('DocTipo', d.docTipo) + t('DocNro', d.docNro) + t('CbteDesde', d.cbteDesde) +
    t('CbteHasta', d.cbteHasta) + t('CbteFch', d.cbteFch) + t('Resultado', outcome.resultado) +
    (outcome.resultado === 'R'
      ? `<Observaciones><Obs>${t('Code', outcome.obs.code)}${t('Msg', outcome.obs.msg)}</Obs></Observaciones>`
      : '') +
    (approved ? t('CAE', outcome.cae) + t('CAEFchVto', outcome.caeFchVto) : '<CAE></CAE><CAEFchVto></CAEFchVto>');
  return result(
    'FECAESolicitar',
    now,
    `<FeCabResp>${t('Cuit', d.cuit)}${t('PtoVta', d.ptoVta)}${t('CbteTipo', d.cbteTipo)}${t('FchProceso', proc)}` +
      `${t('CantReg', 1)}${t('Resultado', outcome.resultado)}${t('Reproceso', 'N')}</FeCabResp>` +
      `<FeDetResp><FECAEDetResponse>${detail}</FECAEDetResponse></FeDetResp>`,
  );
}

export function compConsultarResponse(
  now: Date,
  r: {
    ptoVta: number; cbteTipo: number; cbteNro: number; cae: string; caeFchVto: string;
    docTipo: number; docNro: string; impTotal: string; cbteFch: string;
  },
): string {
  const proc = formatAfipDateTime(now).replace(/[-:T]/g, '').slice(0, 14);
  return result(
    'FECompConsultar',
    now,
    '<ResultGet>' + t('Concepto', 1) + t('DocTipo', r.docTipo) + t('DocNro', r.docNro) + t('CbteDesde', r.cbteNro) +
      t('CbteHasta', r.cbteNro) + t('CbteFch', r.cbteFch) + t('ImpTotal', r.impTotal) + t('MonId', 'PES') + t('MonCotiz', 1) +
      t('Resultado', 'A') + t('CodAutorizacion', r.cae) + t('EmisionTipo', 'CAE') + t('FchVto', r.caeFchVto) +
      t('FchProceso', proc) + t('PtoVta', r.ptoVta) + t('CbteTipo', r.cbteTipo) + '</ResultGet>',
  );
}

export function ptosVentaResponse(now: Date): string {
  return result(
    'FEParamGetPtosVenta',
    now,
    `<ResultGet><PtoVenta>${t('Nro', 3)}${t('EmisionTipo', 'CAE - Ventanilla')}${t('Bloqueado', 'N')}${t('FchBaja', 'NULL')}</PtoVenta></ResultGet>`,
  );
}

export function condicionIvaResponse(now: Date, items: { id: number; desc: string; clase: string }[]): string {
  return result(
    'FEParamGetCondicionIvaReceptor',
    now,
    '<ResultGet>' +
      items.map((i) => `<CondicionIvaReceptor>${t('Id', i.id)}${t('Desc', i.desc)}${t('Cmp_Clase', i.clase)}</CondicionIvaReceptor>`).join('') +
      '</ResultGet>',
  );
}

export function personaResponse(p: PadronPersona, now: Date): string {
  const regimen =
    p.emitterCondition === 'MONO'
      ? '<datosMonotributo><impuesto><descripcionImpuesto>IVA</descripcionImpuesto><idImpuesto>20</idImpuesto></impuesto></datosMonotributo>'
      : p.emitterCondition === 'RI'
        ? '<datosRegimenGeneral><impuesto><descripcionImpuesto>IVA</descripcionImpuesto><idImpuesto>30</idImpuesto><periodo>200501</periodo></impuesto></datosRegimenGeneral>'
        : p.emitterCondition === 'EXENTO'
          ? '<datosRegimenGeneral><impuesto><descripcionImpuesto>IVA EXENTO</descripcionImpuesto><idImpuesto>32</idImpuesto><periodo>200501</periodo></impuesto></datosRegimenGeneral>'
          : '';
  return (
    `${XML}<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns2:getPersona_v2Response xmlns:ns2="${A5_NS}"><personaReturn>` +
    `<datosGenerales><domicilioFiscal><direccion>${escapeXml(p.domicilio)}</direccion><tipoDomicilio>FISCAL</tipoDomicilio></domicilioFiscal>` +
    `<estadoClave>ACTIVO</estadoClave><idPersona>${escapeXml(p.cuit)}</idPersona><razonSocial>${escapeXml(p.razonSocial)}</razonSocial>` +
    `<tipoClave>CUIT</tipoClave></datosGenerales>${regimen}` +
    `<metadata><fechaHora>${formatAfipDateTime(now)}</fechaHora><servidor>simulado</servidor></metadata></personaReturn></ns2:getPersona_v2Response></soap:Body></soap:Envelope>`
  );
}
