import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { tr } from '../core/i18n/tr';
import { CertificateInfo, describeCertificate } from './certificates';
import { bufferSource, derToPem, pemToDer, toHex } from './pem';
import { ensurePkiEngine } from './pki-engine';

export interface CmsSummary {
  sizeBytes: number;
  contentType: string;
  encapContentType: string;
  digestAlgorithm: string;
  signatureAlgorithm: string;
  signer: CertificateInfo | null;
  signedAttributes: { name: string; oid: string; value: string }[];
  signatureHex: string;
  contentText: string;
}

const OID_DATA = '1.2.840.113549.1.7.1';
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_CONTENT_TYPE = '1.2.840.113549.1.9.3';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const OID_SIGNING_TIME = '1.2.840.113549.1.9.5';

const OID_NAMES: Record<string, string> = {
  [OID_DATA]: 'data',
  [OID_SIGNED_DATA]: 'signedData',
  [OID_CONTENT_TYPE]: 'contentType',
  [OID_MESSAGE_DIGEST]: 'messageDigest',
  [OID_SIGNING_TIME]: 'signingTime',
  '1.3.14.3.2.26': 'SHA-1',
  '2.16.840.1.101.3.4.2.1': 'SHA-256',
  '2.16.840.1.101.3.4.2.2': 'SHA-384',
  '2.16.840.1.101.3.4.2.3': 'SHA-512',
  '1.2.840.113549.1.1.1': 'rsaEncryption',
  '1.2.840.113549.1.1.5': 'sha1WithRSAEncryption',
  '1.2.840.113549.1.1.11': 'sha256WithRSAEncryption',
  '1.2.840.113549.1.1.12': 'sha384WithRSAEncryption',
  '1.2.840.113549.1.1.13': 'sha512WithRSAEncryption',
};

const oidName = (oid: string): string => OID_NAMES[oid] ?? oid;

/** RFC 5652 signingTime: UTCTime through 2049, GeneralizedTime from 2050. */
function signingTimeValue(d: Date): asn1js.UTCTime {
  return d.getUTCFullYear() < 2050
    ? new asn1js.UTCTime({ valueDate: d })
    : new asn1js.GeneralizedTime({ valueDate: d });
}

/**
 * CMS SignedData for WSAA loginCms, DER-encoded: content attached as id-data, SHA-256,
 * sha256WithRSAEncryption, signer certificate included, sid = issuerAndSerialNumber,
 * signed attributes contentType + signingTime + messageDigest. Works with a non-extractable key.
 */
export async function signCms(
  content: Uint8Array,
  privateKey: CryptoKey,
  certificatePem: string,
  signingTime = new Date(),
): Promise<Uint8Array<ArrayBuffer>> {
  ensurePkiEngine();
  const cert = pkijs.Certificate.fromBER(pemToDer(certificatePem));
  const digest = await crypto.subtle.digest('SHA-256', bufferSource(content));

  const encapContentInfo = new pkijs.EncapsulatedContentInfo({ eContentType: OID_DATA });
  // Assigned after construction: the constructor would re-wrap it as a constructed (BER-only) OCTET STRING.
  encapContentInfo.eContent = new asn1js.OctetString({ valueHex: bufferSource(content) });

  const signedData = new pkijs.SignedData({
    version: 1,
    encapContentInfo,
    certificates: [cert],
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({
          issuer: cert.issuer,
          serialNumber: cert.serialNumber,
        }),
        // Already in DER SET OF order (encodings sort as contentType < signingTime < messageDigest).
        signedAttrs: new pkijs.SignedAndUnsignedAttributes({
          type: 0,
          attributes: [
            new pkijs.Attribute({
              type: OID_CONTENT_TYPE,
              values: [new asn1js.ObjectIdentifier({ value: OID_DATA })],
            }),
            new pkijs.Attribute({
              type: OID_SIGNING_TIME,
              values: [signingTimeValue(signingTime)],
            }),
            new pkijs.Attribute({
              type: OID_MESSAGE_DIGEST,
              values: [new asn1js.OctetString({ valueHex: digest })],
            }),
          ],
        }),
      }),
    ],
  });
  await signedData.sign(privateKey, 0, 'SHA-256');

  const contentInfo = new pkijs.ContentInfo({
    contentType: OID_SIGNED_DATA,
    content: signedData.toSchema(true),
  });
  return new Uint8Array(contentInfo.toSchema().toBER());
}

