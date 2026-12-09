import { tr } from '../../core/i18n/tr';
import { EmitterCondition } from '../invoice-rules';
import { AfipParseError } from './errors';
import { elementsOf, escapeXml, parseSoap, SoapCall, textOf } from './xml';

export function buildGetPersonaV2(token: string, sign: string, cuitRepresentada: string, idPersona: string): SoapCall {
  return {
    operation: 'getPersona_v2',
    soapAction: '""',
    body:
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a5="http://a5.soap.ws.server.puc.sr/"><soapenv:Header/><soapenv:Body>' +
      `<a5:getPersona_v2><token>${escapeXml(token)}</token><sign>${escapeXml(sign)}</sign><cuitRepresentada>${escapeXml(cuitRepresentada)}</cuitRepresentada><idPersona>${escapeXml(idPersona)}</idPersona></a5:getPersona_v2>` +
      '</soapenv:Body></soapenv:Envelope>',
  };
}

export interface PadronPersona {
  cuit: string;
  razonSocial: string;
  domicilio: string;
  emitterCondition: EmitterCondition | null;
  receiverCondId: number;
}

export function parseGetPersonaV2(xml: string): PadronPersona {
  const d = parseSoap(xml);
  const gen = elementsOf(d, 'datosGenerales')[0];
  if (!gen) throw new AfipParseError(tr('Persona no encontrada en el padrón'));

  const razon = textOf(gen, 'razonSocial');
  const razonSocial = razon || [textOf(gen, 'apellido'), textOf(gen, 'nombre')].filter(Boolean).join(', ');

  const dom = elementsOf(gen, 'domicilioFiscal')[0];
  const domicilio = dom
    ? ['direccion', 'localidad', 'descripcionProvincia']
        .map((k) => textOf(dom, k))
        .filter(Boolean)
        .join(', ')
    : '';

  const general = elementsOf(d, 'datosRegimenGeneral')[0];
  const impuestos = general
    ? elementsOf(general, 'impuesto').map((i) => Number(textOf(i, 'idImpuesto')))
    : [];

  let emitterCondition: EmitterCondition | null = null;
  let receiverCondId = 5;
  if (elementsOf(d, 'datosMonotributo').length) {
    emitterCondition = 'MONO';
    receiverCondId = 6;
  } else if (impuestos.includes(30)) {
    emitterCondition = 'RI';
    receiverCondId = 1;
  } else if (impuestos.includes(32)) {
    emitterCondition = 'EXENTO';
    receiverCondId = 4;
  }

  return {
    cuit: textOf(gen, 'idPersona') ?? '',
    razonSocial,
    domicilio,
    emitterCondition,
    receiverCondId,
  };
}
