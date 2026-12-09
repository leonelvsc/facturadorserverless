import { createHash, KeyObject, verify, X509Certificate } from 'node:crypto';
import { AFIP_HOMO_INTERMEDIATE, AFIP_PROD_INTERMEDIATE } from './afip-ca';

/**
 * The relay's certificate gate. Every relayed request carries the
 * workspace certificate, the client time and an RSASSA-PKCS1-v1_5/SHA-256 signature, by that certificate's key, of
 * signingInput(target, soapAction, time, body). Only a certificate issued by AFIP's CA for the target's environment
 * passes.
 */
export const SIGNATURE_VERSION = 'facturador-relay-v2';

/** The WSAA TRA tolerance (the app builds it from now − 10 min to now + 10 min). */
export const MAX_CLOCK_SKEW_MS = 600_000;

const MAX_CERT_BASE64 = 11_000; // about 8 KiB of DER; an AFIP certificate is about 1.3 KiB
const MAX_SIGNATURE_BASE64 = 1_400; // a 8192-bit RSA signature is 1 024 bytes
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TIME = /^\d{1,15}$/;

export type RelayAuthFailure =
  | 'missing_signature'
  | 'malformed_signature'
  | 'clock_skew'
  | 'bad_certificate'
  | 'certificate_expired'
  | 'untrusted_certificate'
  | 'bad_signature';

/**
 * On success, `signer` is the certificate's SHA-256 fingerprint: a key the caller cannot fake, for rate limiting.
 * `cuit` is the 11 digits of the subject's serialNumber when it reads `CUIT <11 digits>` (AFIP puts the taxpayer there),
 * else null.
 */
export type VerifyResult = { ok: true; signer: string; cuit: string | null } | { ok: false; reason: RelayAuthFailure };

export type RelayAuthHeaders = {
  'x-relay-cert': string;
  'x-relay-time': string;
  'x-relay-signature': string;
};

/** Issuing CAs trusted for each environment. A signer must be issued, and signed, by one of them. */
export interface TrustAnchors {
  homo: readonly X509Certificate[];
  prod: readonly X509Certificate[];
}

export interface VerifyInput {
  /** One of the six relay targets, already checked against the allowlist. */
  target: string;
  /** The SOAPAction header as received, already checked against the allowlist. */
  soapAction: string;
  body: string;
  headers: Record<string, string | undefined>;
  now: number;
}

export function signingInput(target: string, soapAction: string, time: string, body: string): string {
  const hash = createHash('sha256').update(body, 'utf8').digest('hex');
  return `${SIGNATURE_VERSION}\n${target}\n${soapAction}\n${time}\n${hash}`;
}

export function trustAnchors(pems: { homo: readonly string[]; prod: readonly string[] }): TrustAnchors {
  const load = (list: readonly string[]) => list.map((p) => new X509Certificate(p));
  return { homo: load(pems.homo), prod: load(pems.prod) };
}

/** Computadores Test (homologación) and Computadores (producción), pinned in afip-ca.ts. */
export const AFIP_TRUST_ANCHORS: TrustAnchors = trustAnchors({ homo: [AFIP_HOMO_INTERMEDIATE], prod: [AFIP_PROD_INTERMEDIATE] });

/** The CUIT in the certificate subject's serialNumber (`CUIT 20111111112`), or null. */
function subjectCuit(cert: X509Certificate): string | null {
  for (const line of cert.subject.split('\n')) {
    const m = /^serialNumber=CUIT (\d{11})$/.exec(line);
    if (m !== null) return m[1];
  }
  return null;
}

const fail = (reason: RelayAuthFailure): VerifyResult => ({ ok: false, reason });

export function verifyRelaySignature(input: VerifyInput, anchors: TrustAnchors): VerifyResult {
  const certB64 = input.headers['x-relay-cert'];
  const time = input.headers['x-relay-time'];
  const sigB64 = input.headers['x-relay-signature'];
  if (!certB64 || !time || !sigB64) return fail('missing_signature');
  if (
    certB64.length > MAX_CERT_BASE64 ||
    sigB64.length > MAX_SIGNATURE_BASE64 ||
    !BASE64.test(certB64) ||
    !BASE64.test(sigB64) ||
    !TIME.test(time)
  ) {
    return fail('malformed_signature');
  }

  if (Math.abs(input.now - Number(time)) > MAX_CLOCK_SKEW_MS) return fail('clock_skew');

  let cert: X509Certificate;
  let publicKey: KeyObject;
  try {
    cert = new X509Certificate(Buffer.from(certB64, 'base64'));
    // Node parses a certificate whose key it cannot load and only throws here, so read it inside the try.
    publicKey = cert.publicKey;
  } catch {
    return fail('bad_certificate');
  }
  if (publicKey.asymmetricKeyType !== 'rsa') return fail('bad_certificate');
  if (cert.ca) return fail('untrusted_certificate');
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  if (!Number.isFinite(from) || !Number.isFinite(to) || input.now < from || input.now > to) return fail('certificate_expired');

  const env = input.target.endsWith('-prod') ? 'prod' : 'homo';
  const issued = anchors[env].some((ca) => cert.checkIssued(ca) && cert.verify(ca.publicKey));
  if (!issued) return fail('untrusted_certificate');

  const data = Buffer.from(signingInput(input.target, input.soapAction, time, input.body), 'utf8');
  let valid = false;
  try {
    valid = verify('sha256', data, publicKey, Buffer.from(sigB64, 'base64'));
  } catch {
    valid = false;
  }
  return valid ? { ok: true, signer: cert.fingerprint256, cuit: subjectCuit(cert) } : fail('bad_signature');
}
