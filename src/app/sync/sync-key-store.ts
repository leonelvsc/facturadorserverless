import type { RegisterIdentity } from './register-identity';

const KEYS = 'keys';
const REGISTERS = 'registers';

function settle<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * This device's sync keys, kept apart from the AFIP signing identities: database `facturador-sync-keys`. Store `keys`:
 * the group key per workspace. Store `registers` (version 2): the key of every register id this device has used, by id;
 * a former one stays, because it signs that the next one replaces it.
 */
export class SyncKeyStore {
  constructor(private readonly dbName = 'facturador-sync-keys') {}

  async get(workspace: string): Promise<CryptoKey | null> {
    const v = await this.run(KEYS, 'readonly', (store) => store.get(workspace));
    return (v as CryptoKey | undefined) ?? null;
  }

  async put(workspace: string, key: CryptoKey): Promise<void> {
    await this.run(KEYS, 'readwrite', (store) => store.put(key, workspace));
  }

  async delete(workspace: string): Promise<void> {
    await this.run(KEYS, 'readwrite', (store) => store.delete(workspace));
  }

  async getIdentity(registerId: string): Promise<RegisterIdentity | null> {
    const v = await this.run(REGISTERS, 'readonly', (store) => store.get(registerId.toLowerCase()));
    return (v as RegisterIdentity | undefined) ?? null;
  }

  async putIdentity(identity: RegisterIdentity): Promise<void> {
    await this.run(REGISTERS, 'readwrite', (store) => store.put(identity, identity.id));
  }

  private open(): Promise<IDBDatabase> {
    const req = indexedDB.open(this.dbName, 2);
    req.onupgradeneeded = () => {
      for (const store of [KEYS, REGISTERS]) {
        if (!req.result.objectStoreNames.contains(store)) req.result.createObjectStore(store);
      }
    };
    return settle(req).then((db) => {
      // Never block a future version upgrade from another tab.
      db.onversionchange = () => db.close();
      return db;
    });
  }

  /** Runs one request in its own transaction and resolves once the transaction has completed. */
  private async run<T>(name: string, mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    try {
      const tx = db.transaction(name, mode);
      const req = op(tx.objectStore(name));
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Transacción de IndexedDB abortada'));
      });
      const [result] = await Promise.all([settle(req), done]);
      return result;
    } finally {
      db.close();
    }
  }
}
