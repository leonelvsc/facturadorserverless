import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import {
  certificateMatchesKey,
  createSelfSignedCertificate,
  parseCertificate,
} from './certificates';
import { SubjectInput } from './csr';
import { exportPkcs8, generateExtractableKeyPair, importSigningKey } from './keys';
import { derToPem, pemToDer, toHex } from './pem';

const DEMO: SubjectInput = {
  cuit: '30712345671',
  razonSocial: 'Almacén El Faro S.R.L. (DEMO)',
  alias: 'facturador-demo',
};
const DAY_MS = 86_400_000;

/** Number of attributes in each RDN SET of an encoded Name (pkijs flattens RDNs when parsing). */
function rdnSetSizes(name: pkijs.RelativeDistinguishedNames): number[] {
  const seq = asn1js.fromBER(name.valueBeforeDecode).result as asn1js.Sequence;
  return seq.valueBlock.value.map((set) => (set as asn1js.Set).valueBlock.value.length);
}

describe('certificates', () => {
  let keys: CryptoKeyPair;
  let other: CryptoKeyPair;
  let pem: string;
  const now = new Date('2026-12-05T15:00:00.000Z');

  beforeAll(async () => {
    keys = await generateExtractableKeyPair();
    other = await generateExtractableKeyPair();
    pem = await createSelfSignedCertificate(keys, DEMO, 730, now);
  });

  it('creates a PEM self-signed X.509 v3 certificate signed with SHA-256/RSA', async () => {
    expect(pem.startsWith('-----BEGIN CERTIFICATE-----\n')).toBe(true);
    const cert = pkijs.Certificate.fromBER(pemToDer(pem));
    expect(cert.version).toBe(2);
    expect(cert.signatureAlgorithm.algorithmId).toBe('1.2.840.113549.1.1.11');
    expect(cert.issuer.isEqual(cert.subject)).toBe(true);
    expect(await cert.verify()).toBe(true);
    const bc = cert.extensions?.find((e) => e.extnID === '2.5.29.19');
    expect((bc?.parsedValue as pkijs.BasicConstraints | undefined)?.cA).toBe(false);
    const serial = cert.serialNumber.valueBlock.valueHexView;
    expect(serial[0] & 0x80).toBe(0); // positive
    expect(serial.length).toBeGreaterThanOrEqual(8);
  });

  it('uses PrintableString for C and serialNumber, UTF8String for O and CN', () => {
    const cert = pkijs.Certificate.fromBER(pemToDer(pem));
    const kinds = cert.subject.typesAndValues.map(
      (tv) =>
        `${tv.type}:${tv.value instanceof asn1js.PrintableString ? 'P' : tv.value instanceof asn1js.Utf8String ? 'U' : '?'}`,
    );
    expect(kinds).toEqual(['2.5.4.6:P', '2.5.4.10:U', '2.5.4.3:U', '2.5.4.5:P']);
    expect(rdnSetSizes(cert.subject)).toEqual([1, 1, 1, 1]);
    expect(rdnSetSizes(cert.issuer)).toEqual([1, 1, 1, 1]);
  });

  it('parses the certificate info', async () => {
    const info = await parseCertificate(pem);
    expect(info.subject).toEqual({
      cn: 'facturador-demo',
      o: 'Almacén El Faro S.R.L. (DEMO)',
      serialNumber: 'CUIT 30712345671',
      cuit: '30712345671',
    });
    expect(info.selfSigned).toBe(true);
    expect(info.issuer).toBe(
      'C=AR, O=Almacén El Faro S.R.L. (DEMO), CN=facturador-demo, serialNumber=CUIT 30712345671',
    );
    expect(info.notBefore.toISOString()).toBe('2026-12-05T15:00:00.000Z');
    expect(info.notAfter.getTime() - info.notBefore.getTime()).toBe(730 * DAY_MS);
    expect(info.serialHex).toMatch(/^[0-7][0-9a-f]+$/);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
    expect(info.spkiSha256Hex).toBe(toHex(digest));
  });

  it('gives each certificate a random serial', async () => {
    const again = await parseCertificate(await createSelfSignedCertificate(keys, DEMO, 730, now));
    expect(again.serialHex).not.toBe((await parseCertificate(pem)).serialHex);
  });

  it('honours validDays and works with a non-extractable private key', async () => {
    const priv = await importSigningKey(await exportPkcs8(keys.privateKey));
    const short = await createSelfSignedCertificate(
      { privateKey: priv, publicKey: keys.publicKey },
      DEMO,
      10,
      now,
    );
    const info = await parseCertificate(short);
    expect(info.notAfter.getTime() - info.notBefore.getTime()).toBe(10 * DAY_MS);
    expect(info.selfSigned).toBe(true);
  });

  it('reports selfSigned false for a certificate issued by someone else', async () => {
    const cert = pkijs.Certificate.fromBER(pemToDer(pem));
    cert.issuer = new pkijs.RelativeDistinguishedNames({
      typesAndValues: [
        new pkijs.AttributeTypeAndValue({
          type: '2.5.4.3',
          value: new asn1js.Utf8String({ value: 'Computadores Test' }),
        }),
      ],
    });
    await cert.sign(other.privateKey, 'SHA-256');
    const info = await parseCertificate(
      derToPem(new Uint8Array(cert.toSchema(true).toBER()), 'CERTIFICATE'),
    );
    expect(info.selfSigned).toBe(false);
    expect(info.issuer).toBe('CN=Computadores Test');
    expect(info.subject.cuit).toBe('30712345671');
  });

  it('returns a null CUIT when serialNumber is not "CUIT <11 digits>"', async () => {
    const cert = pkijs.Certificate.fromBER(pemToDer(pem));
    // A fresh Name: a parsed one is re-emitted from its original bytes, ignoring edits.
    cert.subject = new pkijs.RelativeDistinguishedNames({
      typesAndValues: [
        new pkijs.AttributeTypeAndValue({
          type: '2.5.4.3',
          value: new asn1js.Utf8String({ value: 'x' }),
        }),
        new pkijs.AttributeTypeAndValue({
          type: '2.5.4.5',
          value: new asn1js.PrintableString({ value: 'XYZ 123' }),
        }),
      ],
    });
    cert.issuer = cert.subject;
    await cert.sign(keys.privateKey, 'SHA-256');
    const info = await parseCertificate(
      derToPem(new Uint8Array(cert.toSchema(true).toBER()), 'CERTIFICATE'),
    );
    expect(info.subject.serialNumber).toBe('XYZ 123');
    expect(info.subject.cuit).toBeNull();
  });

  it('matches the certificate against public keys', async () => {
    expect(await certificateMatchesKey(pem, keys.publicKey)).toBe(true);
    expect(await certificateMatchesKey(pem, other.publicKey)).toBe(false);
  });

  it('returns false instead of throwing for keys it cannot read', async () => {
    const priv = await importSigningKey(await exportPkcs8(keys.privateKey));
    expect(await certificateMatchesKey(pem, priv)).toBe(false);
    const spki = await crypto.subtle.exportKey('spki', keys.publicKey);
    const hidden = await crypto.subtle.importKey(
      'spki',
      spki,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    await expect(certificateMatchesKey(pem, hidden)).resolves.toBe(false);
  });
});
