// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { PgliteDatabase } from '../../data/database';
import { MIGRATIONS, migrate } from '../../data/migrations';
import { openMemoryDb, MemoryDb } from '../../data/memory-db.spec-util';
import type { ProductInput } from '../../data/models';
import { ProductRepo } from '../../data/repos/product-repo';
import { SyncRepo } from '../../data/repos/sync-repo';
import { seedDemo } from '../../data/seed-demo';
import { exportDatabaseSql, restoreDatabaseSql } from './sql-export';

const NAME = `Té "Mañana" O'Higgins`;

/** An own authorized invoice of homologación (Factura B, punto de venta 1, number `nro`). */
const authorizedInvoice = (id: string, nro: number) =>
  `insert into invoice (id, kind, letter, cbte_tipo, pto_vta, nro, cbte_fch, status, environment, doc_tipo, doc_nro,
     condicion_iva_receptor_id, receiver_name, total, neto, iva, exento, no_gravado, cae, cae_vto)
   values ('${id}', 'factura', 'B', 6, 1, ${nro}, '2026-12-05', 'authorized', 'homo', 99, '0',
     5, 'Consumidor Final', 121.00, 100.00, 21.00, 0.00, 0.00, '12345678901234', '2026-12-15')`;

/** Cierre 1 of homologación, closing one such invoice paid in efectivo. Pesos with 2 decimals, in the jsonb too. */
const cierreOfOneInvoice = (id: string) =>
  `insert into caja_cierre (id, environment, numero, closed_at, count, total, credit_notes, by_letter, by_payment,
     efectivo_inicial, efectivo_caja, efectivo_retirado, efectivo_final)
   values ('${id}', 'homo', 1, '2026-12-05T21:30:00Z', 1, 121.00, 0.00, '{"B": 121.00}', '{"efectivo": 121.00}',
     1000.00, 1121.00, 500.00, 621.00)`;

/** The tests that create PGlite instances take a few seconds when the full suite loads the machine. */
const PGLITE_TIMEOUT = 20_000;

