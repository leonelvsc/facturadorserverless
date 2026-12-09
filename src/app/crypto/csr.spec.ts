import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { SubjectInput, createCsr } from './csr';
import { exportPkcs8, generateExtractableKeyPair, importSigningKey } from './keys';
import { pemToDer } from './pem';

const DEMO: SubjectInput = {
  cuit: '30712345671',
  razonSocial: 'Almacén El Faro S.R.L. (DEMO)',
  alias: 'facturador-demo',
};

/** Number of attributes in each RDN SET of an encoded Name (pkijs flattens RDNs when parsing). */
function rdnSetSizes(name: pkijs.RelativeDistinguishedNames): number[] {
  const seq = asn1js.fromBER(name.valueBeforeDecode).result as asn1js.Sequence;
  return seq.valueBlock.value.map((set) => (set as asn1js.Set).valueBlock.value.length);
}

function rdn(csr: pkijs.CertificationRequest) {
  return csr.subject.typesAndValues.map((tv) => ({
    type: tv.type,
    value: (tv.value as asn1js.BaseStringBlock).valueBlock.value,
    printable: tv.value instanceof asn1js.PrintableString,
    utf8: tv.value instanceof asn1js.Utf8String,
  }));
}

describe('createCsr', () => {
  let keys: CryptoKeyPair;

  beforeAll(async () => {
    keys = await generateExtractableKeyPair();
  });

  it('produces a PEM PKCS#10 that parses and verifies', async () => {
    const pem = await createCsr(keys, DEMO);
    expect(pem.startsWith('-----BEGIN CERTIFICATE REQUEST-----\n')).toBe(true);
    expect(pem.trimEnd().endsWith('-----END CERTIFICATE REQUEST-----')).toBe(true);
    const csr = pkijs.CertificationRequest.fromBER(pemToDer(pem));
    expect(await csr.verify()).toBe(true);
    expect(csr.version).toBe(0);
    expect(csr.signatureAlgorithm.algorithmId).toBe('1.2.840.113549.1.1.11'); // sha256WithRSAEncryption
  });

  it('has subject C=AR, O, CN, serialNumber=CUIT with the right string types', async () => {
    const csr = pkijs.CertificationRequest.fromBER(pemToDer(await createCsr(keys, DEMO)));
    expect(rdn(csr)).toEqual([
      { type: '2.5.4.6', value: 'AR', printable: true, utf8: false },
      { type: '2.5.4.10', value: 'Almacén El Faro S.R.L. (DEMO)', printable: false, utf8: true },
      { type: '2.5.4.3', value: 'facturador-demo', printable: false, utf8: true },
      { type: '2.5.4.5', value: 'CUIT 30712345671', printable: true, utf8: false },
    ]);
    // Four single-valued RDNs, not one multi-valued RDN "C=AR+O=...+CN=...+serialNumber=...".
    expect(rdnSetSizes(csr.subject)).toEqual([1, 1, 1, 1]);
  });

  it('carries the public key of the pair and an (empty) attributes field', async () => {
    const der = pemToDer(await createCsr(keys, DEMO));
    const csr = pkijs.CertificationRequest.fromBER(der);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));
    expect(Array.from(new Uint8Array(csr.subjectPublicKeyInfo.toSchema().toBER()))).toEqual(
      Array.from(spki),
    );
    // CertificationRequestInfo ::= SEQUENCE { version, subject, subjectPKInfo, attributes [0] }
    const info = (asn1js.fromBER(der).result as asn1js.Sequence).valueBlock
      .value[0] as asn1js.Sequence;
    const attrs = info.valueBlock.value[3] as asn1js.Constructed;
    expect(info.valueBlock.value.length).toBe(4);
    expect([attrs.idBlock.tagClass, attrs.idBlock.tagNumber]).toEqual([3, 0]);
    expect(attrs.valueBlock.value.length).toBe(0);
  });

  it('signs with a non-extractable private key', async () => {
    const priv = await importSigningKey(await exportPkcs8(keys.privateKey));
    const pem = await createCsr({ privateKey: priv, publicKey: keys.publicKey }, DEMO);
    expect(await pkijs.CertificationRequest.fromBER(pemToDer(pem)).verify()).toBe(true);
  });

  it('normalizes a formatted CUIT and rejects an invalid one', async () => {
    const csr = pkijs.CertificationRequest.fromBER(
      pemToDer(await createCsr(keys, { ...DEMO, cuit: '30-71234567-1' })),
    );
    expect(rdn(csr)[3].value).toBe('CUIT 30712345671');
    await expect(createCsr(keys, { ...DEMO, cuit: '30712345672' })).rejects.toThrow(/CUIT/);
  });

  it('requires O and CN to be non-empty and at most 64 characters', async () => {
    await expect(createCsr(keys, { ...DEMO, razonSocial: '  ' })).rejects.toThrow(/razón social/);
    await expect(createCsr(keys, { ...DEMO, razonSocial: 'x'.repeat(65) })).rejects.toThrow(/64/);
    await expect(createCsr(keys, { ...DEMO, alias: '' })).rejects.toThrow(/alias/);
    await expect(createCsr(keys, { ...DEMO, alias: 'a'.repeat(65) })).rejects.toThrow(/64/);
    // 64 characters (code points, accents included) is fine.
    const o = 'Ñ'.repeat(64);
    const csr = pkijs.CertificationRequest.fromBER(
      pemToDer(await createCsr(keys, { ...DEMO, razonSocial: o, alias: 'b'.repeat(64) })),
    );
    expect(rdn(csr)[1].value).toBe(o);
  });
});
