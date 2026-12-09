import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { tr } from '../core/i18n/tr';
import { isValidCuit, normalizeCuit } from '../domain/cuit';
import { derToPem } from './pem';
import { ensurePkiEngine } from './pki-engine';

export interface SubjectInput {
  cuit: string;
  razonSocial: string;
  alias: string;
}

export const OID_COUNTRY = '2.5.4.6';
export const OID_ORGANIZATION = '2.5.4.10';
export const OID_COMMON_NAME = '2.5.4.3';
export const OID_SERIAL_NUMBER = '2.5.4.5';

/** X.520 upper bound for organizationName and commonName (ub-organization-name, ub-common-name). */
export const SUBJECT_MAX_CHARS = 64;

/** Trimmed value, or a clear Spanish error when it is empty or longer than 64 characters (code points). */
function subjectText(value: string, what: string, empty: string): string {
  const v = value.trim();
  if (!v) throw new Error(empty);
  const length = [...v].length;
  if (length > SUBJECT_MAX_CHARS) {
    throw new Error(tr('{0} puede tener hasta {1} caracteres para el certificado (tiene {2}).', what, SUBJECT_MAX_CHARS, length));
  }
  return v;
}

/**
 * `C=AR, O=<razón social>, CN=<alias>, serialNumber=CUIT <11 digits>`, one attribute per RDN;
 * C and serialNumber as PrintableString, O and CN as UTF8String.
 */
export function buildSubject(s: SubjectInput): pkijs.RelativeDistinguishedNames {
  const cuit = normalizeCuit(s.cuit);
  if (!isValidCuit(cuit)) throw new Error(tr('CUIT inválido: {0}', s.cuit));
  const o = subjectText(s.razonSocial, tr('La razón social'), tr('Falta la razón social de la empresa.'));
  const cn = subjectText(s.alias, tr('El alias'), tr('Falta el alias del certificado.'));
  const attributes: [string, pkijs.AttributeValueType][] = [
    [OID_COUNTRY, new asn1js.PrintableString({ value: 'AR' })],
    [OID_ORGANIZATION, new asn1js.Utf8String({ value: o })],
    [OID_COMMON_NAME, new asn1js.Utf8String({ value: cn })],
    [OID_SERIAL_NUMBER, new asn1js.PrintableString({ value: `CUIT ${cuit}` })],
  ];
  // pkijs 4 would encode typesAndValues as ONE multi-valued RDN (C=AR+O=...+CN=...). Encode each
  // attribute in its own SET instead and parse it back: pkijs then re-emits these exact bytes.
  const name = new asn1js.Sequence({
    value: attributes.map(
      ([type, value]) =>
        new asn1js.Set({ value: [new pkijs.AttributeTypeAndValue({ type, value }).toSchema()] }),
    ),
  });
  return new pkijs.RelativeDistinguishedNames({ schema: asn1js.fromBER(name.toBER()).result });
}

/** PKCS#10 request (PEM) signed with SHA-256/RSA; the private key may be non-extractable. */
export async function createCsr(
  keys: { privateKey: CryptoKey; publicKey: CryptoKey },
  s: SubjectInput,
): Promise<string> {
  ensurePkiEngine();
  const csr = new pkijs.CertificationRequest({
    version: 0,
    subject: buildSubject(s),
    attributes: [],
  });
  await csr.subjectPublicKeyInfo.importKey(keys.publicKey);
  await csr.sign(keys.privateKey, 'SHA-256');
  return derToPem(new Uint8Array(csr.toSchema().toBER()), 'CERTIFICATE REQUEST');
}
