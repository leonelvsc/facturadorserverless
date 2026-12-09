import { tr } from '../../core/i18n/tr';
import { AfipParseError } from './errors';
import { elementsOf, escapeXml, parseSoap, parseXml, SoapCall, textOf } from './xml';

export function buildLoginCms(cmsBase64: string): SoapCall {
  return {
    operation: 'loginCms',
    soapAction: '""',
    body:
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body>' +
      `<wsaa:loginCms><wsaa:in0>${escapeXml(cmsBase64)}</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>`,
  };
}

/** Reads the CMS back out of a request body (used by the simulated AFIP). */
export function extractLoginCmsIn0(body: string): string | null {
  try {
    const el = elementsOf(parseXml(body), 'in0')[0];
    return el ? (el.textContent ?? '').trim() : null;
  } catch {
    return null;
  }
}

export interface LoginTicket {
  token: string;
  sign: string;
  generationTime: string;
  expirationTime: string;
  destination: string;
}

export function parseLoginCmsResponse(xml: string): LoginTicket {
  const outer = parseSoap(xml);
  const inner = textOf(outer, 'loginCmsReturn');
  if (!inner) throw new AfipParseError('loginCmsReturn ausente');
  const ta = parseXml(inner);
  const token = textOf(ta, 'token');
  const sign = textOf(ta, 'sign');
  if (!token || !sign) throw new AfipParseError(tr('Ticket de acceso sin token o sign'));
  return {
    token,
    sign,
    generationTime: textOf(ta, 'generationTime') ?? '',
    expirationTime: textOf(ta, 'expirationTime') ?? '',
    destination: textOf(ta, 'destination') ?? '',
  };
}
