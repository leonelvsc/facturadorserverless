import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { buildTra } from '../domain/afip/tra';
import { createSelfSignedCertificate } from './certificates';
import { decodeCms, signCms, verifyCms } from './cms';
import { exportPkcs8, generateExtractableKeyPair, importSigningKey } from './keys';

const DEMO = {
  cuit: '30712345671',
  razonSocial: 'Almacén El Faro S.R.L. (DEMO)',
  alias: 'facturador-demo',
};

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

describe('cms', () => {
  const now = new Date('2026-12-05T15:00:00.000Z');
  const tra = new TextEncoder().encode(buildTra('wsfe', now));
  let signingKey: CryptoKey;
  let certPem: string;
  let der: Uint8Array<ArrayBuffer>;

  beforeAll(async () => {
    const pair = await generateExtractableKeyPair();
    signingKey = await importSigningKey(await exportPkcs8(pair.privateKey));
    certPem = await createSelfSignedCertificate(
      { privateKey: signingKey, publicKey: pair.publicKey },
      DEMO,
      730,
      now,
    );
    der = await signCms(tra, signingKey, certPem, now);
  });

  it('signs with a non-extractable key and verifies, returning the attached TRA', async () => {
    expect(signingKey.extractable).toBe(false);
    const r = await verifyCms(der);
    expect(r.valid).toBe(true);
    expect(Array.from(r.content)).toEqual(Array.from(tra));
    expect(r.signerCertificatePem).toBe(certPem);
  });

  it('fails verification when one content byte is flipped', async () => {
    const bad = der.slice();
    const at = indexOf(bad, tra);
    expect(at).toBeGreaterThan(0);
    bad[at + 60] ^= 0x01;
    const r = await verifyCms(bad);
    expect(r.valid).toBe(false);
  });

  it('fails verification when the signature is altered', async () => {
    const bad = der.slice();
    bad[bad.length - 5] ^= 0x01; // the signature value is the last field
    expect((await verifyCms(bad)).valid).toBe(false);
  });

  it('reports garbage as invalid instead of throwing', async () => {
    const r = await verifyCms(new Uint8Array([1, 2, 3, 4]));
    expect(r).toEqual({ valid: false, content: new Uint8Array(), signerCertificatePem: null });
  });

  it('has the AFIP CMS shape (DER, attached id-data, SHA-256, issuerAndSerialNumber)', () => {
    const ci = pkijs.ContentInfo.fromBER(der);
    expect(ci.contentType).toBe('1.2.840.113549.1.7.2');
    const sd = new pkijs.SignedData({ schema: ci.content });
    expect(sd.version).toBe(1);
    expect(sd.digestAlgorithms.map((a) => a.algorithmId)).toEqual(['2.16.840.1.101.3.4.2.1']);
    expect(sd.encapContentInfo.eContentType).toBe('1.2.840.113549.1.7.1');
    const eContent = sd.encapContentInfo.eContent as asn1js.OctetString;
    expect(eContent.idBlock.isConstructed).toBe(false); // primitive OCTET STRING, as DER requires
    expect(sd.certificates?.length).toBe(1);
    expect(sd.signerInfos.length).toBe(1);
    const si = sd.signerInfos[0];
    expect(si.version).toBe(1);
    expect(si.sid).toBeInstanceOf(pkijs.IssuerAndSerialNumber);
    expect(si.digestAlgorithm.algorithmId).toBe('2.16.840.1.101.3.4.2.1');
    expect(si.signatureAlgorithm.algorithmId).toBe('1.2.840.113549.1.1.11');
    expect(si.signedAttrs?.attributes.map((a) => a.type)).toEqual([
      '1.2.840.113549.1.9.3',
      '1.2.840.113549.1.9.5',
      '1.2.840.113549.1.9.4',
    ]);
    // Definite-length encoding throughout: re-encoding yields the same bytes.
    expect(Array.from(new Uint8Array(ci.toSchema().toBER()))).toEqual(Array.from(der));
  });

  it('decodes a summary for the debug view', async () => {
    const s = await decodeCms(der);
    expect(s.sizeBytes).toBe(der.length);
    expect(s.contentType).toBe('signedData');
    expect(s.encapContentType).toBe('data');
    expect(s.digestAlgorithm).toBe('SHA-256');
    expect(s.signatureAlgorithm).toBe('sha256WithRSAEncryption');
    expect(s.signedAttributes.map((a) => a.name)).toEqual([
      'contentType',
      'signingTime',
      'messageDigest',
    ]);
    expect(s.signedAttributes.map((a) => a.oid)).toEqual([
      '1.2.840.113549.1.9.3',
      '1.2.840.113549.1.9.5',
      '1.2.840.113549.1.9.4',
    ]);
    expect(s.signedAttributes[0].value).toBe('data (1.2.840.113549.1.7.1)');
    expect(s.signedAttributes[1].value).toBe('2026-12-05T15:00:00.000Z');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', tra));
    expect(s.signedAttributes[2].value).toBe(
      Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
    );
    expect(s.signatureHex).toMatch(/^[0-9a-f]{512}$/);
    expect(s.contentText).toContain('<service>wsfe</service>');
    expect(s.signer?.subject.cuit).toBe('30712345671');
  });
});
