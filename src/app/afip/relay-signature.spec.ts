import { createSelfSignedCertificate } from '../crypto/certificates';
import { generateExtractableKeyPair, SIGNING_ALGORITHM } from '../crypto/keys';
import { fromBase64, pemToDer, toBase64 } from '../crypto/pem';
import { RELAY_SIGNATURE_VERSION, relayRefusalMessage, relaySigningInput, RelaySigner, signRelayRequest, signRequest, withRelaySignature } from './relay-signature';
import { AfipRequest, AfipResponse, AfipTransport, AfipTransportError } from './transport';

const SUBJECT = { cuit: '20111111112', razonSocial: 'Prueba SA', alias: 'facturador' };
const req: AfipRequest = { target: 'wsfe-homo', operation: 'FEDummy', soapAction: '"x"', body: '<soap:Envelope>ñ</soap:Envelope>' };
const NOW = new Date(Date.UTC(2027, 0, 1));

async function makeSigner(): Promise<{ signer: RelaySigner; publicKey: CryptoKey }> {
  const pair = await generateExtractableKeyPair();
  const certificatePem = await createSelfSignedCertificate(pair, SUBJECT);
  return { signer: { privateKey: pair.privateKey, certificatePem }, publicKey: pair.publicKey };
}

function recording(): { inner: AfipTransport; sent: AfipRequest[] } {
  const sent: AfipRequest[] = [];
  const res: AfipResponse = { status: 200, body: '<ok/>', durationMs: 1 };
  return { sent, inner: { send: async (r) => (sent.push(r), res) } };
}

describe('relay signature', () => {
  it('signing input matches the relay: version, target, SOAPAction, time and the body hash (shared test vector)', async () => {
    expect(RELAY_SIGNATURE_VERSION).toBe('facturador-relay-v2');
    expect(await relaySigningInput('wsfe-homo', '"http://ar.gov.afip.dif.FEV1/FEDummy"', '1796500000000', '<soap/>')).toBe(
      'facturador-relay-v2\nwsfe-homo\n"http://ar.gov.afip.dif.FEV1/FEDummy"\n1796500000000\nd2d601801a1fad152b4e8adf4d4a5888415920baffce55b27a8d17a250fec9f2',
    );
  });

  it('signs target, time and body with the workspace key and sends the certificate as base64 DER', async () => {
    const { signer, publicKey } = await makeSigner();
    const h = await signRelayRequest(req, signer, NOW);
    expect(Object.keys(h).sort()).toEqual(['X-Relay-Cert', 'X-Relay-Signature', 'X-Relay-Time']);
    expect(h['X-Relay-Time']).toBe(String(NOW.getTime()));
    expect(h['X-Relay-Cert']).toBe(toBase64(pemToDer(signer.certificatePem)));
    const input = new TextEncoder().encode(await relaySigningInput('wsfe-homo', req.soapAction, h['X-Relay-Time'], req.body));
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, publicKey, fromBase64(h['X-Relay-Signature']), input)).toBe(true);
  });

  it('relayRefusalMessage explains cuit_mismatch in Spanish', () => {
    expect(relayRefusalMessage('cuit_mismatch')).toContain('CUIT del certificado');
  });

  it('signRequest signs any target and action (the sync mailbox) and signRelayRequest delegates to it', async () => {
    const { signer, publicKey } = await makeSigner();
    const action = 'GET /api/sync/homo/20111111112/bundles';
    const h = await signRequest('sync-homo', action, '', signer, NOW);
    const input = new TextEncoder().encode(await relaySigningInput('sync-homo', action, h['X-Relay-Time'], ''));
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, publicKey, fromBase64(h['X-Relay-Signature']), input)).toBe(true);
    const viaReq = await signRelayRequest(req, signer, NOW);
    const viaFn = await signRequest(req.target, req.soapAction, req.body, signer, NOW);
    expect(viaReq['X-Relay-Time']).toBe(viaFn['X-Relay-Time']);
    expect(viaReq['X-Relay-Cert']).toBe(viaFn['X-Relay-Cert']);
  });

  it('withRelaySignature adds the headers and passes the rest of the request through', async () => {
    const { signer } = await makeSigner();
    const { inner, sent } = recording();
    const res = await withRelaySignature(inner, async () => signer, { clock: () => NOW }).send({ ...req, headers: { 'X-Other': '1' } });
    expect(res.body).toBe('<ok/>');
    expect(sent.length).toBe(1);
    expect(sent[0].body).toBe(req.body);
    expect(sent[0].target).toBe('wsfe-homo');
    expect(sent[0].headers?.['X-Other']).toBe('1');
    expect(sent[0].headers?.['X-Relay-Time']).toBe(String(NOW.getTime()));
    expect(sent[0].headers?.['X-Relay-Cert']).toBeTruthy();
    expect(sent[0].headers?.['X-Relay-Signature']).toBeTruthy();
  });

  it('without a certificate nothing leaves the browser: relay_refused with guidance', async () => {
    const { inner, sent } = recording();
    const err = await withRelaySignature(inner, async () => null).send(req).catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('relay_refused');
    expect(err.message).toContain('certificado');
    expect(sent.length).toBe(0);
  });

  it('optional signing (demo) sends the request unsigned when there is no certificate', async () => {
    const { inner, sent } = recording();
    await withRelaySignature(inner, async () => null, { optional: true }).send(req);
    expect(sent.length).toBe(1);
    expect(sent[0].headers).toBeUndefined();
  });

  it('a signing failure is relay_refused and sends nothing', async () => {
    const { inner, sent } = recording();
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const { signer } = await makeSigner();
    const broken: RelaySigner = { privateKey: pair.privateKey, certificatePem: signer.certificatePem };
    const err = await withRelaySignature(inner, async () => broken).send(req).catch((e) => e);
    expect(err).toBeInstanceOf(AfipTransportError);
    expect(err.kind).toBe('relay_refused');
    expect(sent.length).toBe(0);
  });

  it('explains each refusal code in Spanish, with a generic fallback', () => {
    expect(relayRefusalMessage('clock_skew')).toContain('hora');
    expect(relayRefusalMessage('certificate_expired')).toContain('venció');
    expect(relayRefusalMessage('untrusted_certificate')).toContain('emitido por AFIP');
    expect(relayRefusalMessage('bad_signature')).toContain('bad_signature');
    expect(relayRefusalMessage('something_new')).toContain('something_new');
  });
});
