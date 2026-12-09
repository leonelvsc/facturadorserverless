import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import {
  OID_COMMON_NAME,
  OID_COUNTRY,
  OID_ORGANIZATION,
  OID_SERIAL_NUMBER,
  SubjectInput,
  buildSubject,
} from './csr';
import { SIGNING_ALGORITHM } from './keys';
import { derToPem, pemToDer, toHex } from './pem';
import { ensurePkiEngine } from './pki-engine';

export interface CertificateInfo {
  subject: {
    cn: string | null;
    o: string | null;
    serialNumber: string | null;
    cuit: string | null;
  };
  issuer: string;
  serialHex: string;
  notBefore: Date;
  notAfter: Date;
  spkiSha256Hex: string;
  selfSigned: boolean;
}

const DAY_MS = 86_400_000;
const OID_BASIC_CONSTRAINTS = '2.5.29.19';

const RDN_SHORT_NAMES: Record<string, string> = {
  [OID_COUNTRY]: 'C',
  [OID_ORGANIZATION]: 'O',
  '2.5.4.11': 'OU',
  [OID_COMMON_NAME]: 'CN',
  [OID_SERIAL_NUMBER]: 'serialNumber',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
};

/** RFC 5280: UTCTime through 2049, GeneralizedTime from 2050. */
function x509Time(d: Date): pkijs.Time {
  return new pkijs.Time({ type: d.getUTCFullYear() < 2050 ? 0 : 1, value: d });
}

/** 16 random bytes, first byte forced into 0x01..0x7f: positive and minimally encoded. */
function randomSerial(): asn1js.Integer {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[0] = b[0] & 0x7f || 0x01;
  return new asn1js.Integer({ valueHex: b });
}

/** Demo-only certificate: issuer = subject, random serial, SHA-256/RSA, basicConstraints CA:false. */
export async function createSelfSignedCertificate(
  keys: { privateKey: CryptoKey; publicKey: CryptoKey },
  s: SubjectInput,
  validDays = 730,
  now = new Date(),
): Promise<string> {
  ensurePkiEngine();
  const name = buildSubject(s);
  const basicConstraints = new pkijs.BasicConstraints({ cA: false });
  const cert = new pkijs.Certificate({
    version: 2,
    serialNumber: randomSerial(),
    issuer: name,
    subject: name,
    notBefore: x509Time(now),
    notAfter: x509Time(new Date(now.getTime() + validDays * DAY_MS)),
    extensions: [
      new pkijs.Extension({
        extnID: OID_BASIC_CONSTRAINTS,
        critical: true,
        extnValue: basicConstraints.toSchema().toBER(),
        parsedValue: basicConstraints,
      }),
    ],
  });
  await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
  await cert.sign(keys.privateKey, 'SHA-256');
  return derToPem(new Uint8Array(cert.toSchema().toBER()), 'CERTIFICATE');
}

/** The string value, or `#<hex DER>` (RFC 4514 style) for a non-string attribute. */
function attributeText(v: pkijs.AttributeValueType): string {
  const raw: unknown = v.valueBlock.value;
  return typeof raw === 'string' ? raw : `#${toHex(new Uint8Array(v.toBER()))}`;
}

function rdnValue(name: pkijs.RelativeDistinguishedNames, oid: string): string | null {
  const tv = name.typesAndValues.find((t) => t.type === oid);
  return tv ? attributeText(tv.value) : null;
}

function formatName(name: pkijs.RelativeDistinguishedNames): string {
  return name.typesAndValues
    .map((t) => `${RDN_SHORT_NAMES[t.type] ?? t.type}=${attributeText(t.value)}`)
    .join(', ');
}

async function sha256Hex(data: BufferSource): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

/** Summary of an already-parsed certificate (shared with the CMS decoder). */
export async function describeCertificate(cert: pkijs.Certificate): Promise<CertificateInfo> {
  ensurePkiEngine();
  const serialNumber = rdnValue(cert.subject, OID_SERIAL_NUMBER);
  const cuit = /^CUIT (\d{11})$/.exec(serialNumber?.trim() ?? '')?.[1] ?? null;
  const selfSigned = cert.issuer.isEqual(cert.subject) && (await cert.verify().catch(() => false));
  return {
    subject: {
      cn: rdnValue(cert.subject, OID_COMMON_NAME),
      o: rdnValue(cert.subject, OID_ORGANIZATION),
      serialNumber,
      cuit,
    },
    issuer: formatName(cert.issuer),
    serialHex: toHex(cert.serialNumber.valueBlock.valueHexView),
    notBefore: cert.notBefore.value,
    notAfter: cert.notAfter.value,
    spkiSha256Hex: await sha256Hex(cert.subjectPublicKeyInfo.toSchema().toBER()),
    selfSigned,
  };
}

export function parseCertificate(pem: string): Promise<CertificateInfo> {
  return describeCertificate(pkijs.Certificate.fromBER(pemToDer(pem)));
}

/**
 * True when the certificate's RSA public key (n, e) equals `publicKey`. A key that cannot be read
 * (non-extractable, a private key, another algorithm) is reported as not matching instead of throwing.
 */
export async function certificateMatchesKey(pem: string, publicKey: CryptoKey): Promise<boolean> {
  ensurePkiEngine();
  const cert = pkijs.Certificate.fromBER(pemToDer(pem));
  try {
    const certKey = await crypto.subtle.importKey(
      'spki',
      cert.subjectPublicKeyInfo.toSchema().toBER(),
      SIGNING_ALGORITHM,
      true,
      ['verify'],
    );
    const [a, b] = await Promise.all([
      crypto.subtle.exportKey('jwk', certKey),
      crypto.subtle.exportKey('jwk', publicKey),
    ]);
    return a.kty === 'RSA' && a.kty === b.kty && a.n === b.n && a.e === b.e;
  } catch {
    return false; // not an RSA certificate key, or a key we cannot read: it cannot be shown to match
  }
}
