import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { signingInput, trustAnchors, verifyRelaySignature, MAX_CLOCK_SKEW_MS, RelayAuthHeaders } from './signature';
import { DNI_LEAF, EC_LEAF, EC_LEAF_KEY, FOREIGN_LEAF, FORGED_LEAF, ID_INTERMEDIATE, ID_LEAF_KEY, NO_CUIT_LEAF, TEST_INTERMEDIATE, TEST_LEAF, TEST_LEAF_KEY, TEST_ROOT } from './test-fixtures';

const NOW = Date.UTC(2027, 0, 1); // inside the fixtures' validity (2026-01-01 to 2028-01-01)
const BODY = '<soap:Envelope><ar:FEDummy/></soap:Envelope>';
const anchors = trustAnchors({ homo: [TEST_INTERMEDIATE], prod: [] });
const leafKey = createPrivateKey(TEST_LEAF_KEY);

const der64 = (pem: string): string => new X509Certificate(pem).raw.toString('base64');

const ACTION = '"http://ar.gov.afip.dif.FEV1/FEDummy"';

function signed(
  o: { target?: string; soapAction?: string; body?: string; time?: number; cert?: string; key?: Parameters<typeof sign>[2] } = {},
): RelayAuthHeaders {
  const time = String(o.time ?? NOW);
  const input = signingInput(o.target ?? 'wsfe-homo', o.soapAction ?? ACTION, time, o.body ?? BODY);
  return {
    'x-relay-cert': der64(o.cert ?? TEST_LEAF),
    'x-relay-time': time,
    'x-relay-signature': sign('sha256', Buffer.from(input, 'utf8'), o.key ?? leafKey).toString('base64'),
  };
}

const check = (headers: Record<string, string | undefined>, o: { target?: string; soapAction?: string; body?: string; now?: number } = {}) =>
  verifyRelaySignature(
    { target: o.target ?? 'wsfe-homo', soapAction: o.soapAction ?? ACTION, body: o.body ?? BODY, headers, now: o.now ?? NOW },
    anchors,
  );

describe('signingInput', () => {
  it('is the version, target, SOAPAction, time and body hash joined by newlines (shared test vector with the app)', () => {
    assert.equal(
      signingInput('wsfe-homo', '"http://ar.gov.afip.dif.FEV1/FEDummy"', '1796500000000', '<soap/>'),
      'facturador-relay-v2\nwsfe-homo\n"http://ar.gov.afip.dif.FEV1/FEDummy"\n1796500000000\nd2d601801a1fad152b4e8adf4d4a5888415920baffce55b27a8d17a250fec9f2',
    );
  });
});

