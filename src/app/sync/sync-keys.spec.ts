// @vitest-environment node
/// <reference types="node" />
import { Buffer } from 'node:buffer';
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { SealedOpenError, generateGroupKey, keyFromPairingCode, openBytes, openJson, pairingCode, sealBytes, sealJson } from './sync-crypto';
import { KEY_EPOCH, bundleAadV2, deriveLiveKey, deriveSyncKeys, liveAad, roomSignalAad, signalAad } from './sync-keys';

// Computed once with an independent script (node:crypto hkdfSync over bytes 0x00..0x1f, empty salt), not with this code;
// the room id was cross-checked with a hand-written RFC 5869 HKDF (Python hmac/hashlib).
const FINGERPRINT = '7A6B-FAA6';
const ROOM_ID = 'WXucDINy7ox16TFeYiJ6IwfovJDh5A3gWFkwZVhcOMs';

function groupOf(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

const salt = () => crypto.getRandomValues(new Uint8Array(16));
const EMPTY = new Uint8Array(0);
const KAT_IV = Uint8Array.from({ length: 12 }, (_, i) => i);
const KAT_AAD = 'facturador-kat';

/** The 32 bytes node:crypto's HKDF-SHA256 gives for the raw group bytes, an info string and a salt (empty by default). */
const nodeHkdf = (raw: Uint8Array, info: string, saltBytes: Uint8Array = EMPTY, length = 32) =>
  Buffer.from(hkdfSync('sha256', raw, saltBytes, info, length));

/**
 * Seals `text` with WebCrypto under `key` and a fixed IV, then opens it with node:crypto's AES-256-GCM under `nodeKey`:
 * the text when both are the same key, null otherwise.
 */
async function openedByNode(key: CryptoKey, nodeKey: Buffer, text: string): Promise<string | null> {
  const sealed = Buffer.from(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: KAT_IV, additionalData: new TextEncoder().encode(KAT_AAD) }, key, new TextEncoder().encode(text)),
  );
  const decipher = createDecipheriv('aes-256-gcm', nodeKey, KAT_IV);
  decipher.setAAD(Buffer.from(KAT_AAD));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
/** The same group key as another device holds it: typed in from the pairing code. */
const otherDevice = async (group: CryptoKey) => keyFromPairingCode(await pairingCode(group));

