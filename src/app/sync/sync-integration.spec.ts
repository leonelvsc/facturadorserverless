import { MemoryDb, openMemoryDb } from '../data/memory-db.spec-util';
import type { PendingInvoice, ProductInput } from '../data/models';
import { CajaRepo } from '../data/repos/caja-repo';
import { InvoiceRepo } from '../data/repos/invoice-repo';
import { ProductRepo } from '../data/repos/product-repo';
import { SyncRepo } from '../data/repos/sync-repo';
import { exportDatabaseSql, restoreDatabaseSql } from '../features/backup/sql-export';
import { registerLabel } from '../features/history/register-label';
import { MemoryMailbox } from './memory-mailbox';
import { handovers } from './register-identity';
import { generateGroupKey } from './sync-crypto';
import { type SyncKeys, deriveSyncKeys } from './sync-keys';
import { type CycleTarget, syncCycle } from './sync-service';
import { TEST_IDS, testIdentity } from './test-registers.spec-util';

const CUIT = '20111111112';
const DAY = '2026-12-06';

const product: ProductInput = {
  code: 'S-1',
  barcode: null,
  description: 'Yerba compartida',
  price: 485000,
  iva: { kind: 'gravado', ivaId: 5 },
  category: null,
};

const invoice = (ptoVta: number): PendingInvoice => ({
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta,
  cbteFch: DAY,
  environment: 'homo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: { total: 121000, neto: 100000, iva: 21000, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 100000, importe: 21000 }] },
  associatedInvoiceId: null,
});

