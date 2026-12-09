import { tr } from '../../core/i18n/tr';
import { AfipMessage, AfipParseError, AfipSoapFault } from './errors';

export interface SoapCall {
  operation: string;
  soapAction: string;
  body: string;
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function parseXml(s: string): Document {
  const doc = new DOMParser().parseFromString(s, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new AfipParseError(tr('Respuesta XML inválida'));
  }
  return doc;
}

/** All descendant elements with this local name (namespace-agnostic), in document order. */
export function elementsOf(root: Document | Element, localName: string): Element[] {
  return Array.from(root.getElementsByTagNameNS('*', localName));
}

/** Trimmed text of the first descendant with this local name, or null when absent. */
export function textOf(root: Document | Element, localName: string): string | null {
  const el = elementsOf(root, localName)[0];
  return el ? (el.textContent ?? '').trim() : null;
}

/** Parses a SOAP response, throwing AfipSoapFault when the body is a Fault. */
export function parseSoap(xml: string): Document {
  const doc = parseXml(xml);
  const fault = elementsOf(doc, 'Fault')[0];
  if (fault) {
    throw new AfipSoapFault(textOf(fault, 'faultcode') ?? '', textOf(fault, 'faultstring') ?? '');
  }
  return doc;
}

/** Integer from element text; throws AfipParseError when missing or non-numeric (never NaN). */
export function intOf(text: string | null, what = 'campo'): number {
  if (text === null || !/^-?\d+$/.test(text.trim())) throw new AfipParseError(tr('{0} numérico ausente o inválido', what));
  return Number(text);
}

/** Err/Obs children as {code, msg}. */
export function messagesOf(root: Document | Element, localName: 'Err' | 'Obs'): AfipMessage[] {
  return elementsOf(root, localName).map((e) => ({
    code: intOf(textOf(e, 'Code'), 'Code'),
    msg: textOf(e, 'Msg') ?? '',
  }));
}
