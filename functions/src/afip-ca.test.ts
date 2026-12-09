import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { AFIP_HOMO_INTERMEDIATE, AFIP_HOMO_ROOT, AFIP_PROD_INTERMEDIATE, AFIP_PROD_ROOT } from './afip-ca';
import { AFIP_TRUST_ANCHORS, signingInput, verifyRelaySignature } from './signature';
import { TEST_LEAF, TEST_LEAF_KEY } from './test-fixtures';

// SHA-256 fingerprints read with `openssl x509 -fingerprint -sha256` from AFIP's published zips on 2026-12-06.
const FINGERPRINTS: [string, string][] = [
  [AFIP_HOMO_ROOT, 'FD:72:00:97:84:9F:D2:CA:0F:17:3F:1A:94:38:C3:61:71:35:61:C9:16:19:2A:38:FD:9A:E4:49:DD:1B:2D:34'],
  [AFIP_HOMO_INTERMEDIATE, '40:FD:CA:A7:BA:F7:66:D3:A6:44:E6:07:59:D4:EA:48:DD:9E:AB:E2:D5:42:EF:EB:5E:F0:73:B6:89:57:76:9E'],
  [AFIP_PROD_ROOT, '81:40:C0:02:63:70:0B:5A:FC:CB:F4:62:28:CF:84:6F:EC:6F:1E:50:53:35:77:F4:D4:77:03:EA:C2:23:5B:95'],
  [AFIP_PROD_INTERMEDIATE, '92:84:C8:A4:8B:A1:79:1F:AC:74:4A:95:B5:F7:E9:8C:0F:6A:DF:6E:78:6A:CB:84:69:91:11:35:F7:35:A5:1D'],
];

describe('pinned AFIP certificate authorities', () => {
  it('match the fingerprints of the files AFIP publishes', () => {
    for (const [pem, fp] of FINGERPRINTS) assert.equal(new X509Certificate(pem).fingerprint256, fp);
  });

  it('each intermediate is a CA issued and signed by its root', () => {
    for (const [int, root] of [
      [AFIP_HOMO_INTERMEDIATE, AFIP_HOMO_ROOT],
      [AFIP_PROD_INTERMEDIATE, AFIP_PROD_ROOT],
    ]) {
      const i = new X509Certificate(int);
      const r = new X509Certificate(root);
      assert.equal(i.ca, true);
      assert.ok(i.checkIssued(r), i.subject);
      assert.ok(i.verify(r.publicKey), i.subject);
    }
  });

  it('are named as expected', () => {
    assert.match(new X509Certificate(AFIP_HOMO_INTERMEDIATE).subject, /CN=Computadores Test/);
    assert.match(new X509Certificate(AFIP_PROD_INTERMEDIATE).subject, /CN=Computadores\b/);
  });

  it('the production anchors refuse a certificate from any other CA', () => {
    const now = Date.UTC(2027, 0, 1);
    const time = String(now);
    for (const target of ['wsfe-homo', 'wsaa-prod']) {
      const headers = {
        'x-relay-cert': new X509Certificate(TEST_LEAF).raw.toString('base64'),
        'x-relay-time': time,
        'x-relay-signature': sign('sha256', Buffer.from(signingInput(target, '""', time, '<x/>')), createPrivateKey(TEST_LEAF_KEY)).toString('base64'),
      };
      assert.deepEqual(verifyRelaySignature({ target, soapAction: '""', body: '<x/>', headers, now }, AFIP_TRUST_ANCHORS), {
        ok: false,
        reason: 'untrusted_certificate',
      });
    }
  });
});