/** Two registers of one business ("Caja 1", punto de venta 3, and "Caja 2", 4) sharing one mailbox and one group key. */
describe('sync between two registers (integration)', () => {
  let a: MemoryDb;
  let b: MemoryDb;
  let mailbox: MemoryMailbox;
  let keys: SyncKeys;
  let repoA: SyncRepo;
  let repoB: SyncRepo;
  /** How many of TEST_IDS were used in this test. */
  let used: number;
  /** Turns sync on with the next key, as SyncService does: the keys of the ids this device used before hand over to it. */
  const enable = async (repo: SyncRepo, name: string, puntoVenta: number) => {
    const registerId = TEST_IDS[used++];
    const former = await Promise.all((await repo.formerRegisterIds()).map(testIdentity));
    return repo.enable(name, puntoVenta, 'homo', { registerId, replaces: await handovers(former, registerId) });
  };
  const targetOf = async (repo: SyncRepo, puntoVenta: number): Promise<CycleTarget> => ({
    env: 'homo', cuit: CUIT, puntoVenta, keys, identity: await testIdentity((await repo.state())!.registerId),
  });
  /** The bundle ids each register handled, kept between its cycles as SyncService keeps them (overlap re-reads them). */
  let seenA: Set<string>;
  let seenB: Set<string>;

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
    mailbox = new MemoryMailbox();
    keys = await deriveSyncKeys(await generateGroupKey());
    used = 0;
    repoA = new SyncRepo(a.db);
    repoB = new SyncRepo(b.db);
    await enable(repoA, 'Caja 1', 3);
    await enable(repoB, 'Caja 2', 4);
    seenA = new Set();
    seenB = new Set();
  });

  const cycleA = async () => syncCycle(repoA, mailbox, await targetOf(repoA, 3), { seen: seenA });
  const cycleB = async () => syncCycle(repoB, mailbox, await targetOf(repoB, 4), { seen: seenB });
  const productsOf = (m: MemoryDb) =>
    m.db.query('select id, code, description, price, sync_hlc from product order by code');
  const logSize = async (m: MemoryDb) =>
    (await m.db.query<{ n: number }>('select count(*)::int as n from sync_event'))[0].n;

  async function authorize(m: MemoryDb, ptoVta: number, nro: number) {
    const repo = new InvoiceRepo(m.db);
    const inv = await repo.insertPending(invoice(ptoVta));
    await repo.setNumber(inv.id, nro);
    await repo.markAuthorized(inv.id, { cae: '76123456789012', caeVto: '2026-12-16', observations: [], qrUrl: null });
    return inv;
  }

  it('a product created on A appears on B after A then B sync', async () => {
    const p = await new ProductRepo(a.db).upsert(product);
    expect(await new ProductRepo(b.db).get(p.id)).toBeNull();

    const pushed = await cycleA();
    expect(pushed.pushed).toBeGreaterThan(0);
    const pulled = await cycleB();
    expect(pulled.conflicts).toEqual([]);

    expect(await new ProductRepo(b.db).get(p.id)).toMatchObject({ code: 'S-1', description: 'Yerba compartida', price: 485000 });
    expect((await repoB.registers()).map((r) => [r.name, r.puntoVenta, r.self])).toEqual([
      ['Caja 2', 4, true],
      ['Caja 1', 3, false],
    ]);
  });

  it("B's authorized invoice (pto_vta 4) appears in A's list and not in A's caja", async () => {
    const mine = await authorize(a, 3, 1);
    const theirs = await authorize(b, 4, 1);

    await cycleB();
    await cycleA();

    const list = await new InvoiceRepo(a.db).list();
    expect(list.map((i) => i.id).sort()).toEqual([mine.id, theirs.id].sort());
    expect(list.find((i) => i.id === theirs.id)).toMatchObject({ ptoVta: 4, nro: 1, status: 'authorized', saleId: null });
    expect(list.find((i) => i.id === mine.id)?.syncedFrom).toBeNull();
    expect(list.find((i) => i.id === theirs.id)?.syncedFrom).toBe((await repoB.state())!.registerId);
    const caja = await new CajaRepo(a.db).open('homo');
    expect(caja.totals.count).toBe(1);
    expect(caja.totals.total).toBe(121000);
  });

  it('editing the same product on both keeps the later hlc on both after two rounds', async () => {
    const p = await new ProductRepo(a.db).upsert(product);
    await cycleA();
    await cycleB();

    await new ProductRepo(a.db).upsert({ ...product, id: p.id, price: 500000 });
    // B's clock runs ahead, so its edit is the later one whatever the wall clock does in between.
    await b.db.save((tx) => tx.query('update sync_state set hlc_ms = $1, hlc_counter = 0', [Date.now() + 60_000]));
    await new ProductRepo(b.db).upsert({ ...product, id: p.id, price: 600000 });

    for (let round = 0; round < 2; round++) {
      await cycleA();
      await cycleB();
    }

    const [rowA] = await a.db.query<{ price: string; sync_hlc: string }>('select price, sync_hlc from product where id = $1', [p.id]);
    const [rowB] = await b.db.query<{ price: string; sync_hlc: string }>('select price, sync_hlc from product where id = $1', [p.id]);
    expect(Number(rowA.price)).toBe(6000);
    expect(rowA).toEqual(rowB);
    expect(rowB.sync_hlc.endsWith((await repoB.state())!.registerId)).toBe(true);
  });

  it('running a cycle twice changes nothing', async () => {
    await new ProductRepo(a.db).upsert(product);
    await new ProductRepo(b.db).upsert({ ...product, code: 'S-2', description: 'Café compartido' });
    await authorize(b, 4, 1);
    await cycleA();
    await cycleB();
    await cycleA();

    const before = {
      a: await productsOf(a),
      b: await productsOf(b),
      invoicesA: await new InvoiceRepo(a.db).list(),
      logA: await logSize(a),
      logB: await logSize(b),
      mailbox: (await mailbox.pull(null, 100)).bundles.length,
    };
    expect(before.a).toEqual(before.b);

    for (const again of [await cycleA(), await cycleB()]) {
      expect(again).toEqual({ pushed: 0, applied: 0, skipped: 0, conflicts: [], undecryptable: 0, quarantined: 0, unsigned: 0 });
    }
    expect({
      a: await productsOf(a),
      b: await productsOf(b),
      invoicesA: await new InvoiceRepo(a.db).list(),
      logA: await logSize(a),
      logB: await logSize(b),
      mailbox: (await mailbox.pull(null, 100)).bundles.length,
    }).toEqual(before);
  });

  it("an event from a clock 11 minutes ahead waits, counted in the cycle's quarantined, and a later cycle applies it", async () => {
    await cycleA();
    await b.db.save((tx) => tx.query('update sync_state set hlc_ms = $1, hlc_counter = 0', [Date.now() + 11 * 60_000]));
    const p = await new ProductRepo(b.db).upsert(product);
    await cycleB();

    expect(await cycleA()).toMatchObject({ applied: 1, conflicts: [], quarantined: 1 });
    expect(await new ProductRepo(a.db).get(p.id)).toBeNull();
    expect(await repoA.clockAheadRegisters()).toEqual([(await repoB.state())!.registerId]);

    const later = await syncCycle(repoA, mailbox, await targetOf(repoA, 3), { now: () => new Date(Date.now() + 2 * 60_000), seen: seenA });
    expect(later).toMatchObject({ applied: 1, conflicts: [], quarantined: 0 });
    expect(await new ProductRepo(a.db).get(p.id)).toMatchObject({ code: 'S-1' });
    expect(await repoA.clockAheadRegisters()).toEqual([]);
  });

  describe("A turns sync off and joins the group again with B's code", () => {
    const listed = async (repo: SyncRepo) => (await repo.registers()).map((r) => [r.registerId, r.name, r.puntoVenta, r.self]);
    /** What the "Cajas" warning looks for: a punto de venta announced by more than one register. */
    const sharedPuntoVenta = async (repo: SyncRepo) => {
      const pvs = (await repo.registers()).map((r) => r.puntoVenta);
      return pvs.filter((pv, i) => pvs.indexOf(pv) !== i);
    };
    const backupOf = (m: MemoryDb) => exportDatabaseSql(m.db, { workspace: 'real', createdAt: new Date('2026-12-06T10:00:00.000Z') });

    it("one register named like A on both, no conflicts from A's old bundles, A's invoices stay own, B gets A's later writes", async () => {
      const early = await authorize(a, 2, 1); // issued under an earlier punto de venta
      const mine = await authorize(a, 3, 1);
      await cycleA();
      await cycleB();
      const bId = (await repoB.state())!.registerId;
      const backup = await backupOf(a);

      await repoA.disable();
      const newA = (await enable(repoA, 'Caja 1', 3)).registerId;
      const conflicts = [...(await cycleA()).conflicts, ...(await cycleB()).conflicts, ...(await cycleA()).conflicts];
      expect(conflicts).toEqual([]);

      const onA = [
        [newA, 'Caja 1', 3, true],
        [bId, 'Caja 2', 4, false],
      ];
      const onB = [
        [bId, 'Caja 2', 4, true],
        [newA, 'Caja 1', 3, false],
      ];
      expect(await listed(repoA)).toEqual(onA);
      expect(await listed(repoB)).toEqual(onB);
      expect([await sharedPuntoVenta(repoA), await sharedPuntoVenta(repoB)]).toEqual([[], []]);
      const ownOnA = async () =>
        (await new InvoiceRepo(a.db).list({ own: true })).map((i) => i.id).filter((id) => id === early.id || id === mine.id).sort();
      expect(await ownOnA()).toEqual([early.id, mine.id].sort());

      // A restore with sync on (a backup from before turning off) changes none of that.
      await restoreDatabaseSql(a.db, backup, { workspace: 'real' });
      expect((await cycleA()).conflicts).toEqual([]);
      expect(await ownOnA()).toEqual([early.id, mine.id].sort());
      expect(await listed(repoA)).toEqual(onA);

      // A's later writes reach B. A's invoices stay copies there, named after the register announcing their punto de venta.
      const p = await new ProductRepo(a.db).upsert(product);
      await cycleA();
      expect((await cycleB()).conflicts).toEqual([]);
      expect(await new ProductRepo(b.db).get(p.id)).toMatchObject({ code: 'S-1' });
      const copies = await new InvoiceRepo(b.db).list({ own: false });
      expect(copies.map((i) => i.id).sort()).toEqual([early.id, mine.id].sort());
      expect(registerLabel(copies.find((i) => i.id === mine.id)!, await repoB.registers())).toBe('Caja 1');
      expect(await listed(repoB)).toEqual(onB);
    });

    it('a restored backup from before turning off does not make A forget the register id it had', async () => {
      const mine = await authorize(a, 3, 1);
      await cycleA();
      const backup = await backupOf(a);
      await repoA.disable();
      const newA = (await enable(repoA, 'Caja 1', 3)).registerId;

      await restoreDatabaseSql(a.db, backup, { workspace: 'real' });
      expect((await cycleA()).conflicts).toEqual([]);

      expect(await listed(repoA)).toEqual([[newA, 'Caja 1', 3, true]]);
      expect((await new InvoiceRepo(a.db).get(mine.id))?.syncedFrom).toBeNull();
    });

    it('a register that joins later lists A once', async () => {
      await cycleA();
      await repoA.disable();
      const newA = (await enable(repoA, 'Caja 1', 3)).registerId;
      await cycleA();
      const c = await openMemoryDb();
      try {
        const repoC = new SyncRepo(c.db);
        const cId = (await enable(repoC, 'Caja 3', 5)).registerId;
        const result = await syncCycle(repoC, mailbox, await targetOf(repoC, 5));
        expect(result.conflicts).toEqual([]);
        expect(await listed(repoC)).toEqual([
          [cId, 'Caja 3', 5, true],
          [newA, 'Caja 1', 3, false],
        ]);
      } finally {
        await c.close();
      }
    });
  });
});
