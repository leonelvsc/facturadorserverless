// @vitest-environment node
/// <reference types="node" />
import { createHash } from 'node:crypto';
import { retentionFloorCursor } from '../../sync/mailbox-cursor';
import { handovers, isSignedId, signEvents, verifyEvents } from '../../sync/register-identity';
import type { Handover, HaveVector, SyncEvent } from '../../sync/sync-types';
import { TEST_IDS, testIdentity } from '../../sync/test-registers.spec-util';
import { type DatabaseLike, inTransaction } from '../database';
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import type { PendingInvoice, ProductInput } from '../models';
import { DEMO_CLIENTS, DEMO_PRODUCTS, seedDemo } from '../seed-demo';
import { ClientRepo, clientSearchText } from './client-repo';
import { InvoiceRepo } from './invoice-repo';
import { ProductRepo, productSearchText } from './product-repo';
import { SaleRepo } from './sale-repo';
import { SettingsRepo } from './settings-repo';
import { CLOCK_GROUPS, COVERAGE_ADVANCE, mergeColumns } from './sync-apply';
import { FORMER_REGISTERS_SETTING, type RemoteEvent, type Snapshot, SyncRepo, type SyncConflictReason } from './sync-repo';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HLC = /^\d{15}\.\d{6}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The spec's local-only columns: they never travel in a payload. */
const LOCAL_ONLY = {
  product: ['sync_hlc', 'updated_at', 'tile_slot', 'search', 'sync_clocks'],
  client: ['sync_hlc', 'updated_at', 'search', 'is_default', 'sync_clocks'],
  invoice: ['sync_hlc', 'updated_at', 'sale_id', 'synced_from', 'cierre_id'],
} as const;
type Table = keyof typeof LOCAL_ONLY;

const product: ProductInput = {
  code: 'T-1',
  barcode: null,
  description: 'Producto de prueba',
  price: 100000,
  iva: { kind: 'gravado', ivaId: 5 },
  category: null,
};

const invoice: PendingInvoice = {
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta: 4,
  cbteFch: '2026-12-05',
  environment: 'demo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: {
    total: 5055000,
    neto: 4177686,
    iva: 877314,
    exento: 0,
    noGravado: 0,
    alicuotas: [{ ivaId: 5, base: 4177686, importe: 877314 }],
  },
  associatedInvoiceId: null,
};

const AUTHORIZED = { cae: '76123456789012', caeVto: '2026-12-15', observations: [], qrUrl: null };