describe('SQL backup', () => {
  let src: MemoryDb;
  let sql: string;

  beforeAll(async () => {
    src = await openMemoryDb();
    await seedDemo(src.db);
    // Sync on: its log and identity must stay out of the file.
    await new SyncRepo(src.db).enable('Caja 1', 3, 'homo');
    await src.db.save(async (tx) => {
      // A real workspace's company (the seed is the demo's): restoring into real refuses demo data.
      await tx.query(`update company set environment = 'homo'`);
      await tx.query(
        `insert into product (id, code, barcode, description, price, iva_kind, iva_id, search)
         values ('11111111-1111-4111-8111-111111111111', 'TE-1', null, $1, 1234.56, 'gravado', 5, 'te')`,
        [NAME],
      );
      await tx.query(
        `insert into invoice (id, kind, letter, cbte_tipo, pto_vta, nro, cbte_fch, status, environment, doc_tipo, doc_nro,
           condicion_iva_receptor_id, receiver_name, total, neto, iva, exento, no_gravado, observations, cae, cae_vto)
         values ('22222222-2222-4222-8222-222222222222', 'factura', 'B', 6, 1, 1, '2026-12-05', 'authorized', 'homo', 99, '0',
           5, 'Consumidor Final', 1234.56, 1020.30, 214.26, 0, 0, $1::text::jsonb, '12345678901234', '2026-12-15')`,
        [JSON.stringify([{ Code: 1, Msg: `Dijo "hola" y O'Higgins` }])],
      );
      await tx.query(
        `insert into afip_ticket (environment, cuit, service, token, sign, expires_at)
         values ('homo', '20111111112', 'wsfe', 'TOKEN-SECRETO', 'SIGN-SECRETO', now() + interval '12 hours')`,
      );
    });
    sql = await exportDatabaseSql(src.db, { workspace: 'real', createdAt: new Date('2026-12-05T15:00:00.000Z') });
  });
  afterAll(() => src.close());

  it('starts with the exact header lines', () => {
    expect(sql.split('\n').slice(0, 5)).toEqual([
      '-- Facturador backup v1',
      '-- workspace: real',
      '-- created_at: 2026-12-05T15:00:00.000Z',
      '-- schema_version: 5',
      '-- pglite: 0.6.1',
    ]);
    expect(sql).toContain('\nBEGIN;\n');
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true);
  });

  it('Ruling 9: keeps the afip_ticket DDL but none of its rows', () => {
    expect(sql).toContain('create table if not exists afip_ticket');
    expect(sql).not.toMatch(/INSERT INTO afip_ticket/);
    expect(sql).not.toContain('TOKEN-SECRETO');
    expect(sql).not.toContain('SIGN-SECRETO');
  });

  it('never writes the sync log or this register\'s sync identity', () => {
    expect(sql).toContain('create table if not exists sync_event');
    expect(sql).not.toMatch(/^INSERT INTO sync_/m);
  });

  it('restoring into a database with sync on logs none of the restored rows and keeps its sync identity', async () => {
    const dst = await openMemoryDb();
    try {
      const sync = new SyncRepo(dst.db);
      const state = await sync.enable('Caja 2', 5, 'homo');
      const log = () => dst.db.query('select register_id, seq, hlc, kind from sync_event order by register_id, seq');
      const before = await log();

      await restoreDatabaseSql(dst.db, sql, { workspace: 'real' });
      expect(await dst.db.query(`select 1 from product where code = 'TE-1'`)).toHaveLength(1);
      expect(await log()).toEqual(before);
      expect(await sync.state()).toEqual(state);
      expect(await sync.registers()).toEqual([
        { registerId: state.registerId, name: 'Caja 2', puntoVenta: 5, updatedAt: expect.any(String), lastSeenAt: null, self: true },
      ]);

      // The triggers are back: the next edit is synced again.
      await new ProductRepo(dst.db).upsert({
        code: 'NUEVO', barcode: null, description: 'Después del restore', price: 100, iva: { kind: 'exento' }, category: null,
      });
      expect(await sync.pendingCount()).toBe(before.length + 1);
    } finally {
      await dst.close();
    }
  }, PGLITE_TIMEOUT);

  it('restoring a v1 backup (no sync_hlc) into a database with sync on logs nothing and migrate brings the triggers back', async () => {
    // A file written before migration 2: v1 DDL only, rows without sync_hlc (nor cierre_id).
    const v1pg = await PGlite.create();
    const v1 = new PgliteDatabase(v1pg);
    await v1.exec(`create table schema_migration (version integer primary key, applied_at timestamptz not null default now());
      ${MIGRATIONS[0].sql}
      insert into schema_migration (version) values (1);
      insert into product (code, description, price, iva_kind, search) values ('V1', 'De la v1', 10, 'exento', 'v1');`);
    const file = (await exportDatabaseSql(v1, { workspace: 'real', createdAt: new Date('2026-12-01T10:00:00.000Z') }))
      .replace('-- schema_version: 5', '-- schema_version: 1')
      .replace(MIGRATIONS[1].sql.trim(), '')
      .replace(MIGRATIONS[2].sql.trim(), '')
      .replace(MIGRATIONS[3].sql.trim(), '')
      .replace(MIGRATIONS[4].sql.trim(), '');
    await v1pg.close();
    expect(file).not.toContain('sync_');

    const dst = await openMemoryDb();
    try {
      const sync = new SyncRepo(dst.db);
      await sync.enable('Caja 2', 5, 'homo');
      const before = await sync.pendingCount();
      await restoreDatabaseSql(dst.db, file, { workspace: 'real' });
      expect(await dst.db.query('select code, sync_hlc from product')).toEqual([{ code: 'V1', sync_hlc: null }]);
      expect(await sync.pendingCount()).toBe(before);
      await new ProductRepo(dst.db).upsert({
        code: 'V1', barcode: null, description: 'Editado', price: 1000, iva: { kind: 'exento' }, category: null,
      });
      expect(await sync.pendingCount()).toBe(before + 1);
    } finally {
      await dst.close();
    }
  }, PGLITE_TIMEOUT);

  it('keeps the register ids this device used before turning sync off: they are not the backup\'s to change', async () => {
    const dst = await openMemoryDb();
    try {
      const sync = new SyncRepo(dst.db);
      const first = (await sync.enable('Caja 1', 3, 'homo')).registerId;
      const file = await exportDatabaseSql(dst.db, { workspace: 'real', createdAt: new Date('2026-12-06T10:00:00.000Z') });
      await sync.disable();
      await restoreDatabaseSql(dst.db, file, { workspace: 'real' });
      expect(await sync.formerRegisterIds()).toEqual([first]);
      const second = (await sync.enable('Caja 1', 3, 'homo')).registerId;

      // A backup that already knew an id keeps it too, once.
      const later = await exportDatabaseSql(dst.db, { workspace: 'real', createdAt: new Date('2026-12-06T11:00:00.000Z') });
      await sync.disable();
      await restoreDatabaseSql(dst.db, later, { workspace: 'real' });
      expect(await sync.formerRegisterIds()).toEqual([first, second]);
    } finally {
      await dst.close();
    }
  }, PGLITE_TIMEOUT);

  describe('with sync on, a restore catches up with the other registers', () => {
    const item = (code: string, price: number, description = 'Producto'): ProductInput => ({
      code, barcode: null, description, price, iva: { kind: 'exento' }, category: null,
    });

    it("brings back the rows other registers created or changed since the backup, not this register's own edits", async () => {
      const [here, peer] = await Promise.all([openMemoryDb(), openMemoryDb()]);
      try {
        const hereSync = new SyncRepo(here.db);
        const peerSync = new SyncRepo(peer.db);
        await hereSync.enable('Caja 1', 3, 'homo');
        const { registerId: peerId } = await peerSync.enable('Caja 2', 4, 'homo');
        const pull = async () => {
          const page = await peerSync.pending();
          if (!page) return;
          expect((await hereSync.applyRemote(peerId, page.events, 3)).conflicts).toEqual([]);
          await peerSync.markPushed(peerId, page.toSeq);
        };
        const theirs = new ProductRepo(peer.db);
        const shared = await theirs.upsert(item('COMPARTIDO', 1000));
        await pull();
        const mine = await new ProductRepo(here.db).upsert(item('MIO', 500, 'Antes del backup'));
        const file = await exportDatabaseSql(here.db, { workspace: 'real', createdAt: new Date('2026-12-06T10:00:00.000Z') });

        await theirs.upsert({ ...item('COMPARTIDO', 2000), id: shared.id });
        const added = await theirs.upsert(item('NUEVO', 300));
        await pull();
        await new ProductRepo(here.db).upsert({ ...item('MIO', 500, 'Después del backup'), id: mine.id });
        const log = () => here.db.query('select register_id, seq, hlc from sync_event order by register_id, seq');
        const before = await log();

        await restoreDatabaseSql(here.db, file, { workspace: 'real' });
        const products = new ProductRepo(here.db);
        expect((await products.get(shared.id))?.price).toBe(2000);
        expect(await products.get(added.id)).toMatchObject({ code: 'NUEVO', price: 300 });
        expect((await products.get(mine.id))?.description).toBe('Antes del backup');
        expect(await log()).toEqual(before);
      } finally {
        await here.close();
        await peer.close();
      }
    }, PGLITE_TIMEOUT);

    it('raises the clock past the restored rows, so the next edit here wins over them', async () => {
      const [from, device] = await Promise.all([openMemoryDb(), openMemoryDb()]);
      try {
        await new SyncRepo(from.db).enable('Caja 1', 3, 'homo');
        // That register's clock ran a day ahead (it had seen another register whose clock was ahead).
        await from.db.save((tx) => tx.query('update sync_state set hlc_ms = $1', [Date.now() + 86_400_000]));
        const p = await new ProductRepo(from.db).upsert(item('ADELANTADO', 100));
        const [{ sync_hlc: restored }] = await from.db.query<{ sync_hlc: string }>(
          'select sync_hlc from product where id = $1',
          [p.id],
        );
        const file = await exportDatabaseSql(from.db, { workspace: 'real', createdAt: new Date('2026-12-06T10:00:00.000Z') });

        const deviceSync = new SyncRepo(device.db);
        await deviceSync.enable('Caja 3', 5, 'homo');
        await restoreDatabaseSql(device.db, file, { workspace: 'real' });
        await new ProductRepo(device.db).upsert({ ...item('ADELANTADO', 200), id: p.id });
        const edit = (await deviceSync.pending())!.events.at(-1)!;
        expect(edit.entityId).toBe(p.id);
        expect(edit.hlc > restored).toBe(true);
      } finally {
        await from.close();
        await device.close();
      }
    }, PGLITE_TIMEOUT);
  });

  it('round-trips products, jsonb and prices into a fresh database', async () => {
    const dst = new PgliteDatabase(await PGlite.create());
    await migrate(dst);
    await restoreDatabaseSql(dst, sql, { workspace: 'real' });

    const count = async (db: PgliteDatabase) =>
      (await db.query<{ n: string }>('select count(*)::text as n from product'))[0].n;
    expect(await count(dst)).toBe(await count(src.db));

    const [p] = await dst.query<{ description: string; barcode: string | null; price: string }>(
      `select description, barcode, price::text as price from product where code = 'TE-1'`,
    );
    expect(p.description).toBe(NAME);
    expect(p.barcode).toBeNull();
    expect(Math.round(Number(p.price) * 100)).toBe(123456);

    const [i] = await dst.query<{ observations: unknown; total: string; neto: string }>(
      `select observations, total::text as total, neto::text as neto from invoice`,
    );
    expect(i.observations).toEqual([{ Code: 1, Msg: `Dijo "hola" y O'Higgins` }]);
    expect(Math.round(Number(i.total) * 100)).toBe(123456);
    expect(Math.round(Number(i.neto) * 100)).toBe(102030);

    expect(await dst.query('select 1 from afip_ticket')).toHaveLength(0);
    // The restored database keeps migrating cleanly.
    expect(await migrate(dst)).toBe(5);
  }, PGLITE_TIMEOUT);

  it('round-trips cierres and invoice.cierre_id', async () => {
    const CIERRE = '33333333-3333-4333-8333-333333333333';
    const MARKED = '44444444-4444-4444-8444-444444444444';
    const OPEN = '55555555-5555-4555-8555-555555555555';
    const [from, dst] = await Promise.all([openMemoryDb(), openMemoryDb()]);
    try {
      await from.db.save(async (tx) => {
        await tx.query(cierreOfOneInvoice(CIERRE));
        await tx.query(authorizedInvoice(MARKED, 1));
        await tx.query(authorizedInvoice(OPEN, 2));
        await tx.query('update invoice set cierre_id = $1 where id = $2', [CIERRE, MARKED]);
      });
      const file = await exportDatabaseSql(from.db, { workspace: 'real', createdAt: new Date('2026-12-07T10:00:00.000Z') });

      await restoreDatabaseSql(dst.db, file, { workspace: 'real' });
      const cierres = (m: MemoryDb) => m.db.query('select to_jsonb(c) as c from caja_cierre c');
      const marks = (m: MemoryDb) => m.db.query('select id, cierre_id from invoice order by nro');
      expect(await cierres(dst)).toHaveLength(1);
      expect(await cierres(dst)).toEqual(await cierres(from));
      expect(await marks(dst)).toEqual([
        { id: MARKED, cierre_id: CIERRE },
        { id: OPEN, cierre_id: null },
      ]);
    } finally {
      await from.close();
      await dst.close();
    }
  }, PGLITE_TIMEOUT);

  it('restoring a schema 2 backup leaves every invoice in the open caja', async () => {
    // A file written before migration 3: v1 and v2 DDL only, no caja_cierre, invoices without cierre_id.
    const ID = '66666666-6666-4666-8666-666666666666';
    const v2pg = await PGlite.create();
    const v2 = new PgliteDatabase(v2pg);
    await v2.exec(`create table schema_migration (version integer primary key, applied_at timestamptz not null default now());
      ${MIGRATIONS[0].sql}
      ${MIGRATIONS[1].sql}
      insert into schema_migration (version) values (1), (2);
      ${authorizedInvoice(ID, 1)};`);
    const file = (await exportDatabaseSql(v2, { workspace: 'real', createdAt: new Date('2026-12-06T10:00:00.000Z') }))
      .replace('-- schema_version: 5', '-- schema_version: 2')
      .replace(MIGRATIONS[2].sql.trim(), '')
      .replace(MIGRATIONS[3].sql.trim(), '')
      .replace(MIGRATIONS[4].sql.trim(), '');
    await v2pg.close();
    expect(file).not.toContain('cierre');

    const dst = await openMemoryDb();
    try {
      // This database had closed a caja: the restore replaces it with the file's state, which has no cierre.
      const CIERRE = '77777777-7777-4777-8777-777777777777';
      const CLOSED = '88888888-8888-4888-8888-888888888888';
      await dst.db.save(async (tx) => {
        await tx.query(cierreOfOneInvoice(CIERRE));
        await tx.query(authorizedInvoice(CLOSED, 2));
        await tx.query('update invoice set cierre_id = $1 where id = $2', [CIERRE, CLOSED]);
      });

      await restoreDatabaseSql(dst.db, file, { workspace: 'real' });
      expect(await dst.db.query('select count(*)::int as n from caja_cierre')).toEqual([{ n: 0 }]);
      expect(await dst.db.query('select id, cierre_id from invoice')).toEqual([{ id: ID, cierre_id: null }]);
    } finally {
      await dst.close();
    }
  }, PGLITE_TIMEOUT);

  it('restoring a schema 3 backup gives every stamped product and client its column clocks', async () => {
    // A file written before migration 4 by a register with sync on: rows with sync_hlc, without sync_clocks.
    const P = '99999999-9999-4999-8999-999999999991';
    const C = '99999999-9999-4999-8999-999999999992';
    const v3pg = await PGlite.create();
    const v3 = new PgliteDatabase(v3pg);
    await v3.exec(`create table schema_migration (version integer primary key, applied_at timestamptz not null default now());
      ${MIGRATIONS[0].sql}
      ${MIGRATIONS[1].sql}
      ${MIGRATIONS[2].sql}
      insert into schema_migration (version) values (1), (2), (3);
      insert into sync_state (register_id, register_name, environment) values (gen_random_uuid(), 'Caja 1', 'homo');
      insert into product (id, code, description, price, iva_kind, iva_id, search)
        values ('${P}', 'V3', 'De la v3', 10, 'gravado', 5, 'v3');
      insert into client (id, doc_tipo, doc_nro, razon_social, condicion_iva_receptor_id, search)
        values ('${C}', 80, '30700000016', 'Ferretería', 1, 'ferreteria 30700000016');
      insert into product (code, description, price, iva_kind, search) values ('SIN', 'Sin reloj', 10, 'exento', 'sin');
      update product set sync_hlc = null where code = 'SIN';`);
    const file = (await exportDatabaseSql(v3, { workspace: 'real', createdAt: new Date('2026-12-07T10:00:00.000Z') }))
      .replace('-- schema_version: 5', '-- schema_version: 3')
      .replace(MIGRATIONS[3].sql.trim(), '')
      .replace(MIGRATIONS[4].sql.trim(), '');
    await v3pg.close();
    expect(file).not.toContain('sync_clocks');

    const dst = await openMemoryDb();
    try {
      const sync = new SyncRepo(dst.db);
      const { registerId } = await sync.enable('Caja 2', 5, 'homo');
      await sync.setCursor(registerId, '1765000000.0.abc-1-2', new Date('2026-12-07T09:00:00.000Z'));
      const before = await sync.pendingCount();
      await restoreDatabaseSql(dst.db, file, { workspace: 'real' });
      // The file has no migration 4: migrate() runs it after the file, and the restore still keeps the cursor unmarked.
      expect((await sync.state())?.pullCursor).toBe('1765000000.0.abc-1-2');
      const synced = async (table: string) =>
        (
          await dst.db.query<{ c: string }>(
            `select column_name as c from information_schema.columns
              where table_schema = 'public' and table_name = $1 and column_name <> 'id'
                and not column_name = any(sync_local_only($1))`,
            [table],
          )
        ).map((r) => r.c);
      for (const [table, id] of [['product', P], ['client', C]] as const) {
        const [{ sync_hlc, sync_clocks }] = await dst.db.query<{ sync_hlc: string; sync_clocks: Record<string, string> }>(
          `select sync_hlc, sync_clocks from ${table} where id = $1`,
          [id],
        );
        expect(sync_hlc).toMatch(/^\d{15}\.\d{6}\./);
        expect(sync_clocks).toEqual(Object.fromEntries((await synced(table)).map((c) => [c, sync_hlc])));
      }
      expect(await dst.db.query(`select sync_clocks from product where code = 'SIN'`)).toEqual([{ sync_clocks: null }]);
      expect(await sync.pendingCount()).toBe(before);
    } finally {
      await dst.close();
    }
  }, PGLITE_TIMEOUT);

  it('a backup taken with sync on restores into the same database, keeping the pull cursor exactly as it was', async () => {
    const db = await openMemoryDb();
    try {
      await seedDemo(db.db);
      const sync = new SyncRepo(db.db);
      const state = await sync.enable('Caja 1', 3, 'homo');
      await db.db.save((tx) => tx.query(`update company set environment = 'homo'`));
      const p = await new ProductRepo(db.db).upsert({
        code: 'V4', barcode: null, description: 'Con relojes', price: 1000, iva: { kind: 'exento' }, category: null,
      });
      await sync.setCursor(state.registerId, '1765000000.0.abc-1-2', new Date('2026-12-07T09:00:00.000Z'));
      const rows = () =>
        db.db.query('select id, code, description, price::text, sync_hlc, sync_clocks from product order by id');
      const before = { rows: await rows(), settings: await db.db.query('select key, value from setting order by key') };
      const file = await exportDatabaseSql(db.db, { workspace: 'real', createdAt: new Date('2026-12-07T10:00:00.000Z') });

      await restoreDatabaseSql(db.db, file, { workspace: 'real' });
      expect(await db.db.query('select version from schema_migration order by version')).toEqual([
        { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 },
      ]);
      expect(await rows()).toEqual(before.rows);
      expect(before.rows.find((r) => (r as { id: string }).id === p.id)).toMatchObject({ sync_clocks: expect.any(Object) });
      expect(await db.db.query('select key, value from setting order by key')).toEqual(before.settings);
      // Migration 4 ran again (the file's copy, then migrate()), but a restore touches no sync table: the cursor is
      // put back as it was, unmarked, so the next pull goes on from it instead of re-reading 179 days of mailbox.
      expect(await sync.state()).toEqual({ ...state, pullCursor: '1765000000.0.abc-1-2', lastSyncAt: '2026-12-07T09:00:00.000Z' });
      await restoreDatabaseSql(db.db, file, { workspace: 'real' });
      expect((await sync.state())?.pullCursor).toBe('1765000000.0.abc-1-2');
    } finally {
      await db.close();
    }
  }, PGLITE_TIMEOUT);

  it('a real v3 to v4 upgrade still marks the cursor, and a restore keeps that mark as it is (the re-read goes on)', async () => {
    const pg = await PGlite.create();
    const db = new PgliteDatabase(pg);
    try {
      await db.exec(`create table schema_migration (version integer primary key, applied_at timestamptz not null default now());
        ${MIGRATIONS.slice(0, 3).map((m) => m.sql).join('\n')}
        insert into schema_migration (version) values (1), (2), (3);
        insert into sync_state (register_id, register_name, environment, pull_cursor)
          values (gen_random_uuid(), 'Caja 1', 'homo', '1765000000.0.abc-1-2');`);
      // The update from phase 1 (Database.open runs migrate): migration 4 marks the cursor.
      expect(await migrate(db)).toBe(5);
      const sync = new SyncRepo(db);
      expect((await sync.state())?.pullCursor).toBe('r:1765000000.0.abc-1-2');

      const file = await exportDatabaseSql(db, { workspace: 'real', createdAt: new Date('2026-12-07T10:00:00.000Z') });
      await restoreDatabaseSql(db, file, { workspace: 'real' });
      expect((await sync.state())?.pullCursor).toBe('r:1765000000.0.abc-1-2');
    } finally {
      await pg.close();
    }
  }, PGLITE_TIMEOUT);

  it('rejects a file without the header and leaves the database alone', async () => {
    await expect(restoreDatabaseSql(src.db, 'select 1', { workspace: 'real' })).rejects.toThrow(/backup/i);
    expect(await src.db.query('select 1 from product limit 1')).toHaveLength(1);
  });

  describe('I3: refuses a file from another workspace, a newer app or demo data, before touching anything', () => {
    async function refused(file: string, workspace: 'demo' | 'real', message: RegExp) {
      await expect(restoreDatabaseSql(src.db, file, { workspace })).rejects.toThrow(message);
      expect(await src.db.query(`select 1 from product where code = 'TE-1'`)).toHaveLength(1);
    }

    it('a demo backup is refused in the real workspace (and a real one in the demo)', async () => {
      const demo = sql.replace('-- workspace: real', '-- workspace: demo');
      await refused(demo, 'real', /Ese backup es de la demo y estás en tu espacio con CUIT/);
      await refused(sql, 'demo', /Ese backup es de tu espacio con CUIT y estás en la demo/);
      await refused(sql.replace('-- workspace: real\n', ''), 'real', /no es un backup de Facturador/);
    });

    it('a backup from a newer schema is refused', async () => {
      await refused(sql.replace('-- schema_version: 5', '-- schema_version: 6'), 'real', /versión más nueva/);
    });

    it('demo data (company or invoices in the demo environment) is refused in the real workspace, even with a real header', async () => {
      const demoCompany = sql.replace(/(INSERT INTO company \([^)]*\) VALUES \([^\n]*)'homo'/, "$1'demo'");
      expect(demoCompany).not.toBe(sql);
      await refused(demoCompany, 'real', /datos de la demo/);
      const demoInvoice = sql.replace(/(INSERT INTO invoice \([^)]*\) VALUES \([^\n]*)'homo'/, "$1'demo'");
      expect(demoInvoice).not.toBe(sql);
      await refused(demoInvoice, 'real', /datos de la demo/);
    });
  });

  it('a broken file rolls back and keeps the data', async () => {
    const broken = sql.replace(/COMMIT;\s*$/, "INSERT INTO nope (x) VALUES (1);\nCOMMIT;\n");
    await expect(restoreDatabaseSql(src.db, broken, { workspace: 'real' })).rejects.toThrow();
    expect(await src.db.query('select 1 from product limit 1')).toHaveLength(1);
  });
});