describe('verifyRelaySignature', () => {
  it('accepts a request signed by a certificate the pinned intermediate issued, naming the signer by fingerprint', () => {
    assert.deepEqual(check(signed()), {
      ok: true,
      signer: new X509Certificate(TEST_LEAF).fingerprint256,
      cuit: '20111111112',
    });
  });

  it('reports the CUIT of the certificate subject serialNumber, or null when it has none or is not "CUIT <11 digits>"', () => {
    const idAnchors = trustAnchors({ homo: [ID_INTERMEDIATE], prod: [] });
    const idKey = createPrivateKey(ID_LEAF_KEY);
    for (const cert of [NO_CUIT_LEAF, DNI_LEAF]) {
      const r = verifyRelaySignature(
        { target: 'wsfe-homo', soapAction: ACTION, body: BODY, headers: signed({ cert, key: idKey }), now: NOW },
        idAnchors,
      );
      assert.deepEqual(r, { ok: true, signer: new X509Certificate(cert).fingerprint256, cuit: null });
    }
  });

  it('accepts a signature made with WebCrypto, the way the browser makes it', async () => {
    const pkcs8 = leafKey.export({ type: 'pkcs8', format: 'der' });
    const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    const time = String(NOW);
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput('wsfe-homo', ACTION, time, BODY)));
    const headers = { 'x-relay-cert': der64(TEST_LEAF), 'x-relay-time': time, 'x-relay-signature': Buffer.from(sig).toString('base64') };
    assert.equal(check(headers).ok, true);
  });

  it('missing_signature when any of the three headers is absent or empty', () => {
    for (const name of ['x-relay-cert', 'x-relay-time', 'x-relay-signature'] as const) {
      assert.deepEqual(check({ ...signed(), [name]: undefined }), { ok: false, reason: 'missing_signature' }, name);
      assert.deepEqual(check({ ...signed(), [name]: '' }), { ok: false, reason: 'missing_signature' }, name);
    }
  });

  it('malformed_signature for bad base64, a non-integer time or oversized values', () => {
    const ok = signed();
    const cases: Record<string, string>[] = [
      { 'x-relay-cert': 'not base64!' },
      { 'x-relay-cert': ok['x-relay-cert'].slice(1) },
      { 'x-relay-signature': '%%%%' },
      { 'x-relay-time': '12a' },
      { 'x-relay-time': '1.5' },
      { 'x-relay-time': '-1' },
      { 'x-relay-time': '9'.repeat(20) },
      { 'x-relay-cert': 'A'.repeat(12_000) },
      { 'x-relay-signature': 'A'.repeat(2_000) },
    ];
    for (const c of cases) assert.deepEqual(check({ ...ok, ...c }), { ok: false, reason: 'malformed_signature' }, JSON.stringify(c).slice(0, 60));
  });

  it('clock_skew beyond 10 minutes either way, accepted at exactly 10 minutes', () => {
    assert.equal(MAX_CLOCK_SKEW_MS, 600_000);
    assert.deepEqual(check(signed({ time: NOW - MAX_CLOCK_SKEW_MS - 1 })), { ok: false, reason: 'clock_skew' });
    assert.deepEqual(check(signed({ time: NOW + MAX_CLOCK_SKEW_MS + 1 })), { ok: false, reason: 'clock_skew' });
    assert.equal(check(signed({ time: NOW - MAX_CLOCK_SKEW_MS })).ok, true);
    assert.equal(check(signed({ time: NOW + MAX_CLOCK_SKEW_MS })).ok, true);
  });

  it('bad_certificate for bytes that are not a certificate, or a key that is not RSA', () => {
    assert.deepEqual(check({ ...signed(), 'x-relay-cert': Buffer.from('hello world, not DER').toString('base64') }), {
      ok: false,
      reason: 'bad_certificate',
    });
    const ec = signed({ cert: EC_LEAF, key: createPrivateKey(EC_LEAF_KEY) });
    assert.deepEqual(check(ec), { ok: false, reason: 'bad_certificate' });
  });

  it('bad_certificate (not a crash) for a certificate whose key algorithm Node cannot load', () => {
    // TEST_LEAF with the SubjectPublicKeyInfo OID rsaEncryption (1.2.840.113549.1.1.1) changed to an unknown 1.2.840.113549.1.1.99.
    const der = new X509Certificate(TEST_LEAF).raw;
    const rsa = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]);
    const at = der.indexOf(rsa);
    assert.ok(at > 0);
    const odd = Buffer.from(der);
    odd[at + rsa.length - 1] = 0x63;
    assert.deepEqual(check({ ...signed(), 'x-relay-cert': odd.toString('base64') }), { ok: false, reason: 'bad_certificate' });
  });

  it('certificate_expired outside the certificate validity', () => {
    const later = Date.UTC(2028, 5, 1);
    assert.deepEqual(check(signed({ time: later }), { now: later }), { ok: false, reason: 'certificate_expired' });
    const earlier = Date.UTC(2025, 5, 1);
    assert.deepEqual(check(signed({ time: earlier }), { now: earlier }), { ok: false, reason: 'certificate_expired' });
  });

  it('untrusted_certificate for a certificate from another CA, a forged issuer name or the wrong environment', () => {
    assert.deepEqual(check(signed({ cert: FOREIGN_LEAF })), { ok: false, reason: 'untrusted_certificate' });
    assert.deepEqual(check(signed({ cert: FORGED_LEAF })), { ok: false, reason: 'untrusted_certificate' });
    // The homologación chain is not trusted for producción targets.
    assert.deepEqual(check(signed({ target: 'wsfe-prod' }), { target: 'wsfe-prod' }), { ok: false, reason: 'untrusted_certificate' });
  });

  it('untrusted_certificate for a CA certificate presented as the signer', () => {
    // A CA certificate is refused before its signature is even looked at.
    assert.deepEqual(check({ ...signed(), 'x-relay-cert': der64(TEST_INTERMEDIATE) }), { ok: false, reason: 'untrusted_certificate' });
    assert.deepEqual(check({ ...signed(), 'x-relay-cert': der64(TEST_ROOT) }), { ok: false, reason: 'untrusted_certificate' });
  });

  it('bad_signature when the body, target, SOAPAction or time differ from what was signed, or another key signed it', () => {
    const h = signed();
    assert.deepEqual(check(h, { body: BODY + ' ' }), { ok: false, reason: 'bad_signature' });
    assert.deepEqual(check(h, { target: 'padron-homo' }), { ok: false, reason: 'bad_signature' });
    assert.deepEqual(check(h, { soapAction: '"http://ar.gov.afip.dif.FEV1/FECAESolicitar"' }), { ok: false, reason: 'bad_signature' });
    assert.deepEqual(check({ ...h, 'x-relay-time': String(NOW + 1) }), { ok: false, reason: 'bad_signature' });
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    assert.deepEqual(check(signed({ key: other })), { ok: false, reason: 'bad_signature' });
  });
});
