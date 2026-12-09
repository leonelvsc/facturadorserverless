import { PGlite } from '@electric-sql/pglite';
import { PgliteDatabase } from './database';
import { migrate } from './migrations';

export interface MemoryDb {
  pg: PGlite;
  db: PgliteDatabase;
  /** Drops every table and re-runs the migrations: a fast way to isolate tests. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Migrated in-memory PGlite for tests. Each call runs initdb (about 1 s),
 * so open one per spec file and call reset() between tests.
 */
export async function openMemoryDb(): Promise<MemoryDb> {
  const pg = await PGlite.create();
  const db = new PgliteDatabase(pg);
  await migrate(db);
  return {
    pg,
    db,
    async reset() {
      await pg.exec('drop schema public cascade; create schema public;');
      await migrate(db);
    },
    close: () => pg.close(),
  };
}