function parseSignedData(der: Uint8Array): pkijs.SignedData {
  const ci = pkijs.ContentInfo.fromBER(bufferSource(der));
  if (ci.contentType !== OID_SIGNED_DATA) throw new Error(tr('El CMS no es SignedData'));
  return new pkijs.SignedData({ schema: ci.content });
}

function attachedContent(sd: pkijs.SignedData): Uint8Array<ArrayBuffer> {
  const e = sd.encapContentInfo.eContent;
  return e instanceof asn1js.OctetString ? new Uint8Array(e.getValue()) : new Uint8Array();
}

function signerCertificate(sd: pkijs.SignedData): pkijs.Certificate | null {
  const sid = sd.signerInfos[0]?.sid;
  if (!(sid instanceof pkijs.IssuerAndSerialNumber)) return null;
  for (const c of sd.certificates ?? []) {
    if (
      c instanceof pkijs.Certificate &&
      c.issuer.isEqual(sid.issuer) &&
      c.serialNumber.isEqual(sid.serialNumber)
    ) {
      return c;
    }
  }
  return null;
}

/** RFC 5652 §11.1: the signed contentType attribute must equal eContentType (pkijs only checks presence). */
function contentTypeMatches(sd: pkijs.SignedData): boolean {
  const attrs = sd.signerInfos[0]?.signedAttrs?.attributes;
  if (!attrs) return true;
  const v = attrs.find((a) => a.type === OID_CONTENT_TYPE)?.values[0];
  return v instanceof asn1js.ObjectIdentifier && v.getValue() === sd.encapContentInfo.eContentType;
}

/**
 * Checks the first signer's signature over the signed attributes and the messageDigest over the
 * attached content. It does not validate the certificate chain or validity dates.
 * Malformed input gives `valid: false` instead of throwing.
 */
export async function verifyCms(
  der: Uint8Array,
): Promise<{
  valid: boolean;
  content: Uint8Array<ArrayBuffer>;
  signerCertificatePem: string | null;
}> {
  ensurePkiEngine();
  let sd: pkijs.SignedData;
  try {
    sd = parseSignedData(der);
  } catch {
    return { valid: false, content: new Uint8Array(), signerCertificatePem: null };
  }
  const content = attachedContent(sd);
  const cert = signerCertificate(sd);
  const signerCertificatePem = cert
    ? derToPem(new Uint8Array(cert.toSchema().toBER()), 'CERTIFICATE')
    : null;
  let valid: boolean;
  try {
    valid =
      cert !== null &&
      contentTypeMatches(sd) &&
      (await sd.verify({ signer: 0, checkChain: false }));
  } catch {
    // pkijs throws SignedDataVerifyError for a digest mismatch or a missing attribute.
    valid = false;
  }
  return { valid, content, signerCertificatePem };
}

function attributeValue(attr: pkijs.Attribute): string {
  const v = attr.values[0];
  if (attr.type === OID_CONTENT_TYPE && v instanceof asn1js.ObjectIdentifier) {
    const oid = v.getValue();
    return `${oidName(oid)} (${oid})`;
  }
  if (attr.type === OID_SIGNING_TIME && v instanceof asn1js.UTCTime) {
    return v.toDate().toISOString();
  }
  if (attr.type === OID_MESSAGE_DIGEST && v instanceof asn1js.OctetString) {
    return toHex(v.valueBlock.valueHexView);
  }
  return v ? toHex(new Uint8Array(v.toBER())) : '';
}

/** Human-readable summary for the debug view. Throws on input that is not CMS SignedData. */
export async function decodeCms(der: Uint8Array): Promise<CmsSummary> {
  ensurePkiEngine();
  const sd = parseSignedData(der);
  const si = sd.signerInfos[0];
  const cert = signerCertificate(sd);
  return {
    sizeBytes: der.length,
    contentType: oidName(OID_SIGNED_DATA),
    encapContentType: oidName(sd.encapContentInfo.eContentType),
    digestAlgorithm: si ? oidName(si.digestAlgorithm.algorithmId) : '',
    signatureAlgorithm: si ? oidName(si.signatureAlgorithm.algorithmId) : '',
    signer: cert ? await describeCertificate(cert) : null,
    signedAttributes: (si?.signedAttrs?.attributes ?? []).map((a) => ({
      name: oidName(a.type),
      oid: a.type,
      value: attributeValue(a),
    })),
    signatureHex: si ? toHex(si.signature.valueBlock.valueHexView) : '',
    contentText: new TextDecoder().decode(attachedContent(sd)),
  };
}
