// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { PgliteDatabase } from './database';
import { MIGRATIONS, SCHEMA_TABLES_IN_ORDER, SYNC_NOTIFY_CHANNEL, migrate } from './migrations';
import type { ProductInput } from './models';
import { ClientRepo } from './repos/client-repo';
import { ProductRepo } from './repos/product-repo';
import { CLOCK_GROUPS, LOCAL_ONLY, ROW_KINDS } from './repos/sync-apply';
import { SyncRepo } from './repos/sync-repo';

const OTHER = '6f1c1b8e-0000-4000-8000-000000000002';
const hlcAt = (ms: number, register: string) => `${String(ms).padStart(15, '0')}.000000.${register}`;

describe('migrate', () => {
  let pg: PGlite;
  let db: PgliteDatabase;

  beforeEach(async () => {
    pg = await PGlite.create();
    db = new PgliteDatabase(pg);
  });
  afterEach(() => pg.close());

  /** A database at migration `upTo` (1 to 3), migrated the way that version of the app did it. */
  async function databaseAt(upTo: number): Promise<void> {
    await db.exec(
      'create table schema_migration (version integer primary key, applied_at timestamptz not null default now())',
    );
    const done = MIGRATIONS.slice(0, upTo);
    await db.exec(
      `${done.map((m) => m.sql).join('\n')}\ninsert into schema_migration (version) values ${done.map((m) => `(${m.version})`).join(', ')};`,
    );
  }

  /**
   * Sync turned on as a phase 1 register did it (SyncRepo's own enable is v4 code): this register's sync_state row,
   * its `register` event and a pull cursor. Rows written afterwards are stamped and logged by that version's trigger.
   */
  async function enableUnderPhase1(): Promise<string> {
    const [{ register_id }] = await db.query<{ register_id: string }>(
      `insert into sync_state (register_id, register_name, environment, pull_cursor)
       values (gen_random_uuid(), 'Caja 1', 'demo', '1765000000.0.abc-1-2') returning register_id`,
    );
    await db.save((tx) =>
      tx.query(
        `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
         values ($1, 1, sync_next_hlc(), 'register', $1, '{"name": "Caja 1", "puntoVenta": 3}')`,
        [register_id],
      ),
    );
    return register_id;
  }

  /** Per synced table, its synced columns: every column but `id` and the local-only ones. */
  async function syncedColumns(table: 'product' | 'client'): Promise<string[]> {
    const rows = await db.query<{ c: string }>(
      `select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1`,
      [table],
    );
    return rows.map((r) => r.c).filter((c) => c !== 'id' && !LOCAL_ONLY[table].includes(c));
  }

  it('applies v1 to v5 to an empty database and is a no-op the second time', async () => {
    expect(await migrate(db)).toBe(5);
    const first = await db.query('select version, applied_at from schema_migration order by version');
    expect(first).toHaveLength(5);

    expect(await migrate(db)).toBe(5);
    expect(await db.query('select version, applied_at from schema_migration order by version')).toEqual(first);
  });

  it('creates the tables listed in SCHEMA_TABLES_IN_ORDER, plus the migration log and the sync tables (never backed up)', async () => {
    await migrate(db);
    expect(SCHEMA_TABLES_IN_ORDER).toEqual([
      'company', 'setting', 'product', 'client', 'sale', 'sale_line', 'caja_cierre',
      'invoice', 'afip_ticket', 'sim_state', 'backup_secret', 'backup_log',
    ]);
    const rows = await db.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public'",
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual(
      [
        ...SCHEMA_TABLES_IN_ORDER, 'schema_migration',
        'sync_coverage', 'sync_event', 'sync_quarantine', 'sync_register', 'sync_state',
      ].sort(),
    );
  });

  it('v2 stamps product, client and invoice with sync_hlc through the sync triggers (v4 adds the delete guard)', async () => {
    await migrate(db);
    const cols = await db.query<{ table_name: string }>(
      `select table_name from information_schema.columns
        where table_schema = 'public' and column_name = 'sync_hlc' and data_type = 'text' order by table_name`,
    );
    expect(cols.map((c) => c.table_name)).toEqual(['client', 'invoice', 'product']);
    const triggers = await db.query<{ name: string; tbl: string }>(
      `select tgname as name, tgrelid::regclass::text as tbl from pg_trigger where not tgisinternal order by tgname`,
    );
    expect(triggers).toEqual([
      { name: 'client_no_delete', tbl: 'client' },
      { name: 'client_sync', tbl: 'client' },
      { name: 'client_sync_log', tbl: 'client' },
      { name: 'invoice_no_delete', tbl: 'invoice' },
      { name: 'invoice_sync', tbl: 'invoice' },
      { name: 'invoice_sync_log', tbl: 'invoice' },
      { name: 'product_no_delete', tbl: 'product' },
      { name: 'product_sync', tbl: 'product' },
      { name: 'product_sync_log', tbl: 'product' },
    ]);
    const fns = await db.query<{ name: string }>(
      `select proname as name from pg_proc where pronamespace = 'public'::regnamespace and prolang = (select oid from pg_language where lanname = 'plpgsql') order by proname`,
    );
    expect(fns.map((f) => f.name)).toEqual([
      'sync_capture', 'sync_next_hlc', 'sync_observe_hlc', 'sync_refuse_delete', 'sync_stamp_clocks',
    ]);
  });

  it('v2 upgrades a v1 database in place, keeping its rows and logging none of them', async () => {
    await databaseAt(1);
    await db.exec(
      `insert into product (code, description, price, iva_kind, search) values ('V1', 'De la v1', 10, 'exento', 'v1')`,
    );
    expect(await migrate(db)).toBe(5);
    expect(await db.query(`select code, sync_hlc from product`)).toEqual([{ code: 'V1', sync_hlc: null }]);
    expect(await db.query('select 1 from sync_event')).toHaveLength(0);
  });

  it('v3 upgrades a v2 database in place with sync on: no event is logged and each invoice keeps its clock', async () => {
    await databaseAt(2);
    await enableUnderPhase1();
    await db.save((tx) =>
      tx.query(
        `insert into invoice (kind, letter, cbte_tipo, pto_vta, nro, cbte_fch, status, environment, doc_tipo, doc_nro,
           condicion_iva_receptor_id, receiver_name, total, neto, iva, exento, no_gravado, cae, cae_vto)
         values ('factura', 'B', 6, 3, 1, '2026-12-05', 'authorized', 'demo', 99, '0',
           5, 'Consumidor final', 121.00, 100.00, 21.00, 0.00, 0.00, '12345678901234', '2026-12-15')`,
      ),
    );
    const log = () => db.query<{ kind: string }>('select register_id, seq, hlc, kind, entity_id from sync_event order by seq');
    const clocks = () => db.query<{ id: string; sync_hlc: string | null }>('select id, sync_hlc from invoice');
    const before = { log: await log(), clocks: await clocks() };
    expect(before.log.map((e) => e.kind)).toEqual(['register', 'invoice']);
    expect(before.clocks[0].sync_hlc).toMatch(/^\d{15}\.\d{6}\./);

    expect(await migrate(db)).toBe(5);
    expect(await log()).toEqual(before.log);
    expect(await clocks()).toEqual(before.clocks);
  });

  it('v4 upgrades a v3 database with sync on: every product and client gets each synced column at its sync_hlc, no event is logged, sync_hlc unchanged', async () => {
    await databaseAt(3);
    // Written while sync was off: no clock, so no column clocks either. The default client never syncs.
    await new ProductRepo(db).upsert({
      code: 'OFF', barcode: null, description: 'Sin sincronizar', price: 1000, iva: { kind: 'exento' }, category: null,
    });
    await new ClientRepo(db).upsert({
      docTipo: 99, docNro: '0', razonSocial: 'Consumidor final', condicionIvaReceptorId: 5, domicilio: null, email: null,
      isDefault: true,
    });
    await enableUnderPhase1();
    const products = new ProductRepo(db);
    const p = await products.upsert({
      code: 'P-1', barcode: '779', description: 'Té', price: 189000, iva: { kind: 'gravado', ivaId: 4 }, category: null,
    });
    await products.upsert({
      code: 'P-1', barcode: '779', description: 'Té en saquitos', price: 189000, iva: { kind: 'gravado', ivaId: 4 },
      category: null,
    });
    await new ClientRepo(db).upsert({
      docTipo: 80, docNro: '30700000016', razonSocial: 'Ferretería', condicionIvaReceptorId: 1, domicilio: null, email: null,
    });
    const rows = () =>
      db.query<{ tbl: 'product' | 'client'; id: string; sync_hlc: string | null; updated_at: Date }>(
        `select 'product' as tbl, id, sync_hlc, updated_at from product
         union all select 'client', id, sync_hlc, updated_at from client order by tbl, id`,
      );
    const log = () => db.query('select register_id, seq, hlc, kind, entity_id, payload from sync_event order by seq');
    const before = { rows: await rows(), log: await log() };
    expect(before.rows.filter((r) => r.sync_hlc !== null)).toHaveLength(2);

    expect(await migrate(db)).toBe(5);
    expect(await rows()).toEqual(before.rows);
    expect(await log()).toEqual(before.log);
    const columns = { product: await syncedColumns('product'), client: await syncedColumns('client') };
    expect(columns.product).toEqual(expect.arrayContaining(['code', 'price', 'iva_kind', 'iva_id', 'active']));
    for (const r of before.rows) {
      const [{ sync_clocks }] = await db.query<{ sync_clocks: Record<string, string> | null }>(
        `select sync_clocks from ${r.tbl} where id = $1`,
        [r.id],
      );
      expect(sync_clocks).toEqual(
        r.sync_hlc === null ? null : Object.fromEntries(columns[r.tbl].map((c) => [c, r.sync_hlc])),
      );
    }
    expect(before.rows.find((r) => r.id === p.id)?.sync_hlc).toMatch(/^\d{15}\.\d{6}\./);
  });

  it('v4 backfills column clocks only for rows whose sync_hlc is an HLC', async () => {
    await databaseAt(3);
    await enableUnderPhase1();
    const input = (code: string): ProductInput => ({
      code, barcode: null, description: code, price: 1000, iva: { kind: 'exento' }, category: null,
    });
    const products = new ProductRepo(db);
    const good = await products.upsert(input('BIEN'));
    const bad = await products.upsert(input('MAL'));
    const client = await new ClientRepo(db).upsert({
      docTipo: 96, docNro: '1', razonSocial: 'Cliente', condicionIvaReceptorId: 5, domicilio: null, email: null,
    });
    await db.save(async (tx) => {
      await tx.query("select set_config('facturador.applying', 'on', true)");
      await tx.query(`update product set sync_hlc = 'not-an-hlc' where id = $1`, [bad.id]);
      await tx.query(`update client set sync_hlc = $1 where id = $2`, [`${'9'.repeat(18)}.000000.${OTHER}`, client.id]);
    });

    expect(await migrate(db)).toBe(5);
    const clocks = async (table: string, id: string) =>
      (await db.query<{ c: unknown }>(`select sync_clocks as c from ${table} where id = $1`, [id]))[0].c;
    expect(await clocks('product', good.id)).toEqual(expect.objectContaining({ code: expect.stringMatching(/^\d{15}\./) }));
    expect(await clocks('product', bad.id)).toBeNull();
    expect(await clocks('client', client.id)).toBeNull();
  });

  it('a v3 description edit is not reported as a price write after the upgrade', async () => {
    await databaseAt(3);
    await enableUnderPhase1();
    const input: ProductInput = {
      code: 'P-1', barcode: null, description: 'Té', price: 175000, iva: { kind: 'gravado', ivaId: 5 }, category: null,
    };
    const products = new ProductRepo(db);
    const p = await products.upsert(input);
    const [{ sync_hlc: created }] = await db.query<{ sync_hlc: string }>('select sync_hlc from product where id = $1', [p.id]);
    // Logged by v3 without clocks; migration 4 then puts every column, the price group included, at its clock.
    await products.upsert({ ...input, description: 'Té en saquitos' });
    expect(await migrate(db)).toBe(5);

    // Another register had the product as created and changes only its price, later on its clock.
    const [{ row }] = await db.query<{ row: Record<string, unknown> }>(
      `select to_jsonb(t) - sync_local_only('product') as row from product t where id = $1`,
      [p.id],
    );
    const h = hlcAt(Date.now() + 60_000, OTHER);
    const clocks = { ...Object.fromEntries((await syncedColumns('product')).map((c) => [c, created])), price: h, iva_kind: h, iva_id: h };
    const result = await new SyncRepo(db).applyRemote(
      OTHER,
      [{ seq: 1, hlc: h, kind: 'product', entityId: p.id, payload: { ...row, description: 'Té', price: 1890, clocks, price_base: created } }],
      3,
    );
    expect(result).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
    expect(await products.get(p.id)).toMatchObject({ description: 'Té en saquitos', price: 189000 });
  });

  it('v4 marks the pull cursor without a marker row: upgrading a v3 database with sync on prefixes it with r:, and running migration 4 twice keeps one prefix', async () => {
    await databaseAt(3);
    await enableUnderPhase1();
    expect(await db.query('select pull_cursor from sync_state')).toEqual([{ pull_cursor: '1765000000.0.abc-1-2' }]);
    const settings = () => db.query('select key, value from setting order by key');
    const before = await settings();

    expect(await migrate(db)).toBe(5);
    expect(await db.query('select pull_cursor from sync_state')).toEqual([{ pull_cursor: 'r:1765000000.0.abc-1-2' }]);
    expect(await settings()).toEqual(before);

    // A restore runs migration 4 again (twice: the file's copy, then migrate()): still one prefix.
    const m4 = MIGRATIONS.find((m) => m.version === 4)!.sql;
    await db.exec(m4);
    await db.exec(m4);
    expect(await db.query('select pull_cursor from sync_state')).toEqual([{ pull_cursor: 'r:1765000000.0.abc-1-2' }]);
    // A register that never pulled has nothing to mark.
    await db.exec('update sync_state set pull_cursor = null');
    await db.exec(m4);
    expect(await db.query('select pull_cursor from sync_state')).toEqual([{ pull_cursor: null }]);
    expect(await settings()).toEqual(before);
  });

  it('v4 seeds sync_coverage from history recorded under v3: another register\'s seqs 1, 2, 3 and 5 give covered_seq and held_seq 3, and this register gets no row', async () => {
    await databaseAt(3);
    await enableUnderPhase1();
    await new ProductRepo(db).upsert({
      code: 'P-1', barcode: null, description: 'Propio', price: 1000, iva: { kind: 'exento' }, category: null,
    });
    await db.save(async (tx) => {
      for (const seq of [1, 2, 3, 5]) {
        await tx.query(
          `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
           values ($1, $2, $3, 'register', $1, '{"name": "Caja 2", "puntoVenta": 4}')`,
          [OTHER, seq, hlcAt(Date.now() - 60_000 + seq, OTHER)],
        );
      }
    });
    const coverage = () =>
      db.query<{ register_id: string; covered_seq: number; held_seq: number }>(
        'select register_id, covered_seq::int, held_seq::int from sync_coverage order by register_id',
      );

    expect(await migrate(db)).toBe(5);
    const seeded = await coverage();
    expect(seeded).toEqual([{ register_id: OTHER, covered_seq: 3, held_seq: 3 }]);
    expect(await migrate(db)).toBe(5);
    // A restore replays the migration's text: the seed only ever moves forward, so it changes nothing either.
    await db.exec(MIGRATIONS[3].sql);
    expect(await coverage()).toEqual(seeded);
  });

  it('v4 coverage seed reads sync_event through its primary key, never the whole log', async () => {
    await migrate(db);
    const THIRD = '6f1c1b8e-0000-4000-8000-000000000003';
    await db.save(async (tx) => {
      for (const id of [OTHER, THIRD]) {
        await tx.query(
          `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
           select $1::uuid, g, 'h', 'product', gen_random_uuid(), '{}' from generate_series(1, 2000) g`,
          [id],
        );
        await tx.query('insert into sync_coverage (register_id, covered_seq, held_seq) values ($1, 1990, 1990)', [id]);
      }
    });
    await db.exec('analyze sync_event');
    const seeds = MIGRATIONS[3].sql.match(/^update sync_coverage c set \w+ = \([\s\S]*?;$/gm) ?? [];
    expect(seeds.length).toBe(2);

    for (const sql of seeds) {
      const plan = (await db.query<{ 'QUERY PLAN': string }>(`explain ${sql.slice(0, -1)}`)).map((r) => r['QUERY PLAN']).join('\n');
      // The seed has no register filter, so its outer `exists` may be one pass over sync_event (the insert before it
      // reads the whole log anyway). What runs once per register, the run's end, must walk the primary key.
      const perRegister = plan.slice(plan.indexOf('SubPlan'));
      expect(perRegister).toMatch(/^SubPlan/);
      expect(perRegister).not.toMatch(/Seq Scan|Hash/);
      expect(perRegister).toMatch(/Limit[\s\S]*Index (Only )?Scan using sync_event_pkey on sync_event/);
    }
    await db.exec(MIGRATIONS[3].sql);
    expect(await db.query('select covered_seq::int as c, held_seq::int as h from sync_coverage')).toEqual([
      { c: 2000, h: 2000 },
      { c: 2000, h: 2000 },
    ]);
  });

  it('deleting a product, a client or an invoice is refused', async () => {
    await migrate(db);
    await db.save(async (tx) => {
      await tx.query(`insert into product (code, description, price, iva_kind, search) values ('D-1', 'Borrar', 10, 'exento', 'd-1')`);
      await tx.query(
        `insert into client (doc_tipo, doc_nro, razon_social, condicion_iva_receptor_id, search)
         values (96, '1', 'Borrar', 5, 'borrar 1')`,
      );
      await tx.query(
        `insert into invoice (kind, letter, cbte_tipo, pto_vta, cbte_fch, environment, doc_tipo, doc_nro,
           condicion_iva_receptor_id, receiver_name, total, neto, iva, exento, no_gravado)
         values ('factura', 'B', 6, 3, '2026-12-05', 'demo', 99, '0', 5, 'Consumidor final', 121, 100, 21, 0, 0)`,
      );
    });
    for (const table of ['product', 'client', 'invoice']) {
      await expect(db.save((tx) => tx.query(`delete from ${table}`))).rejects.toMatchObject({
        code: 'P0001',
        message: `Facturador never deletes a ${table}: deactivate it instead`,
      });
      expect(await db.query(`select 1 from ${table}`)).toHaveLength(1);
    }
  });

  it('a logged own event notifies facturador_sync', async () => {
    expect(SYNC_NOTIFY_CHANNEL).toBe('facturador_sync');
    await migrate(db);
    const heard: string[] = [];
    const unlisten = await pg.listen(SYNC_NOTIFY_CHANNEL, (payload) => heard.push(payload));
    // Turning on notifies once, for its register event (SyncRepo appends it directly; the capture adds nothing).
    const { registerId } = await new SyncRepo(db).enable('Caja 1', 3, 'demo');
    await vi.waitFor(() => expect(heard).toEqual([registerId]));
    // The trigger's own event.
    await new ProductRepo(db).upsert({
      code: 'N-1', barcode: null, description: 'Nuevo', price: 1000, iva: { kind: 'exento' }, category: null,
    });
    await vi.waitFor(() => expect(heard).toEqual([registerId, registerId]));
    await unlisten();
  });

  it('no SEQUENCE backs any table', async () => {
    await migrate(db);
    expect(await db.query(`select count(*)::int as n from pg_class where relkind = 'S'`)).toEqual([{ n: 0 }]);
  });

  it('v4 lists sync_clocks among the local-only columns, the same as LOCAL_ONLY', async () => {
    await migrate(db);
    const [{ cols: invoice }] = await db.query<{ cols: string[] }>(`select sync_local_only('invoice') as cols`);
    expect(invoice).toContain('cierre_id');
    expect(invoice).not.toContain('sync_clocks');
    for (const kind of ['product', 'client'] as const) {
      const [{ cols }] = await db.query<{ cols: string[] }>('select sync_local_only($1) as cols', [kind]);
      expect(cols).toContain('sync_clocks');
    }
    for (const kind of ROW_KINDS) {
      const [{ cols }] = await db.query<{ cols: string[] }>('select sync_local_only($1) as cols', [kind]);
      expect(cols).toEqual(LOCAL_ONLY[kind]);
    }
  });

  it("v4's sync_clock_groups() lists the same groups as CLOCK_GROUPS", async () => {
    await migrate(db);
    for (const kind of [...ROW_KINDS, 'register']) {
      const [{ groups }] = await db.query<{ groups: string[][] }>('select sync_clock_groups($1) as groups', [kind]);
      expect(groups).toEqual(kind === 'product' || kind === 'client' ? CLOCK_GROUPS[kind] : []);
    }
  });

  it('stores money as numeric(14,2) and quantities as numeric(12,3)', async () => {
    await migrate(db);
    const cols = await db.query<{ table_name: string; column_name: string; numeric_precision: number; numeric_scale: number }>(
      `select table_name, column_name, numeric_precision, numeric_scale
         from information_schema.columns
        where table_schema = 'public' and data_type = 'numeric'
        order by table_name, column_name`,
    );
    const money = cols.filter((c) => !(c.table_name === 'sale_line' && c.column_name === 'qty'));
    expect(money.map((c) => `${c.table_name}.${c.column_name}`)).toEqual([
      'caja_cierre.credit_notes', 'caja_cierre.efectivo_caja', 'caja_cierre.efectivo_final',
      'caja_cierre.efectivo_inicial', 'caja_cierre.efectivo_retirado', 'caja_cierre.total',
      'invoice.exento', 'invoice.iva', 'invoice.neto', 'invoice.no_gravado', 'invoice.total',
      'product.price', 'sale.total', 'sale_line.unit_price',
    ]);
    for (const c of money) expect([c.numeric_precision, c.numeric_scale]).toEqual([14, 2]);
    const qty = cols.find((c) => c.table_name === 'sale_line' && c.column_name === 'qty')!;
    expect([qty.numeric_precision, qty.numeric_scale]).toEqual([12, 3]);
  });

  it('survives a backup restore: the DDL replays over an existing schema and migrate re-records it', async () => {
    await migrate(db);
    for (const m of MIGRATIONS) await db.exec(m.sql);
    await db.exec('drop table schema_migration');
    expect(await migrate(db)).toBe(5);
    expect(await db.query('select version from schema_migration order by version')).toEqual([
      { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 },
    ]);
    // add column if not exists ... references adds no second foreign key when the column is already there.
    const fks = await db.query(
      `select conname from pg_constraint where conrelid = 'invoice'::regclass and confrelid = 'caja_cierre'::regclass`,
    );
    expect(fks).toHaveLength(1);
  });
});
