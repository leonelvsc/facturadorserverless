/// <reference lib="webworker" />
import { PGlite } from '@electric-sql/pglite';
import { worker } from '@electric-sql/pglite/worker';
import { guardLeaderTabChannels, syncOnlyWhenAsked } from './leader-tab-guard';
import { loadPgliteAssets } from './pglite-assets';

/** Sent by Database.open() as PGliteWorker `meta`. */
interface DbWorkerMeta {
  dataDir: string;
}

// Before worker() opens any channel: without it, a tab that closes while it waits for a lock hangs every tab.
guardLeaderTabChannels(self);

// The leader tab's worker owns the PGlite instance; other tabs proxy through it (PGliteWorker).
void worker({
  async init(options) {
    const { dataDir } = options.meta as DbWorkerMeta;
    try {
      // Syncs to IndexedDB when a tab asks (after each statement outside a transaction, and after each save()) and
      // after each COMMIT, not after every protocol message of every statement.
      return syncOnlyWhenAsked(
        await PGlite.create({
          dataDir,
          // Durable on purpose: every sync is awaited. Database.save()'s syncToFs() is what persists each transaction;
          // syncOnlyWhenAsked also syncs its COMMIT, while the tab still holds the transaction lock.
          relaxedDurability: false,
          ...(await loadPgliteAssets()),
        }),
      );
    } catch (e) {
      // PGliteWorker would wait forever; an uncaught error reaches the page as the Worker's 'error' event.
      setTimeout(() => {
        throw e;
      });
      throw e;
    }
  },
});
