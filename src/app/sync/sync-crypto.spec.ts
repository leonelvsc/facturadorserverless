import { fromBase64 } from '../crypto/pem';
import { SyncEvent } from './sync-types';
import {
  BundleDecryptError,
  decryptBundle,
  encryptBundle,
  generateGroupKey,
  keyFromPairingCode,
  openBytes,
  openJson,
  PairingCodeError,
  pairingCode,
  SealedOpenError,
  sealBytes,
  sealJson,
} from './sync-crypto';
import { bundleAadV2, deriveSyncKeys } from './sync-keys';

// Computed once with an independent script (hand-written Crockford base32 + node:crypto SHA-256), not with this code.
const VECTOR = '000G4-0R40M-30E20-9185G-R38E1-W8124-GK2GA-HC5RR-34D1P-70X3R-FP638';

function keyOf(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

const events = (n: number): SyncEvent[] =>
  Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    hlc: `${String(1796500000000 + i).padStart(15, '0')}.000000.r1`,
    kind: 'product' as const,
    entityId: `p${i}`,
    payload: { name: `Producto ñ ${i}`, price: i * 100 },
  }));

describe('sync crypto', () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);

  it('pairing code of bytes 0x00..0x1f matches the independent test vector and the shape', async () => {
    const code = await pairingCode(await keyOf(bytes));
    expect(code).toBe(VECTOR);
    expect(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{1,5})+$/.test(code)).toBe(true);
  });

  it('keyFromPairingCode round-trips and is lenient with case, spaces and I/L/O', async () => {
    const raw = async (k: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', k));
    expect(await raw(await keyFromPairingCode(VECTOR))).toEqual(bytes);
    expect(await raw(await keyFromPairingCode(VECTOR.toLowerCase().replaceAll('-', ' ')))).toEqual(bytes);
    const sloppy = VECTOR.replace('000G4', 'OOOG4').replace('9185G', '9L85G').replace('34D1P', '34DIP');
    expect(sloppy).not.toBe(VECTOR);
    expect(await raw(await keyFromPairingCode(sloppy))).toEqual(bytes);
  });

  it('a generated key survives a code round trip', async () => {
    const k = await generateGroupKey();
    const k2 = await keyFromPairingCode(await pairingCode(k));
    const aad = bundleAadV2('homo', '20111111112', 'r1', 1, 2);
    expect(await decryptBundle(k2, aad, await encryptBundle(k, aad, events(2)))).toEqual(events(2));
  });

  it('rejects a changed character (checksum), a truncated code and a bad character with a Spanish message', async () => {
    await expect(keyFromPairingCode(VECTOR.replace('000G4', '100G4'))).rejects.toBeInstanceOf(PairingCodeError);
    await expect(keyFromPairingCode(VECTOR.slice(0, -6))).rejects.toBeInstanceOf(PairingCodeError);
    await expect(keyFromPairingCode(VECTOR.replace('000G4', '000U4'))).rejects.toBeInstanceOf(PairingCodeError);
    await expect(keyFromPairingCode('')).rejects.toThrow(/código/i);
  });

  it('encrypt then decrypt round-trips 500 events, with a fresh IV each time', async () => {
    const key = await generateGroupKey();
    const aad = bundleAadV2('prod', '20111111112', 'r1', 1, 500);
    const a = await encryptBundle(key, aad, events(500));
    const b = await encryptBundle(key, aad, events(500));
    expect(a.iv).not.toBe(b.iv);
    expect(await decryptBundle(key, aad, a)).toEqual(events(500));
  });

  it('a wrong key or a wrong aad fails with BundleDecryptError', async () => {
    const key = await generateGroupKey();
    const aad = bundleAadV2('prod', '20111111112', 'r1', 1, 2);
    const b = await encryptBundle(key, aad, events(2));
    await expect(decryptBundle(await generateGroupKey(), aad, b)).rejects.toBeInstanceOf(BundleDecryptError);
    await expect(decryptBundle(key, bundleAadV2('prod', '20111111112', 'r1', 1, 3), b)).rejects.toBeInstanceOf(BundleDecryptError);
  });

  it('a bundle whose plaintext is valid JSON but not an array fails with BundleDecryptError', async () => {
    const key = await generateGroupKey();
    const aad = bundleAadV2('homo', '20111111112', 'r1', 1, 1);
    // A real encryption of a non-array: gzip of the JSON, then AES-GCM with the same aad.
    const notArray = await encryptBundle(key, aad, { seq: 1 } as unknown as SyncEvent[]);
    await expect(decryptBundle(key, aad, notArray)).rejects.toBeInstanceOf(BundleDecryptError);
    const nullBundle = await encryptBundle(key, aad, null as unknown as SyncEvent[]);
    await expect(decryptBundle(key, aad, nullBundle)).rejects.toBeInstanceOf(BundleDecryptError);
  });

  it('sealJson round-trips; a wrong aad or key throws SealedOpenError', async () => {
    const key = await generateGroupKey();
    const value = { kind: 'offer', sdp: 'v=0 ñ', session: 's1', at: 1796500000000, list: [1, null, 'x'] };
    const a = await sealJson(key, 'aad-1', value);
    const b = await sealJson(key, 'aad-1', value);
    expect(a.iv).not.toBe(b.iv);
    expect(fromBase64(a.iv)).toHaveLength(12);
    // No gzip: the ciphertext is the JSON's UTF-8 bytes plus the 16-byte tag.
    expect(fromBase64(a.ct)).toHaveLength(new TextEncoder().encode(JSON.stringify(value)).length + 16);
    expect(await openJson(key, 'aad-1', a)).toEqual(value);

    await expect(openJson(key, 'aad-2', a)).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openJson(await generateGroupKey(), 'aad-1', a)).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openJson(key, 'aad-1', { iv: b.iv, ct: a.ct })).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openJson(key, 'aad-1', { iv: a.iv, ct: 'not base64!' })).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openJson(key, 'aad-1', null as unknown as { iv: string; ct: string })).rejects.toBeInstanceOf(SealedOpenError);
    await expect(sealJson(key, 'aad-1', undefined)).rejects.toBeInstanceOf(TypeError);
  });

  it('sealBytes is 12 bytes of IV then ciphertext and round-trips 1 MiB', async () => {
    const key = await generateGroupKey();
    const data = new Uint8Array(1024 * 1024);
    for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
    const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);

    const sealed = await sealBytes(key, 'aad', data);
    expect(sealed.length).toBe(12 + data.length + 16);
    // The first 12 bytes are the IV the rest was encrypted with.
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: sealed.slice(0, 12), additionalData: new TextEncoder().encode('aad') },
        key,
        sealed.slice(12),
      ),
    );
    expect(same(plain, data)).toBe(true);
    expect(same(await openBytes(key, 'aad', sealed), data)).toBe(true);
    expect(same((await sealBytes(key, 'aad', data)).subarray(0, 12), sealed.subarray(0, 12))).toBe(false);
    expect(same(await openBytes(key, 'aad', await sealBytes(key, 'aad', new Uint8Array(0))), new Uint8Array(0))).toBe(true);

    const flipped = sealed.slice();
    flipped[100] ^= 1;
    await expect(openBytes(key, 'aad', flipped)).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openBytes(key, 'other', sealed)).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openBytes(await generateGroupKey(), 'aad', sealed)).rejects.toBeInstanceOf(SealedOpenError);
    await expect(openBytes(key, 'aad', sealed.subarray(0, 27))).rejects.toBeInstanceOf(SealedOpenError);
  });
});