describe('SyncRepo', () => {
  /** This register ("Caja 1", punto de venta 3). */
  let a: MemoryDb;
  /** Another register of the same business ("Caja 2", punto de venta 4). */
  let b: MemoryDb;

  beforeAll(async () => {
    [a, b] = await Promise.all([openMemoryDb(), openMemoryDb()]);
  });
  afterAll(async () => {
    await a.close();
    await b.close();
  });
  beforeEach(async () => {
    await a.reset();
    await b.reset();
  });

  /** Every event of this database's own log that is not pushed yet. */
  const own = async (m: MemoryDb): Promise<SyncEvent[]> => (await new SyncRepo(m.db).pending(10_000))?.events ?? [];
  const logSize = async (m: MemoryDb) =>
    (await m.db.query<{ n: number }>('select count(*)::int as n from sync_event'))[0].n;
  const hlcOf = async (m: MemoryDb, table: Table, id: string) =>
    (await m.db.query<{ sync_hlc: string | null }>(`select sync_hlc from ${table} where id = $1`, [id]))[0]?.sync_hlc;
  /** The row as JSON without its local-only columns: what both registers must agree on. */
  const syncedRow = async (m: MemoryDb, table: Table, id: string) =>
    (
      await m.db.query<{ j: Record<string, unknown> }>(
        `select to_jsonb(t) - '{${LOCAL_ONLY[table].join(',')}}'::text[] as j from ${table} t where id = $1`,
        [id],
      )
    )[0]?.j;
  /** Moves a register's clock ahead of the wall clock, so its next writes are later than anything before. */
  const clockAhead = (m: MemoryDb, ms: number) =>
    m.db.save((tx) => tx.query('update sync_state set hlc_ms = $1, hlc_counter = 0', [ms]));
  const expectIncreasing = (hlcs: string[]) => {
    expect([...hlcs].sort()).toEqual(hlcs);
    expect(new Set(hlcs).size).toBe(hlcs.length);
  };

  /** An own authorized invoice (punto de venta 4, number 1). */
  async function authorizedInvoice(m: MemoryDb) {
    const invoices = new InvoiceRepo(m.db);
    const inv = await invoices.insertPending(invoice);
    await invoices.setNumber(inv.id, 1);
    await invoices.markAuthorized(inv.id, AUTHORIZED);
    return inv;
  }

  /** Closes the caja over one invoice: a caja_cierre row, then the invoice's cierre_id. */
  const closeCaja = (m: MemoryDb, invoiceId: string) =>
    m.db.save(async (tx) => {
      const [{ id }] = await tx.query<{ id: string }>(
        `insert into caja_cierre (id, environment, numero, count, total, credit_notes, by_letter, by_payment,
           efectivo_inicial, efectivo_caja, efectivo_retirado, efectivo_final)
         values (gen_random_uuid(), 'demo', 1, 1, 50550, 0, '{"B": 50550}', '{"sin_medio": 50550}', 0, 0, 0, 0)
         returning id`,
      );
      await tx.query('update invoice set cierre_id = $1 where id = $2', [id, invoiceId]);
    });

  async function pair() {
    const here = new SyncRepo(a.db);
    const there = new SyncRepo(b.db);
    const hereId = (await here.enable('Caja 1', 3, 'demo', { registerId: TEST_IDS[0] })).registerId;
    const thereId = (await there.enable('Caja 2', 4, 'demo', { registerId: TEST_IDS[1] })).registerId;
    return { here, there, hereId, thereId };
  }

  describe('the local log', () => {
    it('appends nothing while sync is off', async () => {
      const repo = new SyncRepo(a.db);
      const p = await new ProductRepo(a.db).upsert(product);
      expect(await logSize(a)).toBe(0);
      expect(await hlcOf(a, 'product', p.id)).toBeNull();
      expect(await repo.state()).toBeNull();
      expect(await repo.pending()).toBeNull();
      expect(await repo.pendingCount()).toBe(0);
      expect(await repo.registers()).toEqual([]);
      expect(await repo.announce('Caja 1', 3)).toBe(false);
      await expect(repo.applyRemote('6f1c1b8e-0000-4000-8000-000000000000', [], 3)).rejects.toThrow(/off/);
    });

    it('turning sync on records the register, then every product, non-default client and invoice, seqs 1..n', async () => {
      await seedDemo(a.db);
      const sale = await new SaleRepo(a.db).create();
      const inv = await new InvoiceRepo(a.db).insertPending({ ...invoice, saleId: sale.id });
      const repo = new SyncRepo(a.db);

      const state = await repo.enable('Caja 1', 3, 'demo');
      expect(state).toEqual({
        registerId: expect.stringMatching(UUID),
        registerName: 'Caja 1',
        lastPushedSeq: 0,
        pullCursor: null,
        lastSyncAt: null,
        resyncNeeded: false,
      });

      const n = 1 + DEMO_PRODUCTS.length + (DEMO_CLIENTS.length - 1) + 1;
      const page = (await repo.pending(1000))!;
      expect(page.fromSeq).toBe(1);
      expect(page.toSeq).toBe(n);
      expect(page.events.map((e) => e.seq)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      expect(page.events[0]).toEqual({
        seq: 1,
        hlc: expect.stringMatching(HLC),
        kind: 'register',
        entityId: state.registerId,
        payload: { name: 'Caja 1', puntoVenta: 3 },
      });
      const kinds = page.events.map((e) => e.kind);
      expect(kinds.filter((k) => k === 'product')).toHaveLength(DEMO_PRODUCTS.length);
      expect(kinds.filter((k) => k === 'client')).toHaveLength(DEMO_CLIENTS.length - 1);
      expect(page.events.filter((e) => e.kind === 'invoice').map((e) => e.entityId)).toEqual([inv.id]);
      const def = (await new ClientRepo(a.db).defaultClient())!;
      expect(page.events.some((e) => e.entityId === def.id)).toBe(false);

      expect(page.events.every((e) => HLC.test(e.hlc) && e.hlc.endsWith(state.registerId))).toBe(true);
      // Rows that never synced are stamped from their updated_at (counter 0), never later than the register event.
      for (const e of page.events.slice(1)) {
        const [{ updated_at }] = await a.db.query<{ updated_at: Date }>(`select updated_at from ${e.kind} where id = $1`, [e.entityId]);
        expect(e.hlc).toBe(`${String(new Date(updated_at).getTime()).padStart(15, '0')}.000000.${state.registerId}`);
        expect(await hlcOf(a, e.kind as Table, e.entityId)).toBe(e.hlc);
        expect(e.hlc <= page.events[0].hlc).toBe(true);
      }

      // Already on: nothing changes.
      expect(await repo.enable('Otro nombre', 9, 'demo')).toEqual(state);
      expect(await logSize(a)).toBe(n);
    });

    it("turning sync on keeps a row's existing hlc, stamps the others from their updated_at, and moves the clock past them", async () => {
      const products = new ProductRepo(a.db);
      const kept = await products.upsert({ ...product, code: 'KEPT' });
      const fresh = await products.upsert({ ...product, code: 'FRESH' });
      // KEPT still carries the clock of the write another register made to it (a copy from an earlier group), and
      // that register's clock ran an hour ahead.
      const old = `${String(Date.now() + 3_600_000).padStart(15, '0')}.000004.6f1c1b8e-0000-4000-8000-000000000002`;
      const at = '2026-11-01T10:00:00.123Z';
      await a.db.save(async (tx) => {
        await tx.query('update product set sync_hlc = $1 where id = $2', [old, kept.id]);
        await tx.query('update product set updated_at = $1 where id = $2', [at, fresh.id]);
      });

      const { registerId } = await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const events = await own(a);
      const hlcOfEvent = (id: string) => events.find((e) => e.entityId === id)?.hlc;
      expect(hlcOfEvent(kept.id)).toBe(old);
      const derived = `${String(Date.parse(at)).padStart(15, '0')}.000000.${registerId}`;
      expect(hlcOfEvent(fresh.id)).toBe(derived);
      expect(hlcOfEvent(fresh.id)).toBe(await hlcOf(a, 'product', fresh.id));
      expect(await hlcOf(a, 'product', kept.id)).toBe(old);

      // The next local write is later than every captured stamp, even one from a clock that ran ahead.
      await products.upsert({ ...product, code: 'NEXT' });
      const next = (await own(a)).at(-1)!.hlc;
      expect(next > old && next > derived).toBe(true);
    });

    it("a register joining with an older copy of a row does not overwrite the group's newer write", async () => {
      const there = new SyncRepo(b.db);
      const { registerId: thereId } = await there.enable('Caja 2', 4, 'demo');
      const theirs = new ProductRepo(b.db);
      const p = await theirs.upsert({ ...product, code: 'R-1', price: 100000 });
      const [, created] = (await there.pending())!.events;
      await theirs.upsert({ ...product, id: p.id, code: 'R-1', price: 200000 });

      // This register got only the first write, in a group it has since left (sync off, the copy keeps its clock).
      const here = new SyncRepo(a.db);
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      await here.applyRemote(thereId, [created], 3);
      await a.db.save(async (tx) => {
        await tx.query('delete from sync_event');
        await tx.query('delete from sync_register');
        await tx.query('delete from sync_state');
      });
      expect(await hlcOf(a, 'product', p.id)).toBe(created.hlc);

      const { registerId: hereId } = await here.enable('Caja 1', 3, 'demo');
      const joined = await own(a);
      expect(joined.find((e) => e.entityId === p.id)?.hlc).toBe(created.hlc);
      expect((await there.applyRemote(hereId, joined, 4)).conflicts).toEqual([]);
      expect((await new ProductRepo(b.db).get(p.id))?.price).toBe(200000);
    });

    it('a row edited while sync is off drops the clock of its last synced write, so turning sync on stamps the edit', async () => {
      const products = new ProductRepo(a.db);
      const p = await products.upsert({ ...product, code: 'E-1' });
      const old = `${'1796500000000'.padStart(15, '0')}.000004.6f1c1b8e-0000-4000-8000-000000000002`;
      await a.db.save((tx) => tx.query('update product set sync_hlc = $1 where id = $2', [old, p.id]));

      // A tile is local: the clock stays. An edit of a synced field drops it.
      await products.assignTile(p.id, 2);
      expect(await hlcOf(a, 'product', p.id)).toBe(old);
      await products.upsert({ ...product, id: p.id, code: 'E-1', price: 300000 });
      expect(await hlcOf(a, 'product', p.id)).toBeNull();

      const { registerId } = await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const [{ updated_at }] = await a.db.query<{ updated_at: Date }>('select updated_at from product where id = $1', [p.id]);
      const event = (await own(a)).find((e) => e.entityId === p.id)!;
      expect(event.hlc).toBe(`${String(new Date(updated_at).getTime()).padStart(15, '0')}.000000.${registerId}`);
      expect(event.payload['price']).toBe(3000);
    });

    it("turning sync on logs only this register's own invoices of the sync's AFIP environment", async () => {
      const invoices = new InvoiceRepo(a.db);
      const demo = await invoices.insertPending(invoice);
      await invoices.insertPending({ ...invoice, environment: 'homo' });
      const copy = await invoices.insertPending({ ...invoice, ptoVta: 7 });
      await a.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', ['6f1c1b8e-0000-4000-8000-000000000002', copy.id]));

      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      expect((await own(a)).filter((e) => e.kind === 'invoice').map((e) => e.entityId)).toEqual([demo.id]);
      expect(await hlcOf(a, 'invoice', copy.id)).toBeNull();
    });

    it("with sync on, the log skips invoices of another AFIP environment", async () => {
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const invoices = new InvoiceRepo(a.db);
      const before = (await own(a)).length;
      const homo = await invoices.insertPending({ ...invoice, environment: 'homo' });
      await invoices.setNumber(homo.id, 3);
      expect(await own(a)).toHaveLength(before);
      const demo = await invoices.insertPending(invoice);
      expect((await own(a)).map((e) => e.entityId).slice(before)).toEqual([demo.id]);
    });

    it('payloads leave out exactly the local-only columns, from the trigger and from turning sync on', async () => {
      const columns = async (table: Table) =>
        (
          await a.db.query<{ c: string }>(
            `select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1`,
            [table],
          )
        )
          .map((r) => r.c)
          .filter((c) => !(LOCAL_ONLY[table] as readonly string[]).includes(c))
          .sort();
      const write = async (code: string, doc: string) => {
        await new ProductRepo(a.db).upsert({ ...product, code });
        await new ClientRepo(a.db).upsert({
          docTipo: 96, docNro: doc, razonSocial: 'Cliente', condicionIvaReceptorId: 5, domicilio: null, email: null,
        });
        await new InvoiceRepo(a.db).insertPending(invoice);
      };
      await write('BEFORE-1', '1');
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      await write('AFTER-1', '2');
      const events = await own(a);
      for (const table of ['product', 'client', 'invoice'] as const) {
        const payloads = events.filter((e) => e.kind === table).map((e) => Object.keys(e.payload).sort());
        expect(payloads).toHaveLength(2);
        // Products and clients also carry their column clocks (migration 4); invoices stay row-level.
        expect(payloads[0]).toEqual([...(await columns(table)), ...(table === 'invoice' ? [] : ['clocks'])].sort());
        expect(payloads[1]).toEqual(payloads[0]);
      }
    });

    it('an edit appends the row without its local-only columns; a tile change or an unchanged save appends nothing', async () => {
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const products = new ProductRepo(a.db);
      const p = await products.upsert({ ...product, tileSlot: 2 });

      const created = (await own(a)).at(-1)!;
      expect(created).toMatchObject({ seq: 2, kind: 'product', entityId: p.id, hlc: expect.stringMatching(HLC) });
      expect(created.payload).toMatchObject({
        id: p.id, code: 'T-1', price: 1000, description: 'Producto de prueba', iva_kind: 'gravado', iva_id: 5, active: true,
      });
      for (const k of LOCAL_ONLY.product) expect(created.payload).not.toHaveProperty(k);
      expect(await hlcOf(a, 'product', p.id)).toBe(created.hlc);

      await products.assignTile(p.id, 4);
      await products.upsert({ ...product, id: p.id });
      expect(await own(a)).toHaveLength(2);
      expect(await hlcOf(a, 'product', p.id)).toBe(created.hlc);

      // An upsert by code that lands on the existing row logs one event for that row (not the proposed new one).
      await products.upsert({ ...product, price: 120000 });
      const events = await own(a);
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({ kind: 'product', entityId: p.id, payload: { id: p.id, price: 1200 } });
      expect(events[2].hlc > created.hlc).toBe(true);
      expect(await hlcOf(a, 'product', p.id)).toBe(events[2].hlc);
    });

    it('hlcs strictly increase even within the same millisecond', async () => {
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      // A clock ahead of the wall clock keeps every write on the same millisecond: only the counter moves.
      const ahead = Date.now() + 3_600_000;
      await clockAhead(a, ahead);
      const products = new ProductRepo(a.db);
      for (const code of ['A', 'B', 'C']) await products.upsert({ ...product, code });
      const hlcs = (await own(a)).slice(1).map((e) => e.hlc);
      const ms = String(ahead).padStart(15, '0');
      expect(hlcs.map((h) => h.split('.').slice(0, 2).join('.'))).toEqual([`${ms}.000001`, `${ms}.000002`, `${ms}.000003`]);
      expectIncreasing(hlcs);
    });

    it('the default client and the invoice sale stay local', async () => {
      await seedDemo(a.db);
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const before = (await own(a)).length;
      const clients = new ClientRepo(a.db);
      const def = (await clients.defaultClient())!;
      await clients.upsert({ ...def, razonSocial: 'Consumidor final (editado)' });
      expect(await own(a)).toHaveLength(before);

      const sale = await new SaleRepo(a.db).create();
      const inv = await new InvoiceRepo(a.db).insertPending({ ...invoice, saleId: sale.id });
      const e = (await own(a)).at(-1)!;
      expect(e).toMatchObject({ kind: 'invoice', entityId: inv.id, payload: { pto_vta: 4, status: 'pending', total: 50550 } });
      expect(e.payload).not.toHaveProperty('sale_id');
    });

    it('setting cierre_id with sync on logs nothing and keeps sync_hlc', async () => {
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const inv = await authorizedInvoice(a);
      const hlc = await hlcOf(a, 'invoice', inv.id);
      const size = await logSize(a);
      expect(hlc).toMatch(HLC);

      await closeCaja(a, inv.id);
      expect(await hlcOf(a, 'invoice', inv.id)).toBe(hlc);
      expect(await logSize(a)).toBe(size);
    });

    it('setting cierre_id with sync off keeps sync_hlc', async () => {
      const sync = new SyncRepo(a.db);
      await sync.enable('Caja 1', 3, 'demo');
      const inv = await authorizedInvoice(a);
      await sync.disable();
      const hlc = await hlcOf(a, 'invoice', inv.id);
      expect(hlc).toMatch(HLC);

      await closeCaja(a, inv.id);
      expect(await hlcOf(a, 'invoice', inv.id)).toBe(hlc);
    });

    it('pending hands out the unpushed events in order; markPushed moves past them', async () => {
      const repo = new SyncRepo(a.db);
      const { registerId } = await repo.enable('Caja 1', 3, 'demo');
      const products = new ProductRepo(a.db);
      for (const code of ['A', 'B', 'C']) await products.upsert({ ...product, code });

      const first = (await repo.pending(2))!;
      expect([first.fromSeq, first.toSeq, first.events.map((e) => e.seq)]).toEqual([1, 2, [1, 2]]);
      expect(await repo.pendingCount()).toBe(4);
      expect(await repo.markPushed(registerId, 2)).toBe(true);
      const next = (await repo.pending(2))!;
      expect([next.fromSeq, next.toSeq]).toEqual([3, 4]);
      expect(next.events.map((e) => e.payload['code'])).toEqual(['B', 'C']);
      expect(await repo.pendingCount()).toBe(2);

      await repo.markPushed(registerId, 4);
      await repo.markPushed(registerId, 1); // never moves back
      expect(await repo.pending()).toBeNull();
      expect(await repo.pendingCount()).toBe(0);
      expect((await repo.state())!.lastPushedSeq).toBe(4);
    });

    it('setCursor records the pull cursor and when the sync happened', async () => {
      const repo = new SyncRepo(a.db);
      const { registerId } = await repo.enable('Caja 1', 3, 'demo');
      expect(await repo.setCursor(registerId, '1765000000.0.abc-1-2', new Date('2026-12-06T12:00:00.000Z'))).toBe(true);
      expect(await repo.state()).toMatchObject({ pullCursor: '1765000000.0.abc-1-2', lastSyncAt: '2026-12-06T12:00:00.000Z' });
      await repo.setCursor(registerId, null, new Date('2026-12-06T12:00:30.000Z'));
      expect(await repo.state()).toMatchObject({ pullCursor: null, lastSyncAt: '2026-12-06T12:00:30.000Z' });
    });

    it('setResyncNeeded marks and clears the resync, keyed by the register like setCursor', async () => {
      const repo = new SyncRepo(a.db);
      const first = (await repo.enable('Caja 1', 3, 'demo')).registerId;
      expect((await repo.state())!.resyncNeeded).toBe(false);
      expect(await repo.setResyncNeeded(first, true)).toBe(true);
      expect((await repo.state())!.resyncNeeded).toBe(true);
      expect(await repo.setResyncNeeded(first.toUpperCase(), false)).toBe(true);
      expect((await repo.state())!.resyncNeeded).toBe(false);
      await repo.setResyncNeeded(first, true);

      // Turned off, or on again as another register: an earlier register's cycle writes nothing.
      await repo.disable();
      expect(await repo.setResyncNeeded(first, true)).toBe(false);
      const second = await repo.enable('Caja 1', 3, 'demo');
      expect(second.resyncNeeded).toBe(false);
      expect(await repo.setResyncNeeded(first, true)).toBe(false);
      expect((await repo.state())!.resyncNeeded).toBe(false);
    });

    it("a cycle's reads and writes keyed by an earlier register id do nothing once sync was turned off, or on again", async () => {
      const repo = new SyncRepo(a.db);
      const first = (await repo.enable('Caja 1', 3, 'demo')).registerId;
      await repo.disable();
      expect(await repo.markPushed(first, 1)).toBe(false);
      expect(await repo.setCursor(first, '7', new Date('2026-12-06T12:00:00.000Z'))).toBe(false);

      const second = await repo.enable('Caja 1', 3, 'demo');
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      expect(await repo.markPushed(first, 2)).toBe(false);
      expect(await repo.setCursor(first, '7', new Date('2026-12-06T12:00:00.000Z'))).toBe(false);
      expect(await repo.pending(500, first)).toBeNull();
      expect(await repo.announce('Caja vieja', 9, first)).toBe(false);
      const { there, thereId } = await (async () => {
        const r = new SyncRepo(b.db);
        return { there: r, thereId: (await r.enable('Caja 2', 4, 'demo')).registerId };
      })();
      const theirs = (await there.pending())!.events;
      expect(await repo.applyRemote(thereId, theirs, 3, first)).toEqual({ applied: 0, skipped: theirs.length, conflicts: [], quarantined: 0 });

      expect(await repo.state()).toMatchObject({ registerId: second.registerId, registerName: 'Caja 1', lastPushedSeq: 0, pullCursor: null, lastSyncAt: null });
      expect((await repo.registers()).map((r) => [r.name, r.puntoVenta])).toEqual([['Caja 1', 3]]);
      expect((await repo.pending(500, second.registerId))?.events.map((e) => e.seq)).toEqual([1, 2]);
      expect(await repo.markPushed(second.registerId, 2)).toBe(true);
      expect(await repo.setCursor(second.registerId, '7', new Date('2026-12-06T12:00:00.000Z'))).toBe(true);
    });

    it('announce appends a register event only when the name or punto de venta changed', async () => {
      const repo = new SyncRepo(a.db);
      const { registerId } = await repo.enable('Caja 1', 3, 'demo');
      expect(await repo.announce('Caja 1', 3)).toBe(false);
      expect(await repo.announce('Caja central', 3)).toBe(true);
      expect(await repo.announce('Caja central', 5)).toBe(true);
      expect(await repo.announce('Caja central', 5)).toBe(false);

      const registerEvents = (await own(a)).filter((e) => e.kind === 'register');
      expect(registerEvents.map((e) => e.payload)).toEqual([
        { name: 'Caja 1', puntoVenta: 3 },
        { name: 'Caja central', puntoVenta: 3 },
        { name: 'Caja central', puntoVenta: 5 },
      ]);
      expect((await repo.state())!.registerName).toBe('Caja central');
      expect(await repo.registers()).toEqual([
        { registerId, name: 'Caja central', puntoVenta: 5, updatedAt: expect.any(String), lastSeenAt: null, self: true },
      ]);
    });

    it('enable and announce accept a null punto de venta; another register lists it with puntoVenta null', async () => {
      // A register that joined by pairing has no punto de venta until the cashier chooses one.
      const joined = new SyncRepo(b.db);
      const { registerId: joinedId } = await joined.enable('Caja 3', null, 'homo');
      expect(await joined.announce('Caja 3', null)).toBe(false);
      expect((await joined.registers()).map((r) => [r.name, r.puntoVenta, r.self])).toEqual([['Caja 3', null, true]]);
      expect((await own(b)).filter((e) => e.kind === 'register').map((e) => e.payload)).toEqual([{ name: 'Caja 3', puntoVenta: null }]);

      const here = new SyncRepo(a.db);
      const { registerId: hereId } = await here.enable('Caja 1', 3, 'homo');
      expect((await here.applyRemote(joinedId, (await joined.pending())!.events, 3)).conflicts).toEqual([]);
      expect(await here.registers()).toEqual([
        { registerId: hereId, name: 'Caja 1', puntoVenta: 3, updatedAt: expect.any(String), lastSeenAt: null, self: true },
        { registerId: joinedId, name: 'Caja 3', puntoVenta: null, updatedAt: expect.any(String), lastSeenAt: null, self: false },
      ]);

      // Choosing the punto de venta later announces it, as any change does; the other register follows.
      await joined.markPushed(joinedId, 1);
      expect(await joined.announce('Caja 3', 5)).toBe(true);
      await here.applyRemote(joinedId, (await joined.pending())!.events, 3);
      expect((await here.registers()).find((r) => r.registerId === joinedId)?.puntoVenta).toBe(5);
    });
  });

  describe('turning sync off', () => {
    it("empties the log, the group's registers and the state; rows keep their clock and copies their mark", async () => {
      const { here, there, thereId } = await pair();
      const p = await new ProductRepo(b.db).upsert({ ...product, code: 'R-1' });
      const theirs = await new InvoiceRepo(b.db).insertPending(invoice);
      await here.applyRemote(thereId, (await there.pending())!.events, 3);
      const mine = await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      const clocks = { remote: await hlcOf(a, 'product', p.id), mine: await hlcOf(a, 'product', mine.id) };

      expect(await here.disable()).toBe(true);
      expect(await here.state()).toBeNull();
      expect(await logSize(a)).toBe(0);
      expect(await a.db.query('select * from sync_register')).toEqual([]);
      expect(await here.registers()).toEqual([]);
      expect(await here.pendingCount()).toBe(0);
      expect(await hlcOf(a, 'product', p.id)).toBe(clocks.remote);
      expect(await hlcOf(a, 'product', mine.id)).toBe(clocks.mine);
      expect((await new InvoiceRepo(a.db).get(theirs.id))?.syncedFrom).toBe(thereId);

      // Off: writes log nothing; already off: nothing to do.
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-2' });
      expect(await logSize(a)).toBe(0);
      expect(await here.disable()).toBe(false);
    });

    it('can be turned on again as a new register, capturing each row with the clock it kept', async () => {
      const here = new SyncRepo(a.db);
      const first = await here.enable('Caja 1', 3, 'demo');
      const p = await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      const stamp = await hlcOf(a, 'product', p.id);
      await here.disable();

      const again = await here.enable('Caja 1', 3, 'demo');
      expect(again.registerId).not.toBe(first.registerId);
      const events = await own(a);
      expect(events.map((e) => [e.seq, e.kind])).toEqual([
        [1, 'register'],
        [2, 'product'],
      ]);
      expect(events[1]).toMatchObject({ entityId: p.id, hlc: stamp });
    });
  });

  describe('turning sync on again: this device remembers the register ids it used', () => {
    const former = (m: MemoryDb) => new SettingsRepo(m.db).get<unknown>(FORMER_REGISTERS_SETTING);
    const registerPayloads = async (m: MemoryDb) => (await own(m)).filter((e) => e.kind === 'register').map((e) => e.payload);

    /** What a register that replaces `ids` announces; the proofs are checked where events arrive (verifyEvents). */
    const replacing = (...ids: string[]): Handover[] => ids.map((id) => ({ id, proof: `proof of ${id}` }));

    it('turning off remembers the register id; the next register announces the handovers it is given, every time', async () => {
      const here = new SyncRepo(a.db);
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      expect(await registerPayloads(a)).toEqual([{ name: 'Caja 1', puntoVenta: 3 }]);
      expect(await here.formerRegisterIds()).toEqual([]);

      await here.disable();
      expect(await former(a)).toEqual([first]);
      const second = (await here.enable('Caja 1', 3, 'demo', { replaces: replacing(first) })).registerId;
      expect(await here.formerRegisterIds()).toEqual([first]);
      expect(await registerPayloads(a)).toEqual([{ name: 'Caja 1', puntoVenta: 3, replaces: replacing(first) }]);
      await here.announce('Caja central', 5);
      expect((await registerPayloads(a)).at(-1)).toEqual({ name: 'Caja central', puntoVenta: 5, replaces: replacing(first) });

      await here.disable();
      expect(await here.disable()).toBe(false);
      expect(await former(a)).toEqual([first, second]);
      // Without a handover (the former id had no key) there is nothing to announce.
      await here.enable('Caja 1', 3, 'demo');
      expect(await registerPayloads(a)).toEqual([{ name: 'Caja 1', puntoVenta: 3 }]);
    });

    it('the register id is remembered in the same transaction that turns sync off', async () => {
      const here = new SyncRepo(a.db);
      await here.enable('Caja 1', 3, 'demo');
      await expect(
        a.db.save(async (tx) => {
          await new SyncRepo(inTransaction(tx)).disable();
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await here.state()).not.toBeNull();
      expect(await former(a)).toBeNull();
    });

    it("never applies a former register's events of this device, nor the current one's", async () => {
      const here = new SyncRepo(a.db);
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      const old = await own(a);
      await here.disable();
      await here.enable('Caja 1', 3, 'demo');
      const size = await logSize(a);

      expect(await here.applyRemote(first, old, 3)).toEqual({ applied: 0, skipped: old.length, conflicts: [], quarantined: 0 });
      expect(await logSize(a)).toBe(size);
      expect((await here.registers()).map((r) => [r.name, r.self])).toEqual([['Caja 1', true]]);
    });

    it("a restore never replays a former register's events: an own invoice of an earlier punto de venta stays own", async () => {
      const here = new SyncRepo(a.db);
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      const invoices = new InvoiceRepo(a.db);
      const early = await invoices.insertPending({ ...invoice, ptoVta: 2 });
      await invoices.setNumber(early.id, 1);
      await invoices.markAuthorized(early.id, AUTHORIZED);
      const old = await own(a);
      await here.disable();
      await here.enable('Caja 1', 3, 'demo');
      // As if those events had been recorded here, and a backup brought the invoice back with an older clock.
      await a.db.save(async (tx) => {
        for (const e of old) {
          await tx.query(
            `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
             values ($1, $2, $3, $4, $5, $6::text::jsonb)`,
            [first, e.seq, e.hlc, e.kind, e.entityId, JSON.stringify(e.payload)],
          );
        }
        await tx.query('update invoice set sync_hlc = null where id = $1', [early.id]);
      });

      expect(await here.reapplyAfterRestore()).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await invoices.get(early.id)).toMatchObject({ ptoVta: 2, status: 'authorized', syncedFrom: null });
    });

    describe('another register', () => {
      /** This database's register "Caja 1" (punto de venta 3) turned off and on again: its old and its new log. */
      async function rejoined() {
        const here = new SyncRepo(a.db);
        const oldId = (await here.enable('Caja 1', 3, 'demo')).registerId;
        const oldEvents = await own(a);
        await here.disable();
        const newId = (await here.enable('Caja 1', 3, 'demo', { replaces: replacing(oldId) })).registerId;
        const there = new SyncRepo(b.db);
        const thereId = (await there.enable('Caja 2', 4, 'demo')).registerId;
        return { oldId, oldEvents, newId, newEvents: await own(a), there, thereId };
      }
      const listed = async (repo: SyncRepo) => (await repo.registers()).map((r) => [r.registerId, r.name, r.puntoVenta, r.self]);

      it('drops a register replaced by a later announcement', async () => {
        const { oldId, oldEvents, newId, newEvents, there, thereId } = await rejoined();
        await there.applyRemote(oldId, oldEvents, 4);
        expect((await listed(there)).map(([id]) => id)).toEqual([thereId, oldId]);

        expect((await there.applyRemote(newId, newEvents, 4)).conflicts).toEqual([]);
        expect(await listed(there)).toEqual([
          [thereId, 'Caja 2', 4, true],
          [newId, 'Caja 1', 3, false],
        ]);
      });

      it('never lets a replaced register come back: not when its older event arrives later, not after a restore', async () => {
        const { oldId, oldEvents, newId, newEvents, there, thereId } = await rejoined();
        await there.applyRemote(newId, newEvents, 4);
        const late = await there.applyRemote(oldId, oldEvents, 4);
        expect(late).toMatchObject({ applied: oldEvents.length, conflicts: [] });
        const expected = [
          [thereId, 'Caja 2', 4, true],
          [newId, 'Caja 1', 3, false],
        ];
        expect(await listed(there)).toEqual(expected);

        await there.reapplyAfterRestore();
        expect(await listed(there)).toEqual(expected);
        // A rename of the replacing register changes nothing about it either.
        await new SyncRepo(a.db).announce('Caja 1 (frente)', 3);
        await there.applyRemote(newId, (await own(a)).filter((e) => e.seq > newEvents.at(-1)!.seq), 4);
        expect((await listed(there)).map(([id, name]) => [id, name])).toEqual([
          [thereId, 'Caja 2'],
          [newId, 'Caja 1 (frente)'],
        ]);
      });

      it('replacedRegisters: the register ids a recorded announcement replaced, on the device that rejoined and on the others', async () => {
        const { oldId, oldEvents, newId, newEvents, there } = await rejoined();
        expect(await new SyncRepo(a.db).replacedRegisters()).toEqual([oldId]);
        expect(await there.replacedRegisters()).toEqual([]);
        await there.applyRemote(oldId, oldEvents, 4);
        expect(await there.replacedRegisters()).toEqual([]);
        await there.applyRemote(newId, newEvents, 4);
        expect(await there.replacedRegisters()).toEqual([oldId]);
      });

      it('never drops itself, nor the announcing register; a malformed replaces is ignored and the rest applies', async () => {
        const { there, hereId, thereId } = await pair();
        const third = '6f1c1b8e-0000-4000-8000-000000000003';
        const at = (n: number) => `${String(Date.now() + 60_000 + n).padStart(15, '0')}.000000.${hereId}`;
        await there.applyRemote(
          third,
          [{ seq: 1, hlc: `${String(Date.now()).padStart(15, '0')}.000000.${third}`, kind: 'register', entityId: third, payload: { name: 'Caja 3', puntoVenta: 6 } }],
          4,
        );
        const announce = (seq: number, payload: Record<string, unknown>): SyncEvent => ({
          seq, hlc: at(seq), kind: 'register', entityId: hereId, payload: { name: 'Caja 1', puntoVenta: 3, ...payload },
        });

        const malformed = await there.applyRemote(
          hereId,
          [
            announce(1, { replaces: replacing(third)[0] }),
            announce(2, { replaces: [...replacing(third), 7] }),
            announce(3, { replaces: [third] }),
            announce(4, { replaces: null, name: 'Caja 1 (frente)' }),
          ],
          4,
        );
        expect(malformed).toEqual({ applied: 4, skipped: 0, conflicts: [], quarantined: 0 });
        expect((await listed(there)).map(([, name]) => name)).toEqual(['Caja 2', 'Caja 1 (frente)', 'Caja 3']);

        await there.applyRemote(hereId, [announce(5, { replaces: replacing(thereId, hereId) })], 4);
        expect((await listed(there)).map(([id]) => id)).toEqual([thereId, hereId, third]);
        await there.applyRemote(hereId, [announce(6, { replaces: replacing(third.toUpperCase()) })], 4);
        expect((await listed(there)).map(([id]) => id)).toEqual([thereId, hereId]);
      });
    });
  });

  describe("applying another register's events", () => {
    it('inserts a remote product without a tile, with its search text, and logs nothing of its own', async () => {
      const { here, there, thereId } = await pair();
      const p = await new ProductRepo(b.db).upsert({
        ...product, code: 'R-1', barcode: '7791234567890', description: 'Té verde en hebras', tileSlot: 2,
      });
      const events = (await there.pending())!.events;
      const ownBefore = await here.pendingCount();

      expect(await here.applyRemote(thereId, events, 3)).toEqual({ applied: events.length, skipped: 0, conflicts: [], quarantined: 0 });

      const [row] = await a.db.query<{ tile_slot: number | null; search: string; sync_hlc: string }>(
        'select tile_slot, search, sync_hlc from product where id = $1',
        [p.id],
      );
      expect(row).toEqual({
        tile_slot: null,
        search: productSearchText({ code: 'R-1', barcode: '7791234567890', description: 'Té verde en hebras' }),
        sync_hlc: events.at(-1)!.hlc,
      });
      expect(await syncedRow(a, 'product', p.id)).toEqual(await syncedRow(b, 'product', p.id));
      expect((await new ProductRepo(a.db).search('te verde')).map((x) => x.id)).toEqual([p.id]);
      expect(await here.pendingCount()).toBe(ownBefore);
      expect(await logSize(a)).toBe(ownBefore + events.length);
    });

    it('last writer wins: a newer hlc updates the row, an older one does not', async () => {
      const { here, there, thereId } = await pair();
      const products = new ProductRepo(b.db);
      const p = await products.upsert({ ...product, code: 'R-1' });
      await products.upsert({ ...product, id: p.id, code: 'R-1', price: 200000 });
      const [register, created, edited] = (await there.pending())!.events;
      const price = async () => (await new ProductRepo(a.db).get(p.id))?.price;

      await here.applyRemote(thereId, [register, created], 3);
      expect(await price()).toBe(100000);
      await here.applyRemote(thereId, [edited], 3);
      expect(await price()).toBe(200000);
      expect(await hlcOf(a, 'product', p.id)).toBe(edited.hlc);

      // A write stamped before the current one arrives late: it is recorded but changes nothing.
      const late: SyncEvent = { ...created, seq: 99, payload: { ...created.payload, price: 50 } };
      expect(await here.applyRemote(thereId, [late], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await price()).toBe(200000);
      expect(await hlcOf(a, 'product', p.id)).toBe(edited.hlc);
    });

    it('the same events again change nothing', async () => {
      const { here, there, thereId } = await pair();
      await seedDemo(b.db);
      await new ProductRepo(b.db).upsert({ ...product, code: 'R-1' });
      // seedDemo ran after enable, so its rows are in the log as ordinary writes.
      const events = (await there.pending(10_000))!.events;
      await here.applyRemote(thereId, events, 3);
      const snapshot = () => a.db.query('select * from product order by id');
      const before = await snapshot();
      const size = await logSize(a);

      expect(await here.applyRemote(thereId, events, 3)).toEqual({ applied: 0, skipped: events.length, conflicts: [], quarantined: 0 });
      expect(await snapshot()).toEqual(before);
      expect(await logSize(a)).toBe(size);
    });

    it('the local clock moves past a remote hlc from the future, up to the 10 minutes a clock may run ahead', async () => {
      const { here, there, thereId } = await pair();
      const ahead = Date.now() + 9 * 60_000;
      await clockAhead(b, ahead);
      await new ProductRepo(b.db).upsert({ ...product, code: 'R-1' });
      const events = (await there.pending())!.events;
      const remote = events.at(-1)!.hlc;
      expect(remote.startsWith(String(ahead).padStart(15, '0'))).toBe(true);

      await here.applyRemote(thereId, events, 3);
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      const local = (await here.pending())!.events.at(-1)!.hlc;
      expect(local > remote).toBe(true);
    });

    it('a remote product with a known code merges into the local one, which keeps its id and its sales', async () => {
      const local = await new ProductRepo(a.db).upsert({ ...product, code: 'M-1', description: 'Local' });
      const sale = await new SaleRepo(a.db).create();
      await a.db.save((tx) =>
        tx.query(
          `insert into sale_line (sale_id, position, product_id, code, description, qty, unit_price, iva_kind, iva_id)
           values ($1, 1, $2, 'M-1', 'Local', 1, 1000, 'gravado', 5)`,
          [sale.id, local.id],
        ),
      );
      const { here, there, hereId, thereId } = await pair();
      await clockAhead(b, Date.now() + 60_000);
      const remote = await new ProductRepo(b.db).upsert({ ...product, code: 'M-1', description: 'Remoto' });

      const first = (await there.pending())!;
      expect((await here.applyRemote(thereId, first.events, 3)).conflicts).toEqual([]);
      expect(await a.db.query(`select id, description from product where code = 'M-1'`)).toEqual([
        { id: local.id, description: 'Remoto' },
      ]);
      expect(await a.db.query('select product_id from sale_line where sale_id = $1', [sale.id])).toEqual([
        { product_id: local.id },
      ]);

      // The next edit of the remote product finds the local one by code again.
      await there.markPushed(thereId, first.toSeq);
      await new ProductRepo(b.db).upsert({ ...product, id: remote.id, code: 'M-1', description: 'Remoto 2' });
      expect(await here.applyRemote(thereId, (await there.pending())!.events, 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await a.db.query(`select id, description from product where code = 'M-1'`)).toEqual([
        { id: local.id, description: 'Remoto 2' },
      ]);

      // The other way round, this register's older write loses: the other register's row is untouched.
      expect((await there.applyRemote(hereId, await own(a), 4)).conflicts).toEqual([]);
      expect(await b.db.query(`select id, description from product where code = 'M-1'`)).toEqual([
        { id: remote.id, description: 'Remoto 2' },
      ]);
    });

    it('a remote rename onto a code another local product holds is a conflict; the rest of the page applies', async () => {
      const { here, there, thereId } = await pair();
      const products = new ProductRepo(b.db);
      const x = await products.upsert({ ...product, code: 'X-1' });
      const first = (await there.pending())!;
      await here.applyRemote(thereId, first.events, 3);
      await there.markPushed(thereId, first.toSeq);

      await new ProductRepo(a.db).upsert({ ...product, code: 'Z-1', description: 'Solo en esta caja' });
      await products.upsert({ ...product, id: x.id, code: 'Z-1' });
      const w = await products.upsert({ ...product, code: 'W-1' });
      const page = (await there.pending())!.events;
      const rename = page[0];

      expect(await here.applyRemote(thereId, page, 3)).toEqual({
        applied: 1,
        skipped: 0,
        conflicts: [{ registerId: thereId, seq: rename.seq, kind: 'product', entityId: x.id, reason: 'duplicate_key' }],
        quarantined: 0,
      });
      const codeOf = async (id: string) => (await new ProductRepo(a.db).get(id))?.code;
      expect(await codeOf(x.id)).toBe('X-1');
      expect(await codeOf(w.id)).toBe('W-1');
      // Recorded as seen: the conflict is reported once.
      expect(await here.applyRemote(thereId, page, 3)).toEqual({ applied: 0, skipped: 2, conflicts: [], quarantined: 0 });
    });

    it('clients match by document, except unidentified ones (doc_tipo 99)', async () => {
      const clientsHere = new ClientRepo(a.db);
      const local = await clientsHere.upsert({
        docTipo: 80, docNro: '30700000016', razonSocial: 'Ferretería vieja', condicionIvaReceptorId: 1, domicilio: null, email: null,
      });
      await clientsHere.upsert({
        docTipo: 99, docNro: '0', razonSocial: 'Consumidor final', condicionIvaReceptorId: 5, domicilio: null, email: null, isDefault: true,
      });
      const sale = await new SaleRepo(a.db).create();
      await a.db.save((tx) => tx.query('update sale set client_id = $1 where id = $2', [local.id, sale.id]));
      const { here, there, thereId } = await pair();
      await clockAhead(b, Date.now() + 60_000);
      const clientsThere = new ClientRepo(b.db);
      await clientsThere.upsert({
        docTipo: 80, docNro: '30700000016', razonSocial: 'Ferretería Los Andes S.A.', condicionIvaReceptorId: 1, domicilio: 'Calle 1', email: null,
      });
      await clientsThere.upsert({
        docTipo: 99, docNro: '0', razonSocial: 'Juan sin documento', condicionIvaReceptorId: 5, domicilio: null, email: null,
      });

      expect((await here.applyRemote(thereId, (await there.pending())!.events, 3)).conflicts).toEqual([]);
      expect(await a.db.query('select id, razon_social, domicilio from client where doc_tipo = 80')).toEqual([
        { id: local.id, razon_social: 'Ferretería Los Andes S.A.', domicilio: 'Calle 1' },
      ]);
      expect(await a.db.query('select client_id from sale where id = $1', [sale.id])).toEqual([{ client_id: local.id }]);
      expect((await clientsHere.search('los andes')).map((c) => c.id)).toEqual([local.id]);
      expect(await a.db.query('select razon_social, is_default from client where doc_tipo = 99 order by razon_social')).toEqual([
        { razon_social: 'Consumidor final', is_default: true },
        { razon_social: 'Juan sin documento', is_default: false },
      ]);
    });

    it("remote invoices arrive without their sale; one from this register's punto de venta is refused", async () => {
      const { here, there, thereId } = await pair();
      const sale = await new SaleRepo(b.db).create();
      const invoices = new InvoiceRepo(b.db);
      const theirs = await invoices.insertPending({ ...invoice, saleId: sale.id });
      await invoices.setNumber(theirs.id, 7);
      await invoices.markAuthorized(theirs.id, AUTHORIZED);
      const clash = await invoices.insertPending({ ...invoice, ptoVta: 3 });
      const events = (await there.pending())!.events;

      const result = await here.applyRemote(thereId, events, 3);
      expect(result.conflicts).toEqual([
        { registerId: thereId, seq: events.at(-1)!.seq, kind: 'invoice', entityId: clash.id, reason: 'same_punto_venta' },
      ]);
      expect(result.applied).toBe(events.length - 1);
      expect(await new InvoiceRepo(a.db).get(theirs.id)).toMatchObject({
        saleId: null, ptoVta: 4, nro: 7, status: 'authorized', cae: AUTHORIZED.cae, syncedFrom: thereId,
      });
      expect(await syncedRow(a, 'invoice', theirs.id)).toEqual(await syncedRow(b, 'invoice', theirs.id));
      expect(await new InvoiceRepo(a.db).get(clash.id)).toBeNull();
      // The writing register's own copy is not marked: only copies are.
      expect((await new InvoiceRepo(b.db).get(theirs.id))?.syncedFrom).toBeNull();
    });

    it("marks every applied invoice with the writing register, and never logs a copy as this register's own", async () => {
      const { here, there, thereId } = await pair();
      const invoices = new InvoiceRepo(b.db);
      const theirs = await invoices.insertPending(invoice);
      const first = (await there.pending())!;
      await here.applyRemote(thereId, first.events, 3);
      await there.markPushed(thereId, first.toSeq);
      expect((await new InvoiceRepo(a.db).get(theirs.id))?.syncedFrom).toBe(thereId);

      // Their later write updates the copy and keeps the mark.
      await invoices.setNumber(theirs.id, 9);
      await here.applyRemote(thereId, (await there.pending())!.events, 3);
      expect(await new InvoiceRepo(a.db).get(theirs.id)).toMatchObject({ nro: 9, syncedFrom: thereId });

      // A local write on the copy (none of the app's paths does one) still never enters this register's log.
      const before = await here.pendingCount();
      await a.db.save((tx) => tx.query(`update invoice set review_note = 'local', updated_at = now() where id = $1`, [theirs.id]));
      expect(await here.pendingCount()).toBe(before);
    });

    it('never writes cierre_id from a remote invoice, not on insert nor on update, even when its payload carries one', async () => {
      const { here, there, thereId } = await pair();
      // A cierre of this register: a payload's cierre_id pointing at it would put the copy in this caja's cierre.
      const CIERRE = '6f1c1b8e-0000-4000-8000-0000000000c1';
      await a.db.save((tx) =>
        tx.query(
          `insert into caja_cierre (id, environment, numero, count, total, credit_notes, by_letter, by_payment,
             efectivo_inicial, efectivo_caja, efectivo_retirado, efectivo_final)
           values ($1, 'demo', 1, 0, 0, 0, '{}', '{}', 0, 0, 0, 0)`,
          [CIERRE],
        ),
      );
      const withCierre = (events: SyncEvent[]) =>
        events.map((e) => (e.kind === 'invoice' ? { ...e, payload: { ...e.payload, cierre_id: CIERRE } } : e));
      const invoices = new InvoiceRepo(b.db);
      const theirs = await invoices.insertPending(invoice);
      const copy = () => a.db.query('select cierre_id, synced_from from invoice where id = $1', [theirs.id]);

      const inserted = await there.pending();
      expect((await here.applyRemote(thereId, withCierre(inserted!.events), 3)).conflicts).toEqual([]);
      expect(await copy()).toEqual([{ cierre_id: null, synced_from: thereId }]);
      await there.markPushed(thereId, inserted!.toSeq);

      await invoices.setNumber(theirs.id, 7);
      await invoices.markAuthorized(theirs.id, AUTHORIZED);
      const updated = (await there.pending())!.events;
      expect(await here.applyRemote(thereId, withCierre(updated), 3)).toMatchObject({ applied: updated.length, conflicts: [] });
      expect(await new InvoiceRepo(a.db).get(theirs.id)).toMatchObject({ status: 'authorized', nro: 7 });
      expect(await copy()).toEqual([{ cierre_id: null, synced_from: thereId }]);
    });

    it('a credit note for an invoice this register has not seen is a conflict, not a failed page', async () => {
      const { here, there, thereId } = await pair();
      const invoices = new InvoiceRepo(b.db);
      const f = await invoices.insertPending(invoice);
      const nc = await invoices.insertPending({ ...invoice, kind: 'nc', cbteTipo: 8, associatedInvoiceId: f.id });
      const p = await new ProductRepo(b.db).upsert({ ...product, code: 'R-1' });
      const [register, factura, credit, prod] = (await there.pending())!.events;

      expect(await here.applyRemote(thereId, [register, credit, prod], 3)).toEqual({
        applied: 2,
        skipped: 0,
        conflicts: [{ registerId: thereId, seq: credit.seq, kind: 'invoice', entityId: nc.id, reason: 'missing_reference' }],
        quarantined: 0,
      });
      expect(await new ProductRepo(a.db).get(p.id)).not.toBeNull();
      expect(await new InvoiceRepo(a.db).get(nc.id)).toBeNull();
      expect(await here.applyRemote(thereId, [factura], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await new InvoiceRepo(a.db).get(f.id)).not.toBeNull();
    });

    it('register events fill registers(), this register flagged', async () => {
      const { here, there, hereId, thereId } = await pair();
      const first = (await there.pending())!;
      await here.applyRemote(thereId, first.events, 3);
      expect(await here.registers()).toEqual([
        { registerId: hereId, name: 'Caja 1', puntoVenta: 3, updatedAt: expect.any(String), lastSeenAt: null, self: true },
        { registerId: thereId, name: 'Caja 2', puntoVenta: 4, updatedAt: expect.any(String), lastSeenAt: null, self: false },
      ]);

      await there.markPushed(thereId, first.toSeq);
      await there.announce('Caja 2 (depósito)', 4);
      await here.applyRemote(thereId, (await there.pending())!.events, 3);
      expect((await here.registers()).map((r) => [r.name, r.self])).toEqual([
        ['Caja 1', true],
        ['Caja 2 (depósito)', false],
      ]);
    });

    it('a malformed event is refused as invalid_event and moves neither the clock nor the log', async () => {
      const { here, thereId } = await pair();
      const clock = () =>
        a.db.query<{ ms: string; counter: number }>('select hlc_ms::text as ms, hlc_counter as counter from sync_state');
      const before = await clock();
      const size = await logSize(a);
      // 18 digits of milliseconds: not an HLC, but it would parse as a bigint far in the future.
      const bad: SyncEvent = {
        seq: 2, hlc: `${'9'.repeat(18)}.000000.${thereId}`, kind: 'product', entityId: crypto.randomUUID(), payload: { code: 'X' },
      };

      const result = await here.applyRemote(thereId, [bad], 3);
      expect(result).toEqual({
        applied: 0,
        skipped: 0,
        conflicts: [{ registerId: thereId, seq: 2, kind: 'product', entityId: bad.entityId, reason: 'invalid_event' }],
        quarantined: 0,
      });
      const reason: SyncConflictReason = result.conflicts[0].reason;
      expect(reason).toBe('invalid_event');
      expect(await clock()).toEqual(before);
      expect(await logSize(a)).toBe(size);
    });

    it('a decrypted element that is not an event (null, a number, a string) is an invalid_event; the page goes on', async () => {
      const { here, there, thereId } = await pair();
      const p = await new ProductRepo(b.db).upsert({ ...product, code: 'R-1' });
      const events = (await there.pending())!.events;
      const page = [null, 7, 'x', ...events] as unknown as SyncEvent[];

      const result = await here.applyRemote(thereId, page, 3);
      expect(result.applied).toBe(events.length);
      // What the element did not say is null, never undefined or a value of the wrong type.
      const unknown = { registerId: thereId, seq: null, kind: null, entityId: null, reason: 'invalid_event' };
      expect(result.conflicts).toStrictEqual([unknown, unknown, unknown]);
      expect(await new ProductRepo(a.db).get(p.id)).not.toBeNull();

      const odd = { seq: 'x', hlc: 'nope', kind: 'nope', entityId: 42, payload: {} } as unknown as SyncEvent;
      expect((await here.applyRemote(thereId, [odd], 3)).conflicts).toStrictEqual([unknown]);
    });

    it('a refused event still raises the clock', async () => {
      const { here, there, thereId } = await pair();
      await clockAhead(b, Date.now() + 9 * 60_000); // ahead, but not so far that it waits in quarantine
      const clash = await new InvoiceRepo(b.db).insertPending({ ...invoice, ptoVta: 3 });
      const events = (await there.pending())!.events;

      const result = await here.applyRemote(thereId, events, 3);
      expect(result.conflicts.map((c) => [c.entityId, c.reason])).toEqual([[clash.id, 'same_punto_venta']]);
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      expect((await here.pending())!.events.at(-1)!.hlc > events.at(-1)!.hlc).toBe(true);
    });

    it('a remote update keeps the tile this register gave the product', async () => {
      const { here, there, thereId } = await pair();
      const theirs = new ProductRepo(b.db);
      const p = await theirs.upsert({ ...product, code: 'R-1' });
      const first = (await there.pending())!;
      await here.applyRemote(thereId, first.events, 3);
      await there.markPushed(thereId, first.toSeq);
      await new ProductRepo(a.db).assignTile(p.id, 3);

      await theirs.upsert({ ...product, id: p.id, code: 'R-1', price: 150000 });
      expect((await here.applyRemote(thereId, (await there.pending())!.events, 3)).conflicts).toEqual([]);
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ price: 150000, tileSlot: 3 });
    });

    it('a new remote client gets the search text ClientRepo would write', async () => {
      const { here, there, thereId } = await pair();
      const c = await new ClientRepo(b.db).upsert({
        docTipo: 80, docNro: '30712345678', razonSocial: 'Ñandú Pérez S.R.L.', condicionIvaReceptorId: 1, domicilio: null, email: null,
      });
      await here.applyRemote(thereId, (await there.pending())!.events, 3);
      const [row] = await a.db.query<{ search: string }>('select search from client where id = $1', [c.id]);
      expect(row.search).toBe(clientSearchText({ razonSocial: 'Ñandú Pérez S.R.L.', docNro: '30712345678' }));
      expect(row.search).toBe('nandu perez s.r.l. 30712345678');
      expect((await new ClientRepo(a.db).search('ñandú')).map((x) => x.id)).toEqual([c.id]);
    });

    it('a transaction that goes on after applyRemote still defers its foreign keys', async () => {
      const { there, thereId } = await pair();
      await new ProductRepo(b.db).upsert({ ...product, code: 'R-1' });
      const events = (await there.pending())!.events;
      const saleId = crypto.randomUUID();
      await a.db.save(async (tx) => {
        expect((await new SyncRepo(inTransaction(tx)).applyRemote(thereId, events, 3)).conflicts).toEqual([]);
        // A line written before its sale is fine while foreign keys are deferred to the commit.
        await tx.query(
          `insert into sale_line (sale_id, position, code, description, qty, unit_price, iva_kind)
           values ($1, 1, 'R-1', 'Línea', 1, 1, 'exento')`,
          [saleId],
        );
        await tx.query('insert into sale (id) values ($1)', [saleId]);
      });
      expect(await a.db.query('select 1 from sale_line where sale_id = $1', [saleId])).toHaveLength(1);
    });

    it("never applies this register's own events", async () => {
      const { here, hereId } = await pair();
      const mine = await own(a);
      expect(await here.applyRemote(hereId, mine, 3)).toEqual({ applied: 0, skipped: mine.length, conflicts: [], quarantined: 0 });
    });
  });

  describe('column clocks (migration 4)', () => {
    type Clocks = Record<string, string>;
    const clocksOf = async (m: MemoryDb, table: 'product' | 'client', id: string) =>
      (await m.db.query<{ sync_clocks: Clocks | null }>(`select sync_clocks from ${table} where id = $1`, [id]))[0]
        ?.sync_clocks;
    /** Every column an event carries: all but `id` and the local-only ones. */
    const syncedColumns = async (m: MemoryDb, table: 'product' | 'client') =>
      (
        await m.db.query<{ c: string }>(
          `select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1`,
          [table],
        )
      )
        .map((r) => r.c)
        .filter((c) => c !== 'id' && !(LOCAL_ONLY[table] as readonly string[]).includes(c));
    const allAt = async (m: MemoryDb, table: 'product' | 'client', hlc: string) =>
      Object.fromEntries((await syncedColumns(m, table)).map((c) => [c, hlc]));
    /** The register's own events not handed out yet, then marked as pushed. */
    const fresh = async (repo: SyncRepo): Promise<SyncEvent[]> => {
      const page = await repo.pending(10_000);
      if (!page) return [];
      await repo.markPushed((await repo.state())!.registerId, page.toSeq);
      return page.events;
    };
    const hlcAt = (ms: number, register: string, counter = 0) =>
      `${String(ms).padStart(15, '0')}.${String(counter).padStart(6, '0')}.${register}`;
    const THIRD = '6f1c1b8e-0000-4000-8000-000000000003';
    /**
     * What makes a product event malformed, given its hlc and a later one: `clocks` that is not an object, a clock that
     * is not an HLC (not a string, or a string of another shape) or is later than the event, a `price_base` that is
     * neither an HLC nor null. Each case is the only one that one check of the restore's SQL filter catches.
     */
    const malformedExtras = (hlc: string, later: string): Record<string, unknown>[] => [
      { clocks: 'nope' },
      { clocks: null },
      { clocks: [hlc] },
      { clocks: { description: 'not-an-hlc' } },
      // An HLC without its register: not an HLC, and earlier than the event.
      { clocks: { description: hlc.slice(0, 22) } },
      { clocks: { description: 7 } },
      { clocks: { description: null } },
      { clocks: { description: later } },
      { clocks: { description: hlc }, price_base: 'not-an-hlc' },
      { clocks: { description: hlc }, price_base: 5 },
    ];
    /** The whole product row, as a backup keeps it (local-only columns and clocks included). */
    const backupOf = async (m: MemoryDb, id: string) =>
      (await m.db.query<{ j: Record<string, unknown> }>('select to_jsonb(t) as j from product t where id = $1', [id]))[0].j;
    /** A backup restore brings the row back as it was (the restore writes with facturador.applying on). */
    const restoreRow = (m: MemoryDb, backup: Record<string, unknown>, id: string) =>
      m.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        await tx.query(
          `update product t set description = r.description, price = r.price, iva_kind = r.iva_kind, iva_id = r.iva_id,
             sync_clocks = r.sync_clocks, sync_hlc = r.sync_hlc
             from jsonb_populate_record(null::product, $1::text::jsonb) r where t.id = $2`,
          [JSON.stringify(backup), id],
        );
      });

    /** Both registers paired and holding product T-1 (created here), every event so far applied. */
    async function shared() {
      const { here, there, hereId, thereId } = await pair();
      await fresh(there);
      const p = await new ProductRepo(a.db).upsert(product);
      expect((await there.applyRemote(hereId, await fresh(here), 4)).conflicts).toEqual([]);
      return { here, there, hereId, thereId, p };
    }

    it('mergeColumns takes a column or a whole group only when its remote clock is strictly later', () => {
      const [h1, h2, h3] = [1, 2, 3].map((n) => hlcAt(1_765_000_000_000 + n, THIRD));
      const columns = ['code', 'description', 'price', 'iva_kind', 'iva_id'];
      const local = { code: h1, description: h2, price: h1, iva_kind: h1, iva_id: h3 };
      // description ties (kept), code is later remotely (taken); the price group's greatest clock is h3 on both
      // sides, so the remote's later price alone does not win it.
      const remote = { code: h2, description: h2, price: h3, iva_kind: h1, iva_id: h1 };
      expect(mergeColumns(columns, CLOCK_GROUPS.product, local, remote)).toEqual({ take: ['code'], clocks: { ...local, code: h2 } });
      // Once the remote group is later as a whole, every member is taken, each with its remote clock.
      const later = { ...remote, iva_kind: hlcAt(1_765_000_000_004, THIRD) };
      expect(mergeColumns(columns, CLOCK_GROUPS.product, local, later)).toEqual({
        take: ['code', 'price', 'iva_kind', 'iva_id'],
        clocks: { ...later, description: h2 },
      });
      // A column without a local clock is taken; one missing from both stays out of take with ''.
      expect(mergeColumns(['code', 'barcode'], [], {}, { code: h1 })).toEqual({ take: ['code'], clocks: { code: h1, barcode: '' } });
    });

    it('an insert stamps every synced column with the row\'s hlc; an edit stamps exactly the changed columns and sync_hlc is the greatest', async () => {
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const products = new ProductRepo(a.db);
      const p = await products.upsert(product);
      const h0 = (await hlcOf(a, 'product', p.id))!;
      expect(h0).toMatch(HLC);
      const inserted = (await clocksOf(a, 'product', p.id))!;
      expect(inserted).toEqual(await allAt(a, 'product', h0));
      expect(Object.keys(inserted)).toEqual(expect.arrayContaining(['code', 'description', 'price', 'active']));

      await products.upsert({ ...product, id: p.id, description: 'Otra descripción' });
      const h1 = (await hlcOf(a, 'product', p.id))!;
      const edited = (await clocksOf(a, 'product', p.id))!;
      expect(h1 > h0).toBe(true);
      expect(edited).toEqual({ ...inserted, description: h1 });
      expect(edited['description'] > edited['code']).toBe(true);
      expect(edited['code']).toBe(h0);
      expect(h1).toBe([...Object.values(edited)].sort().at(-1));

      // A local-only change (a tile) stamps nothing.
      await products.assignTile(p.id, 2);
      expect(await clocksOf(a, 'product', p.id)).toEqual(edited);
      expect(await hlcOf(a, 'product', p.id)).toBe(h1);
    });

    it('price, iva_kind and iva_id share one clock, as do doc_tipo and doc_nro', async () => {
      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const products = new ProductRepo(a.db);
      const p = await products.upsert(product);
      const before = (await clocksOf(a, 'product', p.id))!;
      await products.upsert({ ...product, id: p.id, price: 150000 });
      const h = (await hlcOf(a, 'product', p.id))!;
      expect(await clocksOf(a, 'product', p.id)).toEqual({ ...before, price: h, iva_kind: h, iva_id: h });

      const clients = new ClientRepo(a.db);
      const input = { docTipo: 96, docNro: '20111222', razonSocial: 'Cliente', condicionIvaReceptorId: 5, domicilio: null, email: null };
      const c = await clients.upsert(input);
      const clientBefore = (await clocksOf(a, 'client', c.id))!;
      await clients.upsert({ ...input, id: c.id, docNro: '20111223' });
      const hc = (await hlcOf(a, 'client', c.id))!;
      expect(await clocksOf(a, 'client', c.id)).toEqual({ ...clientBefore, doc_tipo: hc, doc_nro: hc });
    });

    it('the event payload is the row plus clocks, and price_base only when the price group of an existing product changed', async () => {
      const repo = new SyncRepo(a.db);
      await repo.enable('Caja 1', 3, 'demo');
      await fresh(repo);
      const products = new ProductRepo(a.db);
      const p = await products.upsert(product);
      const [created] = await fresh(repo);
      const h0 = (await hlcOf(a, 'product', p.id))!;
      expect(created.hlc).toBe(h0);
      expect(created.payload).toEqual({ ...(await syncedRow(a, 'product', p.id)), clocks: await clocksOf(a, 'product', p.id) });
      expect(created.payload).not.toHaveProperty('price_base');

      await products.upsert({ ...product, id: p.id, description: 'Otra' });
      const [described] = await fresh(repo);
      expect(described.payload['clocks']).toEqual(await clocksOf(a, 'product', p.id));
      expect(described.payload).not.toHaveProperty('price_base');

      await products.upsert({ ...product, id: p.id, description: 'Otra', iva: { kind: 'exento' } });
      const [priced] = await fresh(repo);
      expect(priced.payload).toMatchObject({ iva_kind: 'exento', iva_id: null, price_base: h0 });
      expect(priced.payload['clocks']).toEqual(await clocksOf(a, 'product', p.id));

      const c = await new ClientRepo(a.db).upsert({
        docTipo: 96, docNro: '1', razonSocial: 'Cliente', condicionIvaReceptorId: 5, domicilio: null, email: null,
      });
      const [client] = await fresh(repo);
      expect(client.payload).toEqual({ ...(await syncedRow(a, 'client', c.id)), clocks: await clocksOf(a, 'client', c.id) });
    });

    it('two registers editing different fields of one product concurrently keep both edits on both', async () => {
      const { here, there, hereId, thereId, p } = await shared();
      await new ProductRepo(a.db).upsert({ ...product, id: p.id, description: 'Descripción de la caja 1' });
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 250000 });
      const ours = await fresh(here);
      const theirs = await fresh(there);

      expect(await here.applyRemote(thereId, theirs, 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await there.applyRemote(hereId, ours, 4)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      for (const m of [a, b]) {
        expect(await new ProductRepo(m.db).get(p.id)).toMatchObject({ description: 'Descripción de la caja 1', price: 250000 });
      }
      expect(await clocksOf(a, 'product', p.id)).toEqual(await clocksOf(b, 'product', p.id));
      expect(await hlcOf(a, 'product', p.id)).toBe(await hlcOf(b, 'product', p.id));
      expect(await syncedRow(a, 'product', p.id)).toEqual(await syncedRow(b, 'product', p.id));
      expect((await new ProductRepo(a.db).search('descripcion caja')).map((x) => x.id)).toEqual([p.id]);
    });

    it('an event without clocks counts as every column at its hlc', async () => {
      const { here, thereId, p } = await shared();
      const row = (await syncedRow(a, 'product', p.id))!;
      const phase1 = (seq: number, ms: number, changes: Record<string, unknown>): SyncEvent => ({
        seq, hlc: hlcAt(ms, thereId), kind: 'product', entityId: p.id, payload: { ...row, ...changes },
      });
      const newer = phase1(90, Date.now() + 60_000, { description: 'De la versión anterior', price: 3210, iva_kind: 'exento', iva_id: null });
      expect(await here.applyRemote(thereId, [newer], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({
        description: 'De la versión anterior', price: 321000, iva: { kind: 'exento' },
      });
      expect(await clocksOf(a, 'product', p.id)).toEqual(await allAt(a, 'product', newer.hlc));
      expect(await hlcOf(a, 'product', p.id)).toBe(newer.hlc);

      const older = phase1(91, Date.now() - 86_400_000, { description: 'Vieja', price: 1 });
      expect(await here.applyRemote(thereId, [older], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'De la versión anterior', price: 321000 });
      expect(await hlcOf(a, 'product', p.id)).toBe(newer.hlc);
    });

    it('a newer price wins with its iva_kind and iva_id, never mixed with the local iva', async () => {
      const { here, there, hereId, thereId, p } = await shared();
      // This register makes the product exento; the other one, later on its clock, changes only the price.
      await new ProductRepo(a.db).upsert({ ...product, id: p.id, iva: { kind: 'exento' } });
      await clockAhead(b, Date.now() + 60_000);
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 180000 });
      const ours = await fresh(here);
      const theirs = await fresh(there);

      expect((await here.applyRemote(thereId, theirs, 3)).conflicts.filter((c) => c.reason !== 'price_overwritten')).toEqual([]);
      expect((await there.applyRemote(hereId, ours, 4)).conflicts.filter((c) => c.reason !== 'price_overwritten')).toEqual([]);
      for (const m of [a, b]) {
        expect(await new ProductRepo(m.db).get(p.id)).toMatchObject({ price: 180000, iva: { kind: 'gravado', ivaId: 5 } });
      }
      expect(await clocksOf(a, 'product', p.id)).toEqual(await clocksOf(b, 'product', p.id));
    });

    it('a concurrent price edit reports the losing value once as price_overwritten', async () => {
      const { here, there, hereId, thereId, p } = await shared();
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, description: 'Té en saquitos', price: 175000 });
      await clockAhead(a, Date.now() + 60_000);
      await new ProductRepo(a.db).upsert({ ...product, id: p.id, price: 189000, iva: { kind: 'gravado', ivaId: 4 } });
      const ours = await fresh(here);
      const theirs = await fresh(there);
      const loss = {
        code: 'T-1',
        description: 'Té en saquitos',
        lost: { price: 175000, iva: { kind: 'gravado', ivaId: 5 } },
        kept: { price: 189000, iva: { kind: 'gravado', ivaId: 4 } },
      };

      // This register's price is the later write. There, the incoming price wins over the local one.
      expect(await there.applyRemote(hereId, ours, 4)).toEqual({
        applied: 1,
        skipped: 0,
        conflicts: [{ registerId: hereId, seq: ours[0].seq, kind: 'product', entityId: p.id, reason: 'price_overwritten', price: loss }],
        quarantined: 0,
      });
      // Here, the incoming price loses; the description it changed is taken.
      expect(await here.applyRemote(thereId, theirs, 3)).toEqual({
        applied: 1,
        skipped: 0,
        conflicts: [{ registerId: thereId, seq: theirs[0].seq, kind: 'product', entityId: p.id, reason: 'price_overwritten', price: loss }],
        quarantined: 0,
      });
      for (const m of [a, b]) {
        expect(await new ProductRepo(m.db).get(p.id)).toMatchObject({
          description: 'Té en saquitos', price: 189000, iva: { kind: 'gravado', ivaId: 4 },
        });
      }
      expect(await here.applyRemote(thereId, theirs, 3)).toEqual({ applied: 0, skipped: 1, conflicts: [], quarantined: 0 });
      expect(await there.applyRemote(hereId, ours, 4)).toEqual({ applied: 0, skipped: 1, conflicts: [], quarantined: 0 });
    });

    it("a price edit made after seeing another register's, delivered to a third register before it, reports nothing", async () => {
      const { here, there, thereId, p } = await shared();
      // The other register changes the price; a third one gets that edit and then changes the price again.
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 150000 });
      const [first] = await fresh(there);
      const firstClocks = first.payload['clocks'] as Clocks;
      const third = hlcAt(Date.now() + 60_000, THIRD);
      const second: SyncEvent = {
        seq: 1, hlc: third, kind: 'product', entityId: p.id,
        payload: {
          ...first.payload,
          price: 1600,
          clocks: { ...firstClocks, price: third, iva_kind: third, iva_id: third },
          price_base: firstClocks['price'],
        },
      };

      // This register receives the third register's edit first (through a relay or a snapshot), then the one it saw.
      expect(await here.applyRemote(THIRD, [second], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await here.applyRemote(thereId, [first], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect((await new ProductRepo(a.db).get(p.id))?.price).toBe(160000);
    });

    it('a sequential price edit (price_base equals the local clock) reports nothing', async () => {
      const { here, there, hereId, thereId, p } = await shared();
      await new ProductRepo(a.db).upsert({ ...product, id: p.id, price: 120000 });
      const first = await fresh(here);
      expect(first[0].payload['price_base']).toEqual(expect.stringMatching(HLC));
      expect(await there.applyRemote(hereId, first, 4)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });

      // And back: the other register edits the price it received.
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 130000, iva: { kind: 'no_gravado' } });
      expect(await here.applyRemote(thereId, await fresh(there), 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ price: 130000, iva: { kind: 'no_gravado' } });
    });

    it('malformed clocks are invalid_event: not an object, a value that is not an HLC, a clock later than the event', async () => {
      const { here, thereId, p } = await shared();
      const row = (await syncedRow(a, 'product', p.id))!;
      const hlc = hlcAt(Date.now() + 60_000, thereId);
      const later = hlcAt(Date.now() + 120_000, thereId);
      const cases = malformedExtras(hlc, later);
      const before = await syncedRow(a, 'product', p.id);
      const events = cases.map((extra, i): SyncEvent => ({
        seq: 50 + i, hlc, kind: 'product', entityId: p.id, payload: { ...row, description: 'Cambiada', ...extra },
      }));
      const result = await here.applyRemote(thereId, events, 3);
      expect(result.applied).toBe(0);
      expect(result.conflicts.map((c) => [c.seq, c.reason])).toEqual(events.map((e) => [e.seq, 'invalid_event']));
      expect(await syncedRow(a, 'product', p.id)).toEqual(before);

      // A null price_base and clocks within the event are fine.
      const ok: SyncEvent = {
        seq: 70, hlc, kind: 'product', entityId: p.id, payload: { ...row, description: 'Cambiada', clocks: { description: hlc }, price_base: null },
      };
      expect(await here.applyRemote(thereId, [ok], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect((await new ProductRepo(a.db).get(p.id))?.description).toBe('Cambiada');
    });

    it('turning sync on gives every column the captured hlc when a row\'s stored clocks are malformed', async () => {
      const products = new ProductRepo(a.db);
      const other = '6f1c1b8e-0000-4000-8000-000000000002';
      const stamped = hlcAt(Date.now() - 3_600_000, other);
      // Not an object, an object with a value that is not an HLC (an HLC without its register included), or a clock
      // later than the row's own.
      const stored: unknown[] = [
        null, 'nope', [stamped],
        { description: 'not-an-hlc' }, { description: stamped.slice(0, 22) }, { description: 7 }, { description: null },
        { description: hlcAt(Date.now(), other) },
      ];
      const ids: string[] = [];
      for (const [i, clocks] of stored.entries()) {
        const p = await products.upsert({ ...product, code: `BAD-${i}` });
        await a.db.save((tx) =>
          tx.query('update product set sync_hlc = $1, sync_clocks = $2::text::jsonb where id = $3', [stamped, JSON.stringify(clocks), p.id]),
        );
        ids.push(p.id);
      }

      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const events = await own(a);
      for (const id of ids) {
        const e = events.find((x) => x.entityId === id)!;
        expect(e.hlc).toBe(stamped);
        expect(e.payload['clocks']).toEqual(await allAt(a, 'product', stamped));
        expect(await clocksOf(a, 'product', id)).toEqual(e.payload['clocks']);
      }
    });

    it('turning sync on keeps a row\'s sync_clocks, or gives every column the captured hlc, and the captured payloads carry clocks', async () => {
      const products = new ProductRepo(a.db);
      const kept = await products.upsert({ ...product, code: 'KEPT' });
      const freshRow = await products.upsert({ ...product, code: 'FRESH' });
      const client = await new ClientRepo(a.db).upsert({
        docTipo: 96, docNro: '1', razonSocial: 'Cliente', condicionIvaReceptorId: 5, domicilio: null, email: null,
      });
      // KEPT still carries the clocks of the writes another register made to it (a copy from an earlier group).
      const old = hlcAt(Date.now() - 3_600_000, '6f1c1b8e-0000-4000-8000-000000000002', 4);
      const older = hlcAt(Date.now() - 7_200_000, '6f1c1b8e-0000-4000-8000-000000000002');
      const keptClocks = { ...(await allAt(a, 'product', older)), description: old };
      await a.db.save((tx) =>
        tx.query('update product set sync_hlc = $1, sync_clocks = $2::text::jsonb where id = $3', [old, JSON.stringify(keptClocks), kept.id]),
      );

      await new SyncRepo(a.db).enable('Caja 1', 3, 'demo');
      const events = await own(a);
      const eventOf = (id: string) => events.find((e) => e.entityId === id)!;
      expect(eventOf(kept.id).payload['clocks']).toEqual(keptClocks);
      expect(await clocksOf(a, 'product', kept.id)).toEqual(keptClocks);
      for (const [table, id] of [['product', freshRow.id], ['client', client.id]] as const) {
        const e = eventOf(id);
        expect(e.hlc).toBe(await hlcOf(a, table, id));
        expect(e.payload['clocks']).toEqual(await allAt(a, table, e.hlc));
        expect(await clocksOf(a, table, id)).toEqual(e.payload['clocks']);
      }
    });

    it('an edit with sync off drops sync_clocks with sync_hlc', async () => {
      const sync = new SyncRepo(a.db);
      await sync.enable('Caja 1', 3, 'demo');
      const products = new ProductRepo(a.db);
      const p = await products.upsert(product);
      await sync.disable();
      expect(await clocksOf(a, 'product', p.id)).not.toBeNull();

      // A tile is local: the clocks stay. An edit of a synced field drops them.
      await products.assignTile(p.id, 1);
      expect(await clocksOf(a, 'product', p.id)).not.toBeNull();
      await products.upsert({ ...product, id: p.id, description: 'Editado sin sincronizar' });
      expect(await clocksOf(a, 'product', p.id)).toBeNull();
      expect(await hlcOf(a, 'product', p.id)).toBeNull();
    });

    it('a product merged by code keeps its local id and merges column by column', async () => {
      // Each register created M-1 on its own before turning sync on: two ids, one code.
      const local = await new ProductRepo(a.db).upsert({ ...product, code: 'M-1', description: 'Local' });
      const remote = await new ProductRepo(b.db).upsert({ ...product, code: 'M-1', description: 'Remoto' });
      const { here, there, thereId } = await pair();
      await fresh(here);
      await new ProductRepo(a.db).upsert({ ...product, id: local.id, code: 'M-1', description: 'Editado acá' });
      await new ProductRepo(b.db).upsert({ ...product, id: remote.id, code: 'M-1', description: 'Remoto', price: 99000 });

      expect(await here.applyRemote(thereId, await fresh(there), 3)).toMatchObject({ conflicts: [] });
      expect(await a.db.query(`select id from product where code = 'M-1'`)).toEqual([{ id: local.id }]);
      expect(await new ProductRepo(a.db).get(local.id)).toMatchObject({ description: 'Editado acá', price: 99000 });
    });

    it('a restore replays the newest events column by column', async () => {
      const { here, there, thereId, p } = await shared();
      const backup = await backupOf(a, p.id);
      // The other register edits the description; a third one, later on its clock and without having seen that
      // edit, the price.
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, description: 'Descripción nueva' });
      expect((await here.applyRemote(thereId, await fresh(there), 3)).conflicts).toEqual([]);
      const third = hlcAt(Date.now() + 60_000, THIRD);
      const backupClocks = backup['sync_clocks'] as Clocks;
      const backupRow = Object.fromEntries(
        Object.entries(backup).filter(([c]) => !(LOCAL_ONLY.product as readonly string[]).includes(c)),
      );
      const thirdEdit: SyncEvent = {
        seq: 1, hlc: third, kind: 'product', entityId: p.id,
        payload: {
          ...backupRow,
          price: 4321,
          clocks: { ...backupClocks, price: third, iva_kind: third, iva_id: third },
          price_base: backupClocks['price'],
        },
      };
      expect((await here.applyRemote(THIRD, [thirdEdit], 3)).conflicts).toEqual([]);
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Descripción nueva', price: 432100 });
      // A malformed event (a clock later than the event) was refused and kept as seen: it never wins a column.
      const malformed: SyncEvent = {
        seq: 2, hlc: hlcAt(Date.now() + 120_000, THIRD), kind: 'product', entityId: p.id,
        payload: { ...thirdEdit.payload, description: 'Mal formado', clocks: { description: hlcAt(Date.now() + 180_000, THIRD) } },
      };
      expect((await here.applyRemote(THIRD, [malformed], 3)).conflicts.map((c) => c.reason)).toEqual(['invalid_event']);

      await restoreRow(a, backup, p.id);
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Producto de prueba', price: 100000 });

      expect((await here.reapplyAfterRestore())?.conflicts).toEqual([]);
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Descripción nueva', price: 432100 });
      expect((await clocksOf(a, 'product', p.id))!['price']).toBe(third);
    });

    it('a restore replays none of the malformed events: none of them changes a column', async () => {
      const { here, there, thereId, p } = await shared();
      const backup = await backupOf(a, p.id);
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, description: 'Descripción nueva' });
      expect((await here.applyRemote(thereId, await fresh(there), 3)).conflicts).toEqual([]);
      // Each malformed event is later than every write on every column: replayed, it would win them all.
      const row = (await syncedRow(a, 'product', p.id))!;
      const hlc = hlcAt(Date.now() + 60_000, thereId);
      const events = malformedExtras(hlc, hlcAt(Date.now() + 120_000, thereId)).map((extra, i): SyncEvent => ({
        seq: 50 + i, hlc, kind: 'product', entityId: p.id, payload: { ...row, description: 'Cambiada', price: 1, ...extra },
      }));
      expect((await here.applyRemote(thereId, events, 3)).conflicts.map((c) => c.reason)).toEqual(events.map(() => 'invalid_event'));
      const current = await syncedRow(a, 'product', p.id);
      const clocks = await clocksOf(a, 'product', p.id);

      await restoreRow(a, backup, p.id);
      // Only the other register's description edit is replayed.
      expect(await here.reapplyAfterRestore()).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await syncedRow(a, 'product', p.id)).toEqual(current);
      expect(await clocksOf(a, 'product', p.id)).toEqual(clocks);
    });
  });

  describe('coverage, clocks that run ahead and last seen (live sync)', () => {
    const OTHER = '6f1c1b8e-0000-4000-8000-000000000002';
    const THIRD = '6f1c1b8e-0000-4000-8000-000000000003';
    const MINUTE = 60_000;
    const hlcAt = (ms: number, register = OTHER) => `${String(ms).padStart(15, '0')}.000000.${register}`;
    /** OTHER's event `seq`: a new product, stamped a minute ago unless `ms` says otherwise. */
    const otherEvent = (seq: number, ms = Date.now() - MINUTE + seq): SyncEvent => ({
      seq,
      hlc: hlcAt(ms),
      kind: 'product',
      entityId: crypto.randomUUID(),
      payload: { code: `O-${seq}`, barcode: null, description: `Otra ${seq}`, price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true },
    });
    const registerEvent = (seq: number): SyncEvent => ({
      seq, hlc: hlcAt(Date.now() - MINUTE + seq), kind: 'register', entityId: OTHER, payload: { name: 'Caja 2', puntoVenta: 4 },
    });
    const clock = () => a.db.query<{ ms: string; counter: number }>('select hlc_ms::text as ms, hlc_counter as counter from sync_state');
    const recorded = async (register = OTHER) =>
      (await a.db.query<{ seq: number }>('select seq::int as seq from sync_event where register_id = $1 order by seq', [register])).map(
        (r) => r.seq,
      );
    const quarantined = () =>
      a.db.query<{ register_id: string; seq: number; hlc: string }>(
        'select register_id::text as register_id, seq::int as seq, hlc from sync_quarantine order by register_id, seq',
      );
    /** This register, turned on: its id and the highest seq of its own log. */
    async function on() {
      const here = new SyncRepo(a.db);
      const hereId = (await here.enable('Caja 1', 3, 'demo')).registerId;
      return { here, hereId, ownMax: (await own(a)).at(-1)!.seq };
    }

    it("have() is this register's highest seq and, for others, the highest seq below which nothing is missing", async () => {
      const here = new SyncRepo(a.db);
      expect(await here.have()).toEqual({});
      expect(await here.held()).toEqual({});
      const hereId = (await here.enable('Caja 1', 3, 'demo')).registerId;
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-1' });
      const ownMax = (await own(a)).at(-1)!.seq;

      await here.applyRemote(OTHER, [1, 2, 3, 5].map((seq) => otherEvent(seq)), 3);
      expect(await here.have()).toEqual({ [hereId]: ownMax, [OTHER]: 3 });
      expect(await here.held()).toEqual({ [hereId]: ownMax, [OTHER]: 3 });

      await here.applyRemote(OTHER, [otherEvent(4)], 3);
      expect(await here.have()).toEqual({ [hereId]: ownMax, [OTHER]: 5 });
      expect(await here.held()).toEqual({ [hereId]: ownMax, [OTHER]: 5 });
    });

    it('an event refused as invalid_event is still recorded as seen, so coverage moves past it', async () => {
      const { here } = await on();
      const bad = { ...otherEvent(2), payload: { ...otherEvent(2).payload, clocks: 'nope' } };
      const result = await here.applyRemote(OTHER, [otherEvent(1), bad, otherEvent(3)], 3);
      expect(result.conflicts.map((c) => [c.seq, c.reason])).toEqual([[2, 'invalid_event']]);
      expect((await here.have())[OTHER]).toBe(3);
      expect((await here.held())[OTHER]).toBe(3);
    });

    it('raiseCoverage lifts coverage over a gap; a later contiguous event advances past it', async () => {
      const { here } = await on();
      await here.applyRemote(OTHER, [1, 2, 3].map((seq) => otherEvent(seq)), 3);

      expect(await here.raiseCoverage({ [OTHER]: 10, [THIRD]: 7 })).toBe(true);
      expect((await here.have())[OTHER]).toBe(10);
      expect((await here.held())[OTHER]).toBe(3);
      expect([(await here.have())[THIRD], (await here.held())[THIRD]]).toEqual([7, 0]);

      await here.applyRemote(OTHER, [otherEvent(11)], 3);
      expect((await here.have())[OTHER]).toBe(11);
      expect((await here.held())[OTHER]).toBe(3);

      // Never lowers.
      expect(await here.raiseCoverage({ [OTHER]: 4 })).toBe(true);
      expect((await here.have())[OTHER]).toBe(11);
      expect((await here.held())[OTHER]).toBe(3);
    });

    it('raiseCoverage never records an own id', async () => {
      const here = new SyncRepo(a.db);
      expect(await here.raiseCoverage({ [OTHER]: 2 })).toBe(false);
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      await here.disable();
      const second = (await here.enable('Caja 1', 3, 'demo')).registerId;
      const ownMax = (await own(a)).at(-1)!.seq;

      expect(await here.raiseCoverage({ [first]: 50, [second.toUpperCase()]: 60, [OTHER]: 2 })).toBe(true);
      expect(await here.have()).toEqual({ [second]: ownMax, [OTHER]: 2 });
      expect(await a.db.query('select register_id::text as register_id from sync_coverage')).toEqual([{ register_id: OTHER }]);

      // Keyed by the register it was asked as.
      expect(await here.raiseCoverage({ [OTHER]: 9 }, first)).toBe(false);
      expect((await here.have())[OTHER]).toBe(2);
    });

    it('raiseCoverage skips keys that are not register ids and seqs that are not non-negative integers', async () => {
      const { here, hereId, ownMax } = await on();
      const FOURTH = '6f1c1b8e-0000-4000-8000-000000000004';
      const vector = { 'not-a-uuid': 5, [OTHER]: -1, [THIRD]: 2.5, [FOURTH]: 3, [hereId.slice(0, 8)]: 4, x: '7' } as unknown as HaveVector;

      expect(await here.raiseCoverage(vector)).toBe(true);
      expect(await here.have()).toEqual({ [hereId]: ownMax, [FOURTH]: 3 });
    });

    it('advancing coverage reads sync_event through its primary key, never the whole log', async () => {
      const { here } = await on();
      await a.db.save(async (tx) => {
        for (const id of [OTHER, THIRD]) {
          await tx.query(
            `insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
             select $1::uuid, g, 'h', 'product', gen_random_uuid(), '{}' from generate_series(1, 2000) g`,
            [id],
          );
        }
      });
      expect(await here.raiseCoverage({ [OTHER]: 1990 })).toBe(true);
      expect([(await here.have())[OTHER], (await here.held())[OTHER]]).toEqual([2000, 2000]);
      await a.db.exec('analyze sync_event');

      for (const sql of Object.values(COVERAGE_ADVANCE)) {
        const plan = (await a.db.query<{ 'QUERY PLAN': string }>(`explain ${sql}`, [OTHER])).map((r) => r['QUERY PLAN']).join('\n');
        expect(plan).not.toMatch(/Seq Scan on sync_event/);
        expect(plan).not.toMatch(/Hash Anti Join/);
        expect(plan).toMatch(/Index (Only )?Scan using sync_event_pkey on sync_event/);
      }
    });

    it('an event stamped more than 10 minutes ahead waits in sync_quarantine: not applied, not recorded, clock unchanged, coverage stops before it', async () => {
      const { here } = await on();
      await here.applyRemote(OTHER, [otherEvent(1), otherEvent(2)], 3);
      const before = await clock();
      const ahead = otherEvent(3, Date.now() + 11 * MINUTE);

      expect(await here.applyRemote(OTHER, [ahead], 3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 1 });
      expect(await new ProductRepo(a.db).get(ahead.entityId)).toBeNull();
      expect(await recorded()).toEqual([1, 2]);
      expect(await clock()).toEqual(before);
      expect(await quarantined()).toEqual([{ register_id: OTHER, seq: 3, hlc: ahead.hlc }]);
      expect((await here.have())[OTHER]).toBe(2);

      // Offered again, it still waits, once.
      expect(await here.applyRemote(OTHER, [ahead], 3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 1 });
      expect((await quarantined()).length).toBe(1);
      // A later event of that register, though within the window, waits behind it; coverage stops before both.
      expect(await here.applyRemote(OTHER, [otherEvent(4)], 3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 1 });
      expect(await recorded()).toEqual([1, 2]);
      expect((await quarantined()).map((q) => q.seq)).toEqual([3, 4]);
      expect((await here.have())[OTHER]).toBe(2);
    });

    it('an event 9 minutes ahead applies at once', async () => {
      const { here } = await on();
      const ms = Date.now() + 9 * MINUTE;
      const soon = otherEvent(1, ms);

      expect(await here.applyRemote(OTHER, [soon], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await new ProductRepo(a.db).get(soon.entityId)).not.toBeNull();
      expect((await clock())[0].ms).toBe(String(ms));
      expect(await quarantined()).toEqual([]);
      expect((await here.have())[OTHER]).toBe(1);
    });

    it('releaseQuarantine applies it once local time is within 10 minutes', async () => {
      const { here } = await on();
      await here.applyRemote(OTHER, [otherEvent(1), otherEvent(2)], 3);
      const aheadMs = Date.now() + 11 * MINUTE;
      const ahead = otherEvent(3, aheadMs);
      // Seq 4 waits behind seq 3.
      expect(await here.applyRemote(OTHER, [ahead, otherEvent(4)], 3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 2 });

      // Not yet.
      expect(await here.releaseQuarantine(3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 0 });
      expect((await quarantined()).length).toBe(2);

      const released = await here.releaseQuarantine(3, new Date(Date.now() + 2 * MINUTE));
      expect(released).toEqual({ applied: 2, skipped: 0, conflicts: [], quarantined: 0 });
      expect(await new ProductRepo(a.db).get(ahead.entityId)).toMatchObject({ code: 'O-3' });
      expect(await recorded()).toEqual([1, 2, 3, 4]);
      expect(await quarantined()).toEqual([]);
      expect((await here.have())[OTHER]).toBe(4);
      expect((await here.held())[OTHER]).toBe(4);
      expect(await here.clockAheadRegisters()).toEqual([]);
      expect(Number((await clock())[0].ms)).toBe(aheadMs);
    });

    it('releaseQuarantine as a register that is no longer this one applies nothing', async () => {
      const here = new SyncRepo(a.db);
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      await here.disable();
      await here.enable('Caja 1', 3, 'demo');
      await here.applyRemote(OTHER, [otherEvent(1, Date.now() + 11 * MINUTE)], 3);

      const later = new Date(Date.now() + 2 * MINUTE);
      expect(await here.releaseQuarantine(3, later, first)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 0 });
      expect((await quarantined()).length).toBe(1);
      expect(await recorded()).toEqual([]);
    });

    it('an event behind one that waits in sync_quarantine waits too; released, both apply in order', async () => {
      const { here, there, thereId } = await pair();
      const invoices = new InvoiceRepo(b.db);
      const f = await invoices.insertPending(invoice);
      const nc = await invoices.insertPending({ ...invoice, kind: 'nc', cbteTipo: 8, associatedInvoiceId: f.id });
      const [register, factura, credit] = (await there.pending())!.events;
      // The factura comes from a clock 11 minutes ahead. The credit note stands for one that arrives after local time
      // moved on: 9 minutes ahead, within the window on its own.
      const ahead = { ...factura, hlc: hlcAt(Date.now() + 11 * MINUTE, thereId) };
      const behind = { ...credit, hlc: hlcAt(Date.now() + 9 * MINUTE, thereId) };

      expect(await here.applyRemote(thereId, [register, ahead], 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 1 });
      expect(await here.applyRemote(thereId, [behind], 3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 1 });
      expect(await new InvoiceRepo(a.db).get(nc.id)).toBeNull();
      expect((await quarantined()).map((q) => [q.register_id, q.seq])).toEqual([
        [thereId, factura.seq],
        [thereId, credit.seq],
      ]);

      // The credit note's own time has come, but it stays behind the factura that still waits.
      expect(await here.releaseQuarantine(3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 0 });
      expect((await quarantined()).length).toBe(2);

      expect(await here.releaseQuarantine(3, new Date(Date.now() + 2 * MINUTE))).toEqual({
        applied: 2, skipped: 0, conflicts: [], quarantined: 0,
      });
      expect(await new InvoiceRepo(a.db).get(nc.id)).toMatchObject({ associatedInvoiceId: f.id });
      expect(await quarantined()).toEqual([]);
      expect((await here.have())[thereId]).toBe(credit.seq);
    });

    it('releaseQuarantine applies the events it releases in (register, seq) order, whatever order they came in', async () => {
      const { here, there, thereId } = await pair();
      const invoices = new InvoiceRepo(b.db);
      const f = await invoices.insertPending(invoice);
      const nc = await invoices.insertPending({ ...invoice, kind: 'nc', cbteTipo: 8, associatedInvoiceId: f.id });
      const [register, factura, credit] = (await there.pending())!.events;
      const ms = Date.now() + 11 * MINUTE;
      // Both from a clock 11 minutes ahead, the credit note first.
      const page = [register, { ...credit, hlc: hlcAt(ms + 1, thereId) }, { ...factura, hlc: hlcAt(ms, thereId) }];
      expect(await here.applyRemote(thereId, page, 3)).toEqual({ applied: 1, skipped: 0, conflicts: [], quarantined: 2 });

      expect(await here.releaseQuarantine(3, new Date(Date.now() + 2 * MINUTE))).toEqual({
        applied: 2, skipped: 0, conflicts: [], quarantined: 0,
      });
      expect(await new InvoiceRepo(a.db).get(nc.id)).toMatchObject({ associatedInvoiceId: f.id });
    });

    it('recording an event takes its copy out of sync_quarantine', async () => {
      const { here } = await on();
      const ahead = otherEvent(1, Date.now() + 11 * MINUTE);
      await here.applyRemote(OTHER, [ahead], 3);
      expect(await here.clockAheadRegisters()).toEqual([OTHER]);

      // Two minutes later the same event arrives again (by another path), before any releaseQuarantine.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 2 * MINUTE);
        expect(await here.applyRemote(OTHER, [ahead, otherEvent(2)], 3)).toEqual({ applied: 2, skipped: 0, conflicts: [], quarantined: 0 });
      } finally {
        vi.useRealTimers();
      }
      expect(await here.clockAheadRegisters()).toEqual([]);
      expect(await quarantined()).toEqual([]);
      expect(await recorded()).toEqual([1, 2]);
      expect((await here.have())[OTHER]).toBe(2);
    });

    it('releaseQuarantine skips its transaction while nothing is due', async () => {
      const { here } = await on();
      const save = vi.spyOn(a.db, 'save');
      try {
        expect(await here.releaseQuarantine(3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 0 });
        expect(save).not.toHaveBeenCalled();
        await here.applyRemote(OTHER, [otherEvent(1, Date.now() + 11 * MINUTE)], 3);
        save.mockClear();
        expect(await here.releaseQuarantine(3)).toEqual({ applied: 0, skipped: 0, conflicts: [], quarantined: 0 });
        expect(save).not.toHaveBeenCalled();

        expect((await here.releaseQuarantine(3, new Date(Date.now() + 2 * MINUTE))).applied).toBe(1);
        expect(save).toHaveBeenCalledTimes(1);
      } finally {
        save.mockRestore();
      }
    });

    it('clockAheadRegisters lists a register while it has quarantined events', async () => {
      const { here } = await on();
      expect(await here.clockAheadRegisters()).toEqual([]);
      await here.applyRemote(OTHER, [otherEvent(1), otherEvent(2, Date.now() + 11 * MINUTE), otherEvent(3, Date.now() + 12 * MINUTE)], 3);
      await here.applyRemote(THIRD, [{ ...otherEvent(1), hlc: hlcAt(Date.now(), THIRD) }], 3);
      expect(await here.clockAheadRegisters()).toEqual([OTHER]);

      await here.releaseQuarantine(3, new Date(Date.now() + 1.5 * MINUTE));
      expect(await here.clockAheadRegisters()).toEqual([OTHER]); // seq 3 is still more than 10 minutes ahead
      await here.releaseQuarantine(3, new Date(Date.now() + 3 * MINUTE));
      expect(await here.clockAheadRegisters()).toEqual([]);
      expect((await here.have())[OTHER]).toBe(3);
    });

    it('markSeen keeps the latest time; registers() returns it as lastSeenAt', async () => {
      const { here, there, hereId, thereId } = await pair();
      await here.applyRemote(thereId, (await there.pending())!.events, 3);
      expect((await here.registers()).map((r) => [r.registerId, r.lastSeenAt])).toEqual([
        [hereId, null],
        [thereId, null],
      ]);

      expect(await here.markSeen(thereId, new Date('2026-12-07T10:05:00.000Z'))).toBe(true);
      expect(await here.markSeen(thereId, new Date('2026-12-07T10:00:00.000Z'))).toBe(true);
      expect((await here.registers()).find((r) => r.registerId === thereId)?.lastSeenAt).toBe('2026-12-07T10:05:00.000Z');
      await here.markSeen(thereId.toUpperCase(), new Date('2026-12-07T10:06:30.000Z'));
      // This register is never marked: its lastSeenAt stays null.
      expect(await here.markSeen(hereId, new Date('2026-12-07T10:07:00.000Z'))).toBe(true);
      expect((await here.registers()).map((r) => [r.registerId, r.lastSeenAt])).toEqual([
        [hereId, null],
        [thereId, '2026-12-07T10:06:30.000Z'],
      ]);
    });

    it('markSeen as a register that is no longer this one writes nothing and returns false', async () => {
      const here = new SyncRepo(a.db);
      const at = new Date('2026-12-07T10:00:00.000Z');
      expect(await here.markSeen(OTHER, at)).toBe(false);
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      await here.disable();
      expect(await here.markSeen(OTHER, at, first)).toBe(false);
      await here.enable('Caja 1', 3, 'demo');
      await here.applyRemote(OTHER, [registerEvent(1)], 3);

      expect(await here.markSeen(OTHER, at, first)).toBe(false);
      expect((await here.registers()).find((r) => r.registerId === OTHER)).toMatchObject({ name: 'Caja 2', lastSeenAt: null });
    });

    it('turning sync off empties sync_coverage and sync_quarantine', async () => {
      const { here } = await on();
      await here.applyRemote(OTHER, [otherEvent(1), otherEvent(2, Date.now() + 11 * MINUTE)], 3);
      expect((await a.db.query('select * from sync_coverage')).length).toBe(1);
      expect((await quarantined()).length).toBe(1);

      await here.disable();
      expect(await a.db.query('select * from sync_coverage')).toEqual([]);
      expect(await quarantined()).toEqual([]);
      expect(await here.have()).toEqual({});
      expect(await here.held()).toEqual({});
      expect(await here.clockAheadRegisters()).toEqual([]);
    });

    it('a write rolled back inside Database.save leaves no gap: the next own event takes max(seq) + 1', async () => {
      const { here, hereId, ownMax } = await on();
      await expect(
        a.db.save(async (tx) => {
          await new ProductRepo(inTransaction(tx)).upsert({ ...product, code: 'ROLLED-BACK' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await new ProductRepo(a.db).upsert({ ...product, code: 'KEPT' });

      const events = await own(a);
      expect(events.map((e) => e.seq)).toEqual(Array.from({ length: ownMax + 1 }, (_, i) => i + 1));
      expect(events.at(-1)!.payload['code']).toBe('KEPT');
      expect((await here.have())[hereId]).toBe(ownMax + 1);
    });

    it('eventsFrom returns a contiguous run from afterSeq + 1 and stops at the first missing seq', async () => {
      const { here, hereId, ownMax } = await on();
      await here.applyRemote(OTHER, [1, 2, 3, 5, 6].map((seq) => otherEvent(seq)), 3);
      const seqs = async (registerId: string, afterSeq: number, limit: number) =>
        (await here.eventsFrom(registerId, afterSeq, limit)).map((e) => e.seq);

      expect(await seqs(OTHER, 0, 500)).toEqual([1, 2, 3]);
      expect(await seqs(OTHER, 1, 1)).toEqual([2]);
      expect(await seqs(OTHER, 3, 500)).toEqual([]);
      expect(await seqs(OTHER, 4, 500)).toEqual([5, 6]);
      expect(await seqs(OTHER.toUpperCase(), 4, 1)).toEqual([5]);
      expect(await seqs(THIRD, 0, 500)).toEqual([]);
      // Events as the log holds them, the same as pending() hands out for this register's own.
      const [first] = await here.eventsFrom(OTHER, 0, 1);
      expect(Object.keys(first).sort()).toEqual(['entityId', 'hlc', 'kind', 'payload', 'seq']);
      expect(first).toMatchObject({ seq: 1, kind: 'product', hlc: expect.stringMatching(HLC), payload: { code: 'O-1' } });
      expect(await here.eventsFrom(hereId, 0, 500)).toEqual(await own(a));
      expect(await seqs(hereId, ownMax - 1, 500)).toEqual([ownMax]);
      // Not a register id: nothing, never an error.
      expect(await here.eventsFrom('nope', 0, 500)).toEqual([]);
    });

    it('announcing notifies facturador_sync', async () => {
      const heard: string[] = [];
      const unlisten = await a.pg.listen('facturador_sync', (payload) => heard.push(payload));
      try {
        const here = new SyncRepo(a.db);
        // Turning on logs its register event directly (the turn-on capture notifies nothing more).
        const { registerId } = await here.enable('Caja 1', 3, 'demo');
        await vi.waitFor(() => expect(heard).toEqual([registerId]));
        expect(await here.announce('Caja uno', 3)).toBe(true);
        await vi.waitFor(() => expect(heard).toEqual([registerId, registerId]));
        // Nothing changed: no event, no notification.
        expect(await here.announce('Caja uno', 3)).toBe(false);
        await new Promise((r) => setTimeout(r, 20));
        expect(heard).toHaveLength(2);
      } finally {
        await unlisten();
      }
    });

    it("announcedPuntoVenta gives this register's announced punto de venta, and null for a former register id or with sync off", async () => {
      const here = new SyncRepo(a.db);
      expect(await here.announcedPuntoVenta(OTHER)).toBeNull();
      const first = (await here.enable('Caja 1', 3, 'demo')).registerId;
      expect(await here.announcedPuntoVenta(first)).toBe(3);
      expect(await here.announcedPuntoVenta(first.toUpperCase())).toBe(3);
      await here.announce('Caja 1', 5, first);
      expect(await here.announcedPuntoVenta(first)).toBe(5);
      // Another register's announcement is not this register's.
      await here.applyRemote(OTHER, [registerEvent(1)], 5);
      expect(await here.announcedPuntoVenta(OTHER)).toBeNull();
      expect(await here.announcedPuntoVenta('nope')).toBeNull();

      await here.disable();
      expect(await here.announcedPuntoVenta(first)).toBeNull();
      const second = (await here.enable('Caja 1', 7, 'demo')).registerId;
      expect(await here.announcedPuntoVenta(first)).toBeNull();
      expect(await here.announcedPuntoVenta(second)).toBe(7);
      // A register row without a punto de venta (Task 10's pairing) announces none.
      await a.db.save((tx) => tx.query('update sync_register set punto_venta = null where register_id = $1', [second]));
      expect(await here.announcedPuntoVenta(second)).toBeNull();
    });
  });

  describe('snapshot and resync (live sync)', () => {
    const [, , OTHER, THIRD] = TEST_IDS;
    const MINUTE = 60_000;
    /** A third register's database, which never saw the group's events: it gets them from a snapshot only. */
    let c: MemoryDb;

    beforeAll(async () => {
      c = await openMemoryDb();
    }, 30_000);
    afterAll(() => c.close());
    beforeEach(() => c.reset());

    const hlcAt = (ms: number, register = OTHER) => `${String(ms).padStart(15, '0')}.000000.${register}`;
    const clocksOf = async (m: MemoryDb, table: 'product' | 'client', id: string) =>
      (await m.db.query<{ sync_clocks: Record<string, string> | null }>(`select sync_clocks from ${table} where id = $1`, [id]))[0]
        ?.sync_clocks;
    /** The register's own events not handed out yet, then marked as pushed. */
    const fresh = async (repo: SyncRepo): Promise<SyncEvent[]> => {
      const page = await repo.pending(10_000);
      if (!page) return [];
      await repo.markPushed((await repo.state())!.registerId, page.toSeq);
      return page.events;
    };
    /** What applySnapshot takes of a snapshot: all of it at once (the live link sends it in chunks). */
    const whole = (s: Snapshot) => ({ registerEvents: s.registerEvents, rows: s.rows });
    const eventsOf = async (m: MemoryDb, register: string) =>
      m.db.query<{ kind: string; seq: number }>('select kind, seq::int as seq from sync_event where register_id = $1 order by seq', [register]);
    /** Register `register`'s event `seq`: a new product, stamped a minute ago. */
    const productEventOf = (register: string, seq: number): SyncEvent => ({
      seq,
      hlc: hlcAt(Date.now() - MINUTE + seq, register),
      kind: 'product',
      entityId: crypto.randomUUID(),
      payload: { code: `O-${seq}`, barcode: null, description: `Otra ${seq}`, price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true },
    });
    /** A product's event as a snapshot carries it, written by the register its clock names. */
    const productRow = (seq: number, id: string, code: string, hlc: string, extra: Record<string, unknown> = {}): RemoteEvent => ({
      registerId: hlc.split('.')[2],
      event: {
        seq,
        hlc,
        kind: 'product',
        entityId: id,
        payload: { id, code, barcode: null, description: `Producto ${code}`, price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true, ...extra },
        sig: `sig ${seq}`,
      },
    });
    /** A DatabaseLike over m's database that counts its saves and the queries made outside of one. */
    function counting(m: MemoryDb) {
      const n = { saves: 0, queries: 0 };
      const db: DatabaseLike = {
        query: <T>(sql: string, params?: unknown[]) => {
          n.queries++;
          return m.db.query<T>(sql, params);
        },
        exec: (sql: string) => m.db.exec(sql),
        save: <T>(fn: Parameters<DatabaseLike['save']>[0]) => {
          n.saves++;
          return m.db.save(fn) as Promise<T>;
        },
      };
      return { db, n };
    }

    it('snapshot reads in one transaction the newest event of every synced row, the latest register event of each register, the coverage vector and the pull cursor', async () => {
      const { here, there, hereId, thereId } = await pair();
      // The other register's product and invoice, and its second announcement, reach this one.
      const theirs = await new ProductRepo(b.db).upsert({ ...product, code: 'B-1' });
      const theirInvoice = await new InvoiceRepo(b.db).insertPending(invoice);
      await there.announce('Caja dos', 4);
      const signed = await signEvents(await testIdentity(thereId), await fresh(there));
      expect((await here.applyRemote(thereId, signed, 3)).conflicts).toEqual([]);
      await here.announce('Caja uno', 3);
      const mine = await new ProductRepo(a.db).upsert(product);
      const clients = new ClientRepo(a.db);
      await clients.upsert({ docTipo: 99, docNro: '0', razonSocial: 'Consumidor final', condicionIvaReceptorId: 5, domicilio: null, email: null, isDefault: true });
      const client = await clients.upsert({ docTipo: 96, docNro: '20111222', razonSocial: 'Cliente', condicionIvaReceptorId: 5, domicilio: null, email: null });
      const invoices = new InvoiceRepo(a.db);
      const first = await invoices.insertPending({ ...invoice, ptoVta: 3 });
      const credit = await invoices.insertPending({ ...invoice, ptoVta: 3, kind: 'nc', cbteTipo: 8, associatedInvoiceId: first.id });
      const second = await invoices.insertPending({ ...invoice, ptoVta: 3, cbteTipo: 11 });
      // Not synced: another AFIP environment's invoice.
      await invoices.insertPending({ ...invoice, ptoVta: 3, environment: 'homo' });
      // Left over from an earlier sync in another environment (turning sync off keeps copies): a copy with its clock.
      // It belongs to no register of this group, as the digest says too.
      const staleCopy = await invoices.insertPending({ ...invoice, ptoVta: 9, environment: 'homo' });
      const clock = await hlcOf(a, 'invoice', first.id);
      await a.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        await tx.query('update invoice set sync_hlc = $2, synced_from = $3 where id = $1', [staleCopy.id, clock, crypto.randomUUID()]);
      });
      await here.setCursor(hereId, 'r:1765000000.0.abc', new Date());

      const { db, n } = counting(a);
      const snap = await new SyncRepo(db).snapshot();
      expect(n).toEqual({ saves: 1, queries: 0 });

      expect(snap.from).toBe(hereId);
      expect(snap.vector).toEqual(await here.have());
      expect(snap.cursor).toBe('r:1765000000.0.abc');
      const latestRegister = async (register: string) => {
        const [r] = await a.db.query<{ seq: number }>(
          `select seq::int as seq from sync_event where register_id = $1 and kind = 'register' order by seq desc limit 1`,
          [register],
        );
        return { registerId: register, event: (await here.eventsFrom(register, r.seq - 1, 1))[0] };
      };
      expect([...snap.registerEvents].sort((x, y) => (x.registerId < y.registerId ? -1 : 1))).toEqual(
        [await latestRegister(hereId), await latestRegister(thereId)].sort((x, y) => (x.registerId < y.registerId ? -1 : 1)),
      );
      expect(snap.registerEvents.map((r) => r.event.payload['name']).sort()).toEqual(['Caja dos', 'Caja uno']);

      expect(snap.rows.map((r) => [r.event.kind, r.event.entityId, r.registerId])).toEqual([
        ['product', theirs.id, thereId],
        ['product', mine.id, hereId],
        // Not the default client.
        ['client', client.id, hereId],
        // Originals (a copy among them, from the register that wrote it), then credit notes.
        ['invoice', theirInvoice.id, thereId],
        ['invoice', first.id, hereId],
        ['invoice', second.id, hereId],
        ['invoice', credit.id, hereId],
      ]);
      for (const r of snap.rows) {
        const { kind, entityId, payload, hlc } = r.event;
        const table = kind as Table;
        expect(hlc).toBe(await hlcOf(a, table, entityId));
        expect(payload).toEqual(
          table === 'invoice' ? await syncedRow(a, table, entityId) : { ...(await syncedRow(a, table, entityId)), clocks: await clocksOf(a, table, entityId) },
        );
      }
      // The other register's events keep its proof, which still holds after this register's jsonb; its own have none yet.
      for (const r of [...snap.registerEvents, ...snap.rows]) {
        if (r.registerId === hereId) expect(r.event.sig).toBeUndefined();
        else expect(await verifyEvents(thereId, [r.event])).toBe(true);
      }
    });

    it('a product edited concurrently on two registers travels merged: the receiver gets both edits', async () => {
      const { here, there, hereId, thereId } = await pair();
      await fresh(there);
      const p = await new ProductRepo(a.db).upsert(product);
      await there.applyRemote(hereId, await fresh(here), 4);
      await new ProductRepo(a.db).upsert({ ...product, id: p.id, description: 'Descripción de la caja 1' });
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 250000 });
      await here.applyRemote(thereId, await fresh(there), 3);
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Descripción de la caja 1', price: 250000 });
      // This register's latest event of the product holds its own edit only: sending it alone would lose the price.
      const latest = (await here.pending(10_000))!.events.filter((e) => e.entityId === p.id).at(-1)!;
      expect(latest.payload).toMatchObject({ description: 'Descripción de la caja 1' });
      expect(Number(latest.payload['price'])).toBe(1000);

      const receiver = new SyncRepo(c.db);
      await receiver.enable('Caja 3', 5, 'demo');
      expect((await receiver.applySnapshot(whole(await here.snapshot()), 5)).conflicts).toEqual([]);
      expect(await new ProductRepo(c.db).get(p.id)).toMatchObject({ description: 'Descripción de la caja 1', price: 250000 });
      expect(await syncedRow(c, 'product', p.id)).toEqual(await syncedRow(a, 'product', p.id));
      expect(await clocksOf(c, 'product', p.id)).toEqual(await clocksOf(a, 'product', p.id));
      expect(await hlcOf(c, 'product', p.id)).toBe(await hlcOf(a, 'product', p.id));
    });

    it('applySnapshot merges column by column and records the events it brings, proofs included, so they can be passed on', async () => {
      const { here, there, hereId, thereId } = await pair();
      await fresh(there);
      const p = await new ProductRepo(a.db).upsert(product);
      await there.applyRemote(hereId, await fresh(here), 4);
      // Concurrently: this register edits the description and the price (not sent yet); the other one, a minute ahead,
      // edits the price, creates a product and announces again.
      await new ProductRepo(a.db).upsert({ ...product, id: p.id, description: 'Local', price: 189000 });
      await clockAhead(b, Date.now() + MINUTE);
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 250000 });
      const q = await new ProductRepo(b.db).upsert({ ...product, code: 'B-2', description: 'Nuevo de la caja 2' });
      await there.announce('Caja dos', 4);
      const pending = await here.pending(10_000);
      const localDescription = (await clocksOf(a, 'product', p.id))!['description'];

      const read = await there.snapshot();
      expect(read.rows.map((r) => [r.event.entityId, r.registerId])).toEqual([
        [p.id, thereId],
        [q.id, thereId],
      ]);
      const sign = async (r: RemoteEvent): Promise<RemoteEvent> => ({ ...r, event: (await signEvents(await testIdentity(r.registerId), [r.event]))[0] });
      const snap: Snapshot = { ...read, registerEvents: await Promise.all(read.registerEvents.map(sign)), rows: await Promise.all(read.rows.map(sign)) };
      // This register's own announcement (the other one recorded it) is skipped; the other one's is recorded.
      expect(await here.applySnapshot(whole(snap), 3)).toEqual({ applied: 3, skipped: 1, conflicts: [], quarantined: 0 });

      // Column by column: the local description stays, the later price wins as a group; no price_overwritten: it is history.
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Local', price: 250000, iva: { kind: 'gravado', ivaId: 5 } });
      const theirs = (await clocksOf(b, 'product', p.id))!;
      expect(await clocksOf(a, 'product', p.id)).toEqual({ ...theirs, description: localDescription });
      expect(await new ProductRepo(a.db).get(q.id)).toMatchObject({ code: 'B-2', description: 'Nuevo de la caja 2' });
      expect(await clocksOf(a, 'product', q.id)).toEqual(await clocksOf(b, 'product', q.id));
      expect((await new ProductRepo(a.db).search('nuevo caja')).map((x) => x.id)).toEqual([q.id]);

      // Recorded with their proofs, which verify as this register would pass them on. Its own log is unchanged.
      const recorded = [...snap.rows, snap.registerEvents.find((r) => r.registerId === thereId)!].map((r) => r.event.seq).sort((x, y) => x - y);
      expect((await eventsOf(a, thereId)).map((e) => e.seq)).toEqual(recorded);
      const passedOn = (await here.snapshot()).rows.filter((r) => r.registerId === thereId).map((r) => r.event);
      expect(passedOn.map((e) => e.entityId).sort()).toEqual([p.id, q.id].sort());
      expect(await verifyEvents(thereId, passedOn)).toBe(true);
      expect((await here.registers()).find((r) => r.registerId === thereId)?.name).toBe('Caja dos');
      expect(await here.pending(10_000)).toEqual(pending);
      // Each event's clock was observed: the next local write is later than all of them.
      const newest = [...snap.rows.map((r) => r.event.hlc)].sort().at(-1)!;
      await new ProductRepo(a.db).upsert({ ...product, code: 'L-9' });
      expect((await here.pending(10_000))!.events.at(-1)!.hlc > newest).toBe(true);
      // Applying it again changes nothing.
      expect(await here.applySnapshot(whole(snap), 3)).toEqual({ applied: 0, skipped: 4, conflicts: [], quarantined: 0 });
      expect(await clocksOf(a, 'product', p.id)).toEqual({ ...theirs, description: localDescription });
    });

    it('an own invoice in a snapshot is skipped; a copy arrives with synced_from = its writer', async () => {
      const { here, there, hereId, thereId } = await pair();
      const mine = await new InvoiceRepo(a.db).insertPending({ ...invoice, ptoVta: 3 });
      await there.applyRemote(hereId, await fresh(here), 4);
      const theirs = await new InvoiceRepo(b.db).insertPending(invoice);
      // A third register's invoice reached the other register (through the mailbox, say).
      const thirds = crypto.randomUUID();
      const thirdPayload = { ...(await syncedRow(b, 'invoice', theirs.id))!, id: thirds, pto_vta: 5 };
      await there.applyRemote(THIRD, [{ seq: 1, hlc: hlcAt(Date.now() + MINUTE, THIRD), kind: 'invoice', entityId: thirds, payload: thirdPayload }], 4);
      expect((await new InvoiceRepo(b.db).get(thirds))?.syncedFrom).toBe(THIRD);

      const snap = await there.snapshot();
      expect(snap.rows.map((r) => [r.event.entityId, r.registerId])).toEqual([
        [mine.id, hereId],
        [theirs.id, thereId],
        [thirds, THIRD],
      ]);
      const before = await syncedRow(a, 'invoice', mine.id);
      // Skipped: the own invoice and this register's own announcement.
      expect(await here.applySnapshot(whole(snap), 3)).toEqual({ applied: 3, skipped: 2, conflicts: [], quarantined: 0 });
      expect(await syncedRow(a, 'invoice', mine.id)).toEqual(before);
      expect((await new InvoiceRepo(a.db).get(mine.id))?.syncedFrom).toBeNull();
      expect(await new InvoiceRepo(a.db).get(theirs.id)).toMatchObject({ syncedFrom: thereId, saleId: null, ptoVta: 4 });
      expect(await syncedRow(a, 'invoice', theirs.id)).toEqual(await syncedRow(b, 'invoice', theirs.id));
      expect(await new InvoiceRepo(a.db).get(thirds)).toMatchObject({ syncedFrom: THIRD, ptoVta: 5 });

      // Turned off and on again as a new register: the former id's invoice and announcement are still its own.
      await here.disable();
      await here.enable('Caja 1', 3, 'demo', { registerId: TEST_IDS[4] });
      expect(await here.applySnapshot(whole(snap), 3)).toEqual({ applied: 3, skipped: 2, conflicts: [], quarantined: 0 });
      expect(await eventsOf(a, hereId)).toEqual([]);
      expect(await syncedRow(a, 'invoice', mine.id)).toEqual(before);
      expect((await here.registers()).map((r) => r.registerId)).not.toContain(hereId);
    });

    it("a snapshot brings back this register's own product edits lost to a restore, recording nothing", async () => {
      const { here, there, hereId } = await pair();
      const p = await new ProductRepo(a.db).upsert(product);
      await there.applyRemote(hereId, await fresh(here), 4);
      const snap = await there.snapshot();
      const size = await logSize(a);
      await a.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        await tx.query(`update product set description = 'Del respaldo', sync_hlc = null, sync_clocks = null where id = $1`, [p.id]);
      });
      expect(await here.applySnapshot(whole(snap), 3)).toMatchObject({ applied: 2, conflicts: [] });
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: product.description });
      expect(await logSize(a)).toBe(size + 1); // the other register's announcement
    });

    it('a snapshot leaves out what this register refused', async () => {
      const { here } = await pair();
      await new ProductRepo(a.db).upsert({ ...product, code: 'TAKEN' });
      const mine = await new ProductRepo(a.db).upsert({ ...product, code: 'MINE' });
      const rename = productRow(1, mine.id, 'TAKEN', hlcAt(Date.now() + MINUTE));
      expect((await here.applyRemote(OTHER, [rename.event], 3)).conflicts.map((c) => c.reason)).toEqual(['duplicate_key']);
      expect((await here.snapshot()).rows.map((r) => r.event.payload['code'])).toEqual(['TAKEN', 'MINE']);
      expect((await here.snapshot()).rows.map((r) => r.registerId)).not.toContain(OTHER);
    });

    it('a malformed event in a snapshot is refused; one more than 10 minutes ahead waits, and its register stays uncovered until it comes', async () => {
      const here = new SyncRepo(a.db);
      const hereId = (await here.enable('Caja 1', 3, 'demo')).registerId;
      const ownMax = (await here.have())[hereId];
      const now = Date.now();
      const [good, nine, ahead, badClocks, badHlc] = Array.from({ length: 5 }, () => crypto.randomUUID());
      const taken = await new ProductRepo(a.db).upsert({ ...product, code: 'TAKEN' });
      const renamed = await new ProductRepo(a.db).upsert({ ...product, code: 'RENAMED' });
      const rows: RemoteEvent[] = [
        productRow(3, good, 'G', hlcAt(now - MINUTE)),
        productRow(5, nine, 'N', hlcAt(now + 9 * MINUTE)),
        productRow(4, ahead, 'A', hlcAt(now + 11 * MINUTE, THIRD)),
        productRow(7, badClocks, 'C', hlcAt(now - MINUTE), { clocks: 'nope' }),
        { registerId: OTHER, event: { ...productRow(8, badHlc, 'H', hlcAt(now - MINUTE)).event, hlc: 'later' } },
        { ...productRow(9, crypto.randomUUID(), 'W', hlcAt(now - MINUTE)), registerId: 'nope' },
        // A later rename onto a code another local product holds.
        productRow(6, renamed.id, 'TAKEN', hlcAt(now + MINUTE)),
      ];
      const result = await here.applySnapshot({ registerEvents: [], rows }, 3);
      expect(result).toMatchObject({ applied: 2, skipped: 1, quarantined: 1 });
      expect(result.conflicts.map((c) => [c.seq, c.reason])).toEqual([
        [7, 'invalid_event'],
        [8, 'invalid_event'],
        [6, 'duplicate_key'],
      ]);
      expect(await new ProductRepo(a.db).get(good)).toMatchObject({ code: 'G' });
      expect(await new ProductRepo(a.db).get(nine)).toMatchObject({ code: 'N' });
      for (const id of [ahead, badClocks, badHlc]) expect(await new ProductRepo(a.db).get(id)).toBeNull();
      expect(await new ProductRepo(a.db).get(renamed.id)).toMatchObject({ code: 'RENAMED' });
      expect(await new ProductRepo(a.db).get(taken.id)).toMatchObject({ code: 'TAKEN' });

      expect(await here.finishSnapshot({ [THIRD]: 5, [OTHER]: 9 }, 'c')).toBe(true);
      const covered = await here.have();
      expect([covered[hereId], covered[OTHER], covered[THIRD]]).toEqual([ownMax + 2, 9, 0]);

      // Once due it applies, with the proof it came with.
      expect((await here.releaseQuarantine(3, new Date(now + 12 * MINUTE))).applied).toBe(1);
      expect(await new ProductRepo(a.db).get(ahead)).toMatchObject({ code: 'A' });
      expect(await here.eventsFrom(THIRD, 3, 1)).toEqual([rows[2].event]);
    });

    it("finishSnapshot raises coverage to the vector, takes the sender's cursor, clears resync_needed, and own unsent events stay pending; held() is unchanged", async () => {
      const here = new SyncRepo(a.db);
      const hereId = (await here.enable('Caja 1', 3, 'demo')).registerId;
      await new ProductRepo(a.db).upsert(product);
      const pending = await here.pending(10_000);
      const ownMax = pending!.toSeq;
      const otherEvent = (seq: number): SyncEvent => productEventOf(OTHER, seq);
      await here.applyRemote(OTHER, [1, 2, 3].map(otherEvent), 3);
      await here.setResyncNeeded(hereId, true);
      const held = await here.held();

      expect(await here.finishSnapshot({ [OTHER]: 10, [THIRD]: 4, [hereId]: ownMax + 50 }, '1765000000.123.abc')).toBe(true);
      expect(await here.have()).toEqual({ [hereId]: ownMax, [OTHER]: 10, [THIRD]: 4 });
      expect(await here.held()).toEqual({ ...held, [THIRD]: 0 });
      expect((await here.held())[OTHER]).toBe(3);
      expect(await here.state()).toMatchObject({ pullCursor: '1765000000.123.abc', resyncNeeded: false, lastPushedSeq: 0 });
      expect(await here.pending(10_000)).toEqual(pending);

      // The sender had no cursor: the retention floor of now, so the next pull reads all the mailbox still holds.
      await here.setResyncNeeded(hereId, true);
      const now = new Date();
      expect(await here.finishSnapshot({}, null, undefined, { now })).toBe(true);
      expect((await here.state())?.pullCursor).toBe(retentionFloorCursor(now));
      // A marked cursor (migration 4's r:C) is taken as it is: pullStart resolves it when the next pull is sent.
      await here.setResyncNeeded(hereId, true);
      expect(await here.finishSnapshot({}, 'r:1765000000.0.xyz')).toBe(true);
      expect(await here.state()).toMatchObject({ pullCursor: 'r:1765000000.0.xyz', resyncNeeded: false });
      // A register that did not need one keeps its own cursor (its own mark included).
      await here.setCursor(hereId, 'r:1765000500.0.own', new Date());
      expect(await here.finishSnapshot({ [OTHER]: 12 }, '1765000900.0.theirs')).toBe(true);
      expect(await here.state()).toMatchObject({ pullCursor: 'r:1765000500.0.own', resyncNeeded: false });
      expect((await here.have())[OTHER]).toBe(12);
      // Keyed by the register it was asked as: nothing is written for another one.
      await here.setResyncNeeded(hereId, true);
      expect(await here.finishSnapshot({ [OTHER]: 20 }, 'x', OTHER)).toBe(false);
      expect(await here.state()).toMatchObject({ pullCursor: 'r:1765000500.0.own', resyncNeeded: true });
      expect((await here.have())[OTHER]).toBe(12);
    });

    it("an older event that later arrives through the mailbox loses to the snapshot's newer clocks", async () => {
      const { here, there, thereId } = await pair();
      await fresh(there);
      const p = await new ProductRepo(b.db).upsert(product);
      await new ProductRepo(b.db).upsert({ ...product, id: p.id, description: 'Segunda', price: 150000 });
      const events = await fresh(there);
      expect(events.map((e) => e.entityId)).toEqual([p.id, p.id]);

      await here.applySnapshot(whole(await there.snapshot()), 3);
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Segunda', price: 150000 });
      // The mailbox brings the events afterwards: recorded, and the row keeps the snapshot's newer clocks.
      // (the second one came with the snapshot).
      expect(await here.applyRemote(thereId, events, 3)).toEqual({ applied: 1, skipped: 1, conflicts: [], quarantined: 0 });
      expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ description: 'Segunda', price: 150000 });
      expect(await clocksOf(a, 'product', p.id)).toEqual(await clocksOf(b, 'product', p.id));
      expect(await syncedRow(a, 'product', p.id)).toEqual(await syncedRow(b, 'product', p.id));
    });
  });

  describe('divergence digest (live sync)', () => {
    const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    const EMPTY = sha256('');
    const hlcOfCode = async (m: MemoryDb, code: string) =>
      (await m.db.query<{ sync_hlc: string }>('select sync_hlc from product where code = $1', [code]))[0].sync_hlc;
    /** The register's own events not handed out yet, then marked as pushed. */
    const fresh = async (repo: SyncRepo): Promise<SyncEvent[]> => {
      const page = await repo.pending(10_000);
      if (!page) return [];
      await repo.markPushed((await repo.state())!.registerId, page.toSeq);
      return page.events;
    };
    /** Hands each register's own new events to the other until neither has any left (the mailbox, both ways). */
    async function exchange(p: Awaited<ReturnType<typeof pair>>) {
      for (;;) {
        const ours = await fresh(p.here);
        const theirs = await fresh(p.there);
        if (ours.length === 0 && theirs.length === 0) return;
        expect((await p.there.applyRemote(p.hereId, ours, 4)).conflicts).toEqual([]);
        expect((await p.here.applyRemote(p.thereId, theirs, 3)).conflicts).toEqual([]);
      }
    }
    const client = (docTipo: number, docNro: string, razonSocial: string, isDefault = false) => ({
      docTipo, docNro, razonSocial, condicionIvaReceptorId: docTipo === 80 ? 1 : 5, domicilio: null, email: null, isDefault,
    });
    /** An authorized invoice of this register (punto de venta `ptoVta`, number `nro`) in `environment`. */
    async function authorized(m: MemoryDb, ptoVta: number, nro: number, environment: PendingInvoice['environment'] = 'demo') {
      const invoices = new InvoiceRepo(m.db);
      const inv = await invoices.insertPending({ ...invoice, ptoVta, environment });
      await invoices.setNumber(inv.id, nro);
      await invoices.markAuthorized(inv.id, AUTHORIZED);
      return inv;
    }

    it('digest is equal on two registers after they converge, including a product merged by code under different ids', async () => {
      // Before sync: each register created product M-1 and the client with CUIT 30700000016 on its own (two ids each),
      // and has its own default client.
      await new ProductRepo(a.db).upsert({ ...product, code: 'M-1', description: 'Local' });
      await new ProductRepo(b.db).upsert({ ...product, code: 'M-1', description: 'Remoto', price: 99000 });
      for (const m of [a, b]) {
        await new ClientRepo(m.db).upsert(client(99, '0', 'Consumidor final', true));
        await new ClientRepo(m.db).upsert(client(80, '30700000016', m === a ? 'Ferretería' : 'Ferretería Los Andes S.A.'));
      }
      const p = await pair();
      await new ProductRepo(a.db).upsert({ ...product, code: 'A-1' });
      await new ClientRepo(b.db).upsert(client(99, '0', 'Juan sin documento'));
      await authorized(a, 3, 1);
      await authorized(b, 4, 1);
      expect(await p.here.digest()).not.toEqual(await p.there.digest());

      await exchange(p);

      expect(await p.here.have()).toEqual(await p.there.have());
      const [ours, theirs] = await Promise.all([p.here.digest(), p.there.digest()]);
      expect(ours).toEqual(theirs);
      expect(Object.keys(ours).sort()).toEqual(['client', 'invoice', 'product']);
      for (const hash of Object.values(ours)) {
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        expect(hash).not.toBe(EMPTY);
      }
      // Merged by their natural keys: the same code and document under different local ids on each register.
      const ids = async (m: MemoryDb, sql: string) => (await m.db.query<{ id: string }>(sql)).map((r) => r.id);
      expect(await ids(a, `select id from product where code = 'M-1'`)).not.toEqual(await ids(b, `select id from product where code = 'M-1'`));
      expect(await ids(a, 'select id from client where doc_tipo = 80')).not.toEqual(await ids(b, 'select id from client where doc_tipo = 80'));
    });

    it("digest differs when a row's clock changes behind the trigger's back (applying on)", async () => {
      const p = await pair();
      const shared = await new ProductRepo(a.db).upsert(product);
      await new ClientRepo(a.db).upsert(client(80, '30700000016', 'Ferretería'));
      await exchange(p);
      const before = await p.there.digest();
      expect(await p.here.digest()).toEqual(before);
      const old = await hlcOf(b, 'product', shared.id);

      // A partial restore brings back an older version of the row on B: no event is logged, the coverage stays.
      await b.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        await tx.query(`update product set description = 'Versión vieja', sync_hlc = $2 where id = $1`, [
          shared.id,
          `${String(Date.now() - 86_400_000).padStart(15, '0')}.000000.${p.thereId}`,
        ]);
      });

      expect(await fresh(p.there)).toEqual([]);
      expect(await p.here.have()).toEqual(await p.there.have());
      const after = await p.there.digest();
      expect(after.product).not.toBe(before.product);
      expect({ client: after.client, invoice: after.invoice }).toEqual({ client: before.client, invoice: before.invoice });
      expect(await p.here.digest()).toEqual(before);
      expect(old).not.toBe(await hlcOf(b, 'product', shared.id));
    });

    it('digest joins the lines in collate "C" order', async () => {
      const repo = new SyncRepo(a.db);
      await new ProductRepo(a.db).upsert({ ...product, code: 'z-0' });
      // Sync off: no row carries a clock yet, and every table is the hash of ''.
      expect(await repo.digest()).toEqual({ product: EMPTY, client: EMPTY, invoice: EMPTY });

      await repo.enable('Caja 1', 3, 'demo');
      // A database whose collation sorts as people do (ICU "unicode": a1 before B2), unlike PGlite's default "C".
      await a.db.exec('alter table product alter column code type text collate "unicode"');
      await new ProductRepo(a.db).upsert({ ...product, code: 'a1' });
      await new ProductRepo(a.db).upsert({ ...product, code: 'B2' });
      // In "C" order an uppercase letter sorts before every lowercase one (B2 before a1), whatever the collation says.
      const lines = await Promise.all(['B2', 'a1', 'z-0'].map(async (code) => `${code}|${await hlcOfCode(a, code)}`));
      expect((await repo.digest()).product).toBe(sha256(lines.join('\n')));
      expect(await repo.digest()).toMatchObject({ client: EMPTY, invoice: EMPTY });
    });

    it('digest leaves out rows whose clock is not a valid HLC, as snapshots and turning sync on do', async () => {
      const repo = new SyncRepo(a.db);
      await repo.enable('Caja 1', 3, 'demo');
      const good = await new ProductRepo(a.db).upsert({ ...product, code: 'G-1' });
      const bad = await new ProductRepo(a.db).upsert({ ...product, code: 'X-1' });
      const juan = await new ClientRepo(a.db).upsert(client(99, '0', 'Juan sin documento'));
      const inv = await authorized(a, 3, 1);
      await a.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        await tx.query(`update product set sync_hlc = 'no-es-un-reloj' where id = $1`, [bad.id]);
        await tx.query(`update client set sync_hlc = '' where id = $1`, [juan.id]);
        await tx.query(`update invoice set sync_hlc = '000000000000001.000000' where id = $1`, [inv.id]);
      });
      expect(await repo.digest()).toEqual({ product: sha256(`G-1|${await hlcOf(a, 'product', good.id)}`), client: EMPTY, invoice: EMPTY });
    });

    it('digest keys clients by document (by id when doc_tipo is 99, never the default client) and invoices by id: own and copies of the sync environment', async () => {
      const p = await pair();
      const local = await new ClientRepo(a.db).upsert(client(99, '0', 'Consumidor final', true));
      const juan = await new ClientRepo(a.db).upsert(client(99, '0', 'Juan sin documento'));
      const ferreteria = await new ClientRepo(a.db).upsert(client(80, '30700000016', 'Ferretería'));
      const ownInvoice = await authorized(a, 3, 1);
      const theirInvoice = await authorized(b, 4, 1);
      await exchange(p);
      // Left over from an earlier sync in another environment: an own invoice with its clock, and a copy.
      const stale = await authorized(a, 3, 2, 'homo');
      const staleCopy = await authorized(a, 9, 1, 'homo');
      const clock = await hlcOf(a, 'invoice', ownInvoice.id);
      await a.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        // The default client is this register's own, even carrying a clock.
        await tx.query(`update client set sync_hlc = $2 where id = $1`, [local.id, clock]);
        await tx.query(`update invoice set sync_hlc = $2 where id = $1`, [stale.id, clock]);
        await tx.query(`update invoice set sync_hlc = $2, synced_from = $3 where id = $1`, [staleCopy.id, clock, crypto.randomUUID()]);
      });

      const clientLines = [`80:30700000016|${await hlcOf(a, 'client', ferreteria.id)}`, `${juan.id}|${await hlcOf(a, 'client', juan.id)}`];
      const invoiceLines = [
        `${ownInvoice.id}|${await hlcOf(a, 'invoice', ownInvoice.id)}`,
        `${theirInvoice.id}|${await hlcOf(a, 'invoice', theirInvoice.id)}`,
      ];
      const C = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
      expect(await p.here.digest()).toMatchObject({
        client: sha256(clientLines.sort(C).join('\n')),
        invoice: sha256(invoiceLines.sort(C).join('\n')),
      });
      expect(await p.there.digest()).toEqual(await p.here.digest());
    });
  });

  describe('signatures (migration 5)', () => {
    const [CAJA_1, CAJA_2, CAJA_3, CAJA_4] = TEST_IDS;
    const invoices = (m: MemoryDb) => new InvoiceRepo(m.db);
    const bySeq = (events: SyncEvent[], id: string) => events.filter((e) => e.entityId === id);
    /** `e` as register `author` would write it later, with `change` in its payload. */
    const forged = (e: SyncEvent, author: string, seq: number, change: Record<string, unknown>): SyncEvent => ({
      ...e,
      seq,
      hlc: `${String(Date.now() + 60_000).padStart(15, '0')}.000000.${author}`,
      payload: { ...e.payload, ...change },
    });

    it("keeps the other registers' proofs, which hold through jsonb and back, and none for its own events", async () => {
      const { here, there, thereId } = await pair();
      await new ProductRepo(b.db).upsert({ ...product, description: 'Ñandú «50%» \\ "x"', price: 150000 });
      await authorizedInvoice(b);
      const signed = await signEvents(await testIdentity(thereId), await own(b));
      expect(await here.applyRemote(thereId, JSON.parse(JSON.stringify(signed)) as SyncEvent[], 3)).toMatchObject({ applied: signed.length, conflicts: [] });
      const relayed = await here.eventsFrom(thereId, 0, 100);
      expect(relayed).toEqual(signed);
      expect(await verifyEvents(thereId, JSON.parse(JSON.stringify(relayed)) as SyncEvent[])).toBe(true);
      expect((await there.eventsFrom(thereId, 0, 100)).every((e) => e.sig === undefined)).toBe(true);
    });

    it("only an invoice's own register may change it; a refused change stays refused after a restore and out of snapshots", async () => {
      const { here, thereId } = await pair();
      const inv = await authorizedInvoice(b);
      const theirs = await own(b);
      await here.applyRemote(thereId, theirs, 3);
      const real = bySeq(theirs, inv.id).at(-1)!;
      const attack = await here.applyRemote(CAJA_3, [forged(real, CAJA_3, 1, { total: 1 })], 3);
      expect(attack).toEqual({
        applied: 0, skipped: 0, quarantined: 0,
        conflicts: [{ registerId: CAJA_3, seq: 1, kind: 'invoice', entityId: inv.id, reason: 'not_owner' }],
      });
      const before = await syncedRow(a, 'invoice', inv.id);
      expect(before).toMatchObject({ total: 50550 });
      expect((await invoices(a).get(inv.id))?.syncedFrom).toBe(thereId);
      expect((await here.snapshot()).rows.map((r) => r.registerId)).not.toContain(CAJA_3);

      // A backup from before the invoice: replaying the log brings back the real one.
      await a.db.save((tx) => tx.query(`alter table invoice disable trigger invoice_no_delete`));
      await a.db.save((tx) => tx.query('delete from invoice where id = $1', [inv.id]));
      await a.db.save((tx) => tx.query(`alter table invoice enable trigger invoice_no_delete`));
      await here.reapplyAfterRestore();
      expect(await syncedRow(a, 'invoice', inv.id)).toEqual(before);
      expect((await invoices(a).get(inv.id))?.syncedFrom).toBe(thereId);
      // Its own register still changes it.
      const later = forged(real, thereId, theirs.at(-1)!.seq + 1, { receiver_name: 'Corregido' });
      expect((await here.applyRemote(thereId, [later], 3)).conflicts).toEqual([]);
      expect(await invoices(a).get(inv.id)).toMatchObject({ receiverName: 'Corregido' });
    });

    it("this register's own invoices are changed by no one, in this AFIP environment or another", async () => {
      const { here } = await pair();
      const mine = await invoices(a).insertPending({ ...invoice, ptoVta: 3 });
      const elsewhere = await invoices(a).insertPending({ ...invoice, ptoVta: 3, environment: 'homo' });
      for (const [i, inv] of [mine, elsewhere].entries()) {
        const row = (await syncedRow(a, 'invoice', inv.id))!;
        const e: SyncEvent = { seq: 0, hlc: '', kind: 'invoice', entityId: inv.id, payload: row };
        const r = await here.applyRemote(CAJA_3, [forged(e, CAJA_3, i + 1, { pto_vta: 9, environment: 'demo', total: 1 })], 3);
        expect(r.conflicts.map((c) => c.reason)).toEqual(['not_owner']);
        expect(await syncedRow(a, 'invoice', inv.id)).toEqual(row);
        expect((await invoices(a).get(inv.id))?.syncedFrom).toBeNull();
      }
    });

    it("an invoice that came in another device's backup goes to its register, at the clock it already has", async () => {
      const { here, thereId } = await pair();
      const inv = await authorizedInvoice(b);
      const events = await own(b);
      const real = bySeq(events, inv.id).at(-1)!;
      // The backup's row: the other register's own invoice, so without synced_from.
      await here.applyRemote(thereId, events, 3);
      await a.db.save(async (tx) => {
        await tx.query("select set_config('facturador.applying', 'on', true)");
        await tx.query('update invoice set synced_from = null where id = $1', [inv.id]);
      });
      expect(await hlcOf(a, 'invoice', inv.id)).toBe(real.hlc);
      expect((await here.reapplyAfterRestore())?.conflicts).toEqual([]);
      expect((await invoices(a).get(inv.id))?.syncedFrom).toBe(thereId);
    });

    it('a register that proved it replaces another takes its invoices over; one that did not, never', async () => {
      const { here, there, thereId } = await pair();
      const inv = await authorizedInvoice(b);
      await here.applyRemote(thereId, await own(b), 3);
      await there.disable();
      const replaces = await handovers([await testIdentity(thereId)], CAJA_4);
      await there.enable('Caja 2', 4, 'demo', { registerId: CAJA_4, replaces });
      const events = await signEvents(await testIdentity(CAJA_4), await own(b));
      expect(await verifyEvents(CAJA_4, events)).toBe(true);

      // The invoice before the announcement that replaces its owner: refused.
      const alone = bySeq(events, inv.id).at(-1)!;
      expect((await here.applyRemote(CAJA_3, [{ ...alone, seq: 1 }], 3)).conflicts.map((c) => c.reason)).toEqual(['not_owner']);
      expect((await here.applyRemote(CAJA_4, events, 3)).conflicts).toEqual([]);
      expect((await invoices(a).get(inv.id))?.syncedFrom).toBe(CAJA_4);
      expect((await here.registers()).map((r) => r.registerId)).toEqual([CAJA_1, CAJA_4]);
      // The snapshot carries the new owner's event, and a restore keeps it the owner.
      expect((await here.snapshot()).rows.filter((r) => r.event.kind === 'invoice').map((r) => r.registerId)).toEqual([CAJA_4]);
      expect((await here.reapplyAfterRestore())?.conflicts).toEqual([]);
      expect((await invoices(a).get(inv.id))?.syncedFrom).toBe(CAJA_4);
    });

    it('reissue: a register from before signatures keeps its group, name, punto de venta and data under an id that signs', async () => {
      const here = new SyncRepo(a.db);
      const old = (await here.enable('Caja 1', 3, 'demo')).registerId;
      expect(isSignedId(old)).toBe(false);
      const p = await new ProductRepo(a.db).upsert(product);
      const inv = await authorizedInvoice(a);
      const clocks = [await hlcOf(a, 'product', p.id), await hlcOf(a, 'invoice', inv.id)];
      await here.markPushed(old, 2);
      // The other register knew it by that id, and holds a copy of the invoice.
      const there = new SyncRepo(b.db);
      await there.enable('Caja 2', 5, 'demo', { registerId: CAJA_2 });
      await there.applyRemote(old, await here.eventsFrom(old, 0, 100), 5);
      expect((await invoices(b).get(inv.id))?.syncedFrom).toBe(old);

      expect(await here.reissue({ registerId: CAJA_1, replaces: [] }, CAJA_3)).toBeNull();
      const state = await here.reissue({ registerId: CAJA_1, replaces: [] }, old);
      expect(state).toEqual({ registerId: CAJA_1, registerName: 'Caja 1', lastPushedSeq: 0, pullCursor: null, lastSyncAt: null, resyncNeeded: false });
      expect(await here.formerRegisterIds()).toEqual([old]);
      const events = await own(a);
      expect(events.map((e) => [e.seq, e.kind])).toEqual([[1, 'register'], [2, 'product'], [3, 'invoice']]);
      expect(events[0].payload).toEqual({ name: 'Caja 1', puntoVenta: 3 });
      expect(events.slice(1).map((e) => e.hlc)).toEqual(clocks);
      expect(await here.reissue({ registerId: CAJA_4, replaces: [] }, old)).toBeNull();

      // The other register: no conflict, and the invoice is the new id's from now on.
      expect((await there.applyRemote(CAJA_1, events, 5)).conflicts).toEqual([]);
      expect((await invoices(b).get(inv.id))?.syncedFrom).toBe(CAJA_1);
      expect((await there.applyRemote(CAJA_3, [forged(events[2], CAJA_3, 1, { total: 1 })], 5)).conflicts.map((c) => c.reason)).toEqual(['not_owner']);
    });

    it('a copy from before signatures counts neither in the digest nor in snapshots until its device signs it again', async () => {
      const { here, there, hereId } = await pair();
      const old = '6f1c1b8e-0000-4000-8000-000000000009';
      const inv = await authorizedInvoice(b);
      const event = bySeq(await own(b), inv.id).at(-1)!;
      const before = await here.digest();
      await here.applyRemote(old, [{ ...event, seq: 1 }], 3);
      expect((await invoices(a).get(inv.id))?.syncedFrom).toBe(old);
      expect(await here.digest()).toEqual(before);
      expect((await there.digest()).invoice).not.toBe(before.invoice);
      await here.applyRemote(CAJA_2, await own(b), 3);
      await there.applyRemote(hereId, await own(a), 4);
      expect(await here.digest()).toEqual(await there.digest());
    });
  });
});
