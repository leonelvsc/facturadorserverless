import { EncryptedKey } from './keys';

/** One signing identity per workspace. `privateKey` is non-extractable; IndexedDB keeps the CryptoKey by structured clone. */
export interface StoredIdentity {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  certificatePem: string | null;
  encrypted: EncryptedKey;
  createdAt: string;
}

const STORE = 'keys';
/** Directory handles chosen with the File System Access API (backup folder). */
const HANDLES = 'handles';

function settle<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Raw IndexedDB: database `facturador-keys` v1, object store `keys` with out-of-line keys (the workspace). */
export class KeyStore {
  constructor(private readonly dbName = 'facturador-keys') {}

  async put(workspace: string, v: StoredIdentity): Promise<void> {
    await this.run('readwrite', (store) => store.put(v, workspace));
  }

  async get(workspace: string): Promise<StoredIdentity | null> {
    const v = await this.run('readonly', (store) => store.get(workspace));
    return (v as StoredIdentity | undefined) ?? null;
  }

  async delete(workspace: string): Promise<void> {
    await this.run('readwrite', (store) => store.delete(workspace));
  }

  async putHandle(key: string, handle: FileSystemDirectoryHandle): Promise<void> {
    await this.run('readwrite', (store) => store.put(handle, key), HANDLES);
  }

  async getHandle(key: string): Promise<FileSystemDirectoryHandle | null> {
    const v = await this.run('readonly', (store) => store.get(key), HANDLES);
    return (v as FileSystemDirectoryHandle | undefined) ?? null;
  }

  private open(): Promise<IDBDatabase> {
    // v2 added the `handles` store; v1 databases upgrade in place and keep their identities.
    const req = indexedDB.open(this.dbName, 2);
    req.onupgradeneeded = () => {
      for (const name of [STORE, HANDLES]) {
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
      }
    };
    return settle(req).then((db) => {
      // Never block a future version upgrade from another tab.
      db.onversionchange = () => db.close();
      return db;
    });
  }

  /** Runs one request in its own transaction and resolves once the transaction has completed. */
  private async run<T>(
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => IDBRequest<T>,
    storeName = STORE,
  ): Promise<T> {
    const db = await this.open();
    try {
      const tx = db.transaction(storeName, mode);
      const req = op(tx.objectStore(storeName));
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
