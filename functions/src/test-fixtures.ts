import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';

/**
 * Throwaway certificate authorities for the relay tests, made anew on every run: no key is ever written down. Not AFIP,
 * never trusted in production. Every certificate is valid from 2026-01-01T00:00:00Z to 2028-01-01T00:00:00Z.
 *
 * Just enough DER (X.690) to write an X.509 v3 certificate (RFC 5280); node:crypto reads certificates but does not make them.
 */

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const sequence = (...parts: Uint8Array[]): Buffer => der(0x30, ...parts);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, 'hex'));
const printable = (text: string): Buffer => der(0x13, Buffer.from(text, 'latin1'));
const utcTime = (text: string): Buffer => der(0x17, Buffer.from(text, 'latin1'));

const SHA256_WITH_RSA = sequence(oid('2a864886f70d01010b'), der(0x05));
const ATTRIBUTES = { C: '550406', O: '55040a', serialNumber: '550405', CN: '550403' } as const;
/** basicConstraints, critical: CA. */
const IS_CA = sequence(oid('551d13'), der(0x01, Buffer.from([0xff])), der(0x04, sequence(der(0x01, Buffer.from([0xff])))));

type Name = Partial<Record<keyof typeof ATTRIBUTES, string>>;
interface Keys {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

const name = (n: Name): Buffer =>
  sequence(...Object.entries(n).map(([k, v]) => der(0x31, sequence(oid(ATTRIBUTES[k as keyof typeof ATTRIBUTES]), printable(v)))));

const pem = (label: string, bytes: Buffer): string => `-----BEGIN ${label}-----\n${bytes.toString('base64').match(/.{1,64}/g)?.join('\n')}\n-----END ${label}-----\n`;

function certificate(o: { subject: Name; keys: Keys; issuer: Name; signer: Keys; ca?: boolean }): string {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, with no leading zeros
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    SHA256_WITH_RSA,
    name(o.issuer),
    sequence(utcTime('260101000000Z'), utcTime('280101000000Z')),
    name(o.subject),
    o.keys.publicKey.export({ type: 'spki', format: 'der' }),
    ...(o.ca ? [der(0xa3, sequence(IS_CA))] : []),
  );
  return pem('CERTIFICATE', sequence(tbs, SHA256_WITH_RSA, der(0x03, Buffer.from([0]), sign('sha256', tbs, o.signer.privateKey))));
}

const rsa = (): Keys => generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyPem = (keys: Keys): string => keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const ROOT: Name = { C: 'AR', O: 'Test', CN: 'Test Root' };
const INTERMEDIATE: Name = { C: 'AR', O: 'Test', CN: 'Test Intermediate' };
const OTHER_ROOT: Name = { C: 'AR', O: 'Other', CN: 'Other Root' };
const LEAF: Name = { C: 'AR', serialNumber: 'CUIT 20111111112', CN: 'facturador-test' };

const rootKeys = rsa();
const intermediateKeys = rsa();
const otherKeys = rsa();
const leafKeys = rsa();
const ecKeys: Keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });

export const TEST_ROOT = certificate({ subject: ROOT, keys: rootKeys, issuer: ROOT, signer: rootKeys, ca: true });
export const TEST_INTERMEDIATE = certificate({ subject: INTERMEDIATE, keys: intermediateKeys, issuer: ROOT, signer: rootKeys, ca: true });

/** Issued by TEST_INTERMEDIATE; same key as FOREIGN_LEAF and FORGED_LEAF. */
export const TEST_LEAF = certificate({ subject: LEAF, keys: leafKeys, issuer: INTERMEDIATE, signer: intermediateKeys });
export const TEST_LEAF_KEY = keyPem(leafKeys);
/** Same key and subject as TEST_LEAF, issued by an unrelated root. */
export const FOREIGN_LEAF = certificate({ subject: LEAF, keys: leafKeys, issuer: OTHER_ROOT, signer: otherKeys });
/** Same key as TEST_LEAF; issuer name is "Test Intermediate" but it was signed by a different key. */
export const FORGED_LEAF = certificate({ subject: LEAF, keys: leafKeys, issuer: INTERMEDIATE, signer: otherKeys });
/** An EC P-256 leaf issued by TEST_INTERMEDIATE. */
export const EC_LEAF = certificate({ subject: { C: 'AR', CN: 'ec-test' }, keys: ecKeys, issuer: INTERMEDIATE, signer: intermediateKeys });
export const EC_LEAF_KEY = keyPem(ecKeys);

// A second chain, whose leaves carry no CUIT (or a serialNumber that is not one). Both leaves share ID_LEAF_KEY.
const ID_ISSUER: Name = { C: 'AR', O: 'Test2', CN: 'Test Intermediate 2' };
const idIssuerKeys = rsa();
const idLeafKeys = rsa();
export const ID_INTERMEDIATE = certificate({ subject: ID_ISSUER, keys: idIssuerKeys, issuer: { C: 'AR', O: 'Test2', CN: 'Test Root 2' }, signer: rsa(), ca: true });
/** Subject without a serialNumber. */
export const NO_CUIT_LEAF = certificate({ subject: { C: 'AR', CN: 'no-cuit-test' }, keys: idLeafKeys, issuer: ID_ISSUER, signer: idIssuerKeys });
/** Subject serialNumber is "DNI 12345678". */
export const DNI_LEAF = certificate({ subject: { C: 'AR', serialNumber: 'DNI 12345678', CN: 'other-id-test' }, keys: idLeafKeys, issuer: ID_ISSUER, signer: idIssuerKeys });
export const ID_LEAF_KEY = keyPem(idLeafKeys);
