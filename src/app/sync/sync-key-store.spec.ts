import 'fake-indexeddb/auto';
import { generateRegisterIdentity, prove, proves } from './register-identity';
import { generateGroupKey } from './sync-crypto';
import { SyncKeyStore } from './sync-key-store';

describe('SyncKeyStore', () => {
  it('puts, gets and deletes a key per workspace, and the stored key still encrypts', async () => {
    const store = new SyncKeyStore();
    expect(await store.get('w1')).toBeNull();
    const key = await generateGroupKey();
    await store.put('w1', key);
    const back = await store.get('w1');
    expect(back).not.toBeNull();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, back!, new TextEncoder().encode('hola'));
    expect(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct))).toBe('hola');
    expect(await store.get('w2')).toBeNull();
    await store.delete('w1');
    expect(await store.get('w1')).toBeNull();
  });

  it('keeps register identities by id, usable and still not extractable', async () => {
    const store = new SyncKeyStore('facturador-sync-keys-identities');
    const identity = await generateRegisterIdentity();
    expect(await store.getIdentity(identity.id)).toBeNull();
    await store.putIdentity(identity);
    const back = (await store.getIdentity(identity.id.toUpperCase()))!;
    expect(back.id).toBe(identity.id);
    expect(back.privateKey.extractable).toBe(false);
    expect(await proves(identity.id, 'label', 1, await prove(back, 'label', 1))).toBe(true);
  });

  it('a database from before identities gets their store and keeps its group key', async () => {
    const name = 'facturador-sync-keys-upgrade';
    const key = await generateGroupKey();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys').put(key, 'real');
      req.onsuccess = () => resolve(req.result.close());
      req.onerror = () => reject(req.error);
    });
    const store = new SyncKeyStore(name);
    expect(await store.get('real')).not.toBeNull();
    const identity = await generateRegisterIdentity();
    await store.putIdentity(identity);
    expect((await store.getIdentity(identity.id))?.id).toBe(identity.id);
  });
});
