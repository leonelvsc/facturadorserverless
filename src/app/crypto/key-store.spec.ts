import 'fake-indexeddb/auto';
import { KeyStore, StoredIdentity } from './key-store';
import {
  SIGNING_ALGORITHM,
  encryptPkcs8,
  exportPkcs8,
  generateExtractableKeyPair,
  importSigningKey,
  publicKeyFromPkcs8,
} from './keys';

describe('KeyStore', () => {
  let identity: StoredIdentity;
  let dbSeq = 0;
  const freshStore = () => new KeyStore(`facturador-keys-test-${++dbSeq}`);

  beforeAll(async () => {
    const pair = await generateExtractableKeyPair();
    const pkcs8 = await exportPkcs8(pair.privateKey);
    identity = {
      privateKey: await importSigningKey(pkcs8),
      publicKey: await publicKeyFromPkcs8(pkcs8),
      certificatePem: null,
      encrypted: await encryptPkcs8(pkcs8, 'frase de prueba 1'),
      createdAt: '2026-12-05T15:00:00.000Z',
    };
  });

  it('uses the facturador-keys database by default', async () => {
    const store = new KeyStore();
    await store.put('demo', identity);
    const names = (await indexedDB.databases()).map((d) => d.name);
    expect(names).toContain('facturador-keys');
    await store.delete('demo');
  });

  it('returns null for a workspace with nothing stored', async () => {
    expect(await freshStore().get('real')).toBeNull();
  });

  it('stores a non-extractable CryptoKey that still signs after a round-trip', async () => {
    const store = freshStore();
    await store.put('demo', identity);
    const got = await store.get('demo');
    expect(got).not.toBeNull();
    const back = got as StoredIdentity;
    expect(back.privateKey).toBeInstanceOf(CryptoKey);
    expect(back.privateKey.extractable).toBe(false);
    expect(back.privateKey.usages).toEqual(['sign']);
    expect(back.certificatePem).toBeNull();
    expect(back.encrypted).toEqual(identity.encrypted);
    expect(back.createdAt).toBe(identity.createdAt);

    const data = new TextEncoder().encode('<loginTicketRequest/>');
    const sig = await crypto.subtle.sign(SIGNING_ALGORITHM, back.privateKey, data);
    expect(await crypto.subtle.verify(SIGNING_ALGORITHM, back.publicKey, sig, data)).toBe(true);
    await expect(crypto.subtle.exportKey('pkcs8', back.privateKey)).rejects.toThrow();
  });

  it('keeps workspaces apart and overwrites on put', async () => {
    const store = freshStore();
    await store.put('demo', identity);
    await store.put('real', { ...identity, certificatePem: 'A' });
    await store.put('real', { ...identity, certificatePem: 'B' });
    expect((await store.get('demo'))?.certificatePem).toBeNull();
    expect((await store.get('real'))?.certificatePem).toBe('B');
  });

  it('deletes a workspace identity', async () => {
    const store = freshStore();
    await store.put('demo', identity);
    await store.delete('demo');
    expect(await store.get('demo')).toBeNull();
    await expect(store.delete('demo')).resolves.toBeUndefined();
  });

  it('keeps directory handles apart from identities', async () => {
    const store = freshStore();
    expect(await store.getHandle('backup-dir')).toBeNull();
    const handle = { kind: 'directory', name: 'Backups' } as unknown as FileSystemDirectoryHandle;
    await store.putHandle('backup-dir', handle);
    expect((await store.getHandle('backup-dir'))?.name).toBe('Backups');
    expect(await store.get('backup-dir')).toBeNull();
  });

  it('upgrades a v1 database in place: keys survive and the handles store appears', async () => {
    const name = `facturador-keys-upgrade-${++dbSeq}`;
    // A database exactly as v1 created it: only the `keys` store, holding one record.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys').put(identity, 'real');
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    const store = new KeyStore(name);
    const got = await store.get('real');
    expect(got?.createdAt).toBe(identity.createdAt);
    expect(got?.encrypted).toEqual(identity.encrypted);
    expect(await store.getHandle('backup-dir')).toBeNull(); // would throw NotFoundError without the store
    const names = await new Promise<string[]>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        const list = [...req.result.objectStoreNames].sort();
        const version = req.result.version;
        req.result.close();
        resolve([...list, `v${version}`]);
      };
      req.onerror = () => reject(req.error);
    });
    expect(names).toEqual(['handles', 'keys', 'v2']);
  });
});