describe('sync keys', () => {
  it('the fingerprint and room id of key bytes 0x00..0x1f match vectors computed with node:crypto (hkdfSync)', async () => {
    const keys = await deriveSyncKeys(await groupOf(Uint8Array.from({ length: 32 }, (_, i) => i)));
    expect(keys.fingerprint).toBe(FINGERPRINT);
    expect(keys.roomId).toBe(ROOM_ID);
  });

  it('each purpose key, the room id, the fingerprint and the live key are what node:crypto hkdfSync derives from the literal info strings and offerSalt ‖ answerSalt', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const group = await groupOf(raw);
    const keys = await deriveSyncKeys(group);
    const infos = { bundles: 'facturador-bundles-v2', signals: 'facturador-signals-v1', pair: 'facturador-pair-v1' } as const;
    for (const [purpose, info] of Object.entries(infos) as [keyof typeof infos, string][]) {
      expect(await openedByNode(keys[purpose], nodeHkdf(raw, info), purpose), purpose).toBe(purpose);
    }
    // The check can fail: a one-character change in the info string is another key.
    expect(await openedByNode(keys.bundles, nodeHkdf(raw, 'facturador-bundles-v1'), 'bundles')).toBeNull();
    // The room id is its own HKDF output, not derived from the pair key's bytes.
    expect(keys.roomId).toBe(nodeHkdf(raw, 'facturador-pair-room-v1').toString('base64url'));
    expect(keys.roomId).not.toBe(nodeHkdf(raw, 'facturador-pair-v1').toString('base64url'));
    const fp = nodeHkdf(raw, 'facturador-fingerprint-v1', EMPTY, 4).toString('hex').toUpperCase();
    expect(keys.fingerprint).toBe(`${fp.slice(0, 4)}-${fp.slice(4)}`);

    const [a, b] = ['6f1c1b8e-0000-4000-8000-00000000000a', '6f1c1b8e-0000-4000-8000-00000000000b'];
    const offer = salt();
    const answer = salt();
    const live = await deriveLiveKey(group, offer, answer, a, b);
    const info = `facturador-live-v1|${a}|${b}`;
    expect(await openedByNode(live, nodeHkdf(raw, info, Buffer.concat([offer, answer])), 'live')).toBe('live');
    // Salt order and id order matter: swapping either gives another key.
    expect(await openedByNode(live, nodeHkdf(raw, info, Buffer.concat([answer, offer])), 'live')).toBeNull();
    expect(await openedByNode(live, nodeHkdf(raw, `facturador-live-v1|${b}|${a}`, Buffer.concat([offer, answer])), 'live')).toBeNull();
  });

  it('another device with the same group code derives the same keys; another group derives others', async () => {
    const group = await generateGroupKey();
    const mine = await deriveSyncKeys(group);
    const theirs = await deriveSyncKeys(await otherDevice(group));
    expect(theirs.fingerprint).toBe(mine.fingerprint);
    expect(theirs.roomId).toBe(mine.roomId);
    expect(mine.fingerprint).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(mine.roomId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const purpose of ['bundles', 'signals', 'pair'] as const) {
      expect(await openJson(theirs[purpose], 'aad', await sealJson(mine[purpose], 'aad', purpose))).toBe(purpose);
    }

    const other = await deriveSyncKeys(await generateGroupKey());
    expect(other.roomId).not.toBe(mine.roomId);
    expect(other.fingerprint).not.toBe(mine.fingerprint);
  });

  it("derived keys are non-extractable AES-GCM 256, and what one purpose's key seals never opens with another's", async () => {
    const group = await generateGroupKey();
    const { bundles, signals, pair } = await deriveSyncKeys(group);
    const pairwise = await deriveLiveKey(group, salt(), salt(), 'a', 'b');
    const derived = { bundles, signals, pair, pairwise };
    for (const key of Object.values(derived)) {
      expect(key.extractable).toBe(false);
      expect(key.algorithm).toEqual({ name: 'AES-GCM', length: 256 });
      expect([...key.usages].sort()).toEqual(['decrypt', 'encrypt']);
      await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    }
    // The same AAD everywhere, so only the key differs. The group key itself opens none of them either.
    const all = Object.entries({ ...derived, group });
    for (const [sealer, sealKey] of all) {
      const sealed = await sealJson(sealKey, 'aad', { sealer });
      for (const [opener, openKey] of all) {
        if (opener === sealer) expect(await openJson(openKey, 'aad', sealed)).toEqual({ sealer });
        else await expect(openJson(openKey, 'aad', sealed), `${sealer} opened by ${opener}`).rejects.toBeInstanceOf(SealedOpenError);
      }
    }
  });

  it('deriveLiveKey: both sides derive the same key; another salt or swapped ids give a key that does not open it', async () => {
    const group = await generateGroupKey();
    const offer = salt();
    const answer = salt();
    const [a, b] = ['6f1c1b8e-0000-4000-8000-00000000000a', '6f1c1b8e-0000-4000-8000-00000000000b'];
    const offerer = await deriveLiveKey(group, offer, answer, a, b);
    const answerer = await deriveLiveKey(await otherDevice(group), offer, answer, a, b);
    const sealed = await sealBytes(offerer, 'aad', new TextEncoder().encode('{"type":"have"}'));
    expect(new TextDecoder().decode(await openBytes(answerer, 'aad', sealed))).toBe('{"type":"have"}');

    const others = {
      'another offer salt': await deriveLiveKey(group, salt(), answer, a, b),
      'another answer salt': await deriveLiveKey(group, offer, salt(), a, b),
      'swapped salts': await deriveLiveKey(group, answer, offer, a, b),
      'swapped ids': await deriveLiveKey(group, offer, answer, b, a),
      'another group': await deriveLiveKey(await generateGroupKey(), offer, answer, a, b),
    };
    for (const [what, key] of Object.entries(others)) {
      await expect(openBytes(key, 'aad', sealed), what).rejects.toBeInstanceOf(SealedOpenError);
    }
    // Each side contributes exactly 16 random bytes.
    await expect(deriveLiveKey(group, new Uint8Array(15), answer, a, b)).rejects.toBeInstanceOf(RangeError);
    await expect(deriveLiveKey(group, offer, new Uint8Array(17), a, b)).rejects.toBeInstanceOf(RangeError);
  });

  it('every AAD carries e1', () => {
    expect(KEY_EPOCH).toBe('e1');
    expect(bundleAadV2('homo', '20111111112', 'REG', 1, 3)).toBe('facturador-sync-v2|e1|homo|20111111112|REG|1|3');
    expect(signalAad('homo', '20111111112', 'REG', null, 'offer')).toBe('facturador-signal-v1|e1|homo|20111111112|REG|*|offer');
    expect(signalAad('homo', '20111111112', 'REG', 'PEER', 'ice')).toBe('facturador-signal-v1|e1|homo|20111111112|REG|PEER|ice');
    expect(liveAad({ env: 'homo', cuit: '20111111112' }, 'REG', 'PEER')).toBe('facturador-live-v1|e1|homo|20111111112|REG|PEER');
    expect(liveAad({ room: 'R' }, 'REG', 'PEER')).toBe('facturador-live-v1|e1|pair|R|REG|PEER');
    expect(roomSignalAad('R', 'joiner', 'offer')).toBe('facturador-pair-v1|e1|R|joiner|offer');
  });
});
