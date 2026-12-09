import { Service, Signal, inject, signal } from '@angular/core';
import { detectPlatform, persistsSilently, readPlatformEnv } from './platform';

/** Below this quota the browser is in a private window (everything is wiped on close). */
export const PRIVATE_QUOTA_BYTES = 120 * 1024 * 1024;

async function indexedDbOpens(): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('facturador-probe');
      req.onsuccess = () => {
        req.result.close();
        indexedDB.deleteDatabase('facturador-probe');
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    return true;
  } catch {
    return false;
  }
}

/** Storage durability: `navigator.storage` persistence, usage/quota and private-window detection. */
@Service()
export class StorageStatus {
  private readonly persistedState = signal<boolean | null>(null);
  private readonly usageState = signal<number | null>(null);
  private readonly quotaState = signal<number | null>(null);
  private readonly privateState = signal(false);
  readonly persisted: Signal<boolean | null> = this.persistedState.asReadonly();
  readonly usage: Signal<number | null> = this.usageState.asReadonly();
  readonly quota: Signal<number | null> = this.quotaState.asReadonly();
  readonly privateMode: Signal<boolean> = this.privateState.asReadonly();

  async refresh(): Promise<void> {
    const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (storage?.persisted) this.persistedState.set(await storage.persisted().catch(() => null));
    let quota: number | null = null;
    if (storage?.estimate) {
      const e = await storage.estimate().catch(() => null);
      this.usageState.set(e?.usage ?? null);
      quota = e?.quota ?? null;
      this.quotaState.set(quota);
    }
    this.privateState.set((quota !== null && quota < PRIVATE_QUOTA_BYTES) || !(await indexedDbOpens()));
  }

  async requestPersistence(): Promise<boolean> {
    const granted = (await navigator.storage?.persist?.().catch(() => false)) ?? false;
    await this.refresh();
    return granted;
  }

  /** App start: ask where there is no prompt (Chromium, Safari). Firefox only asks from its button. */
  async requestPersistenceIfSilent(): Promise<void> {
    if (!persistsSilently(detectPlatform(readPlatformEnv()))) {
      await this.refresh();
      return;
    }
    await this.requestPersistence();
  }
}
