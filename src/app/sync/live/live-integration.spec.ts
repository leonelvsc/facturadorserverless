import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { SYNC_NOTIFY_CHANNEL } from '../../data/migrations';
import type { Company, PendingInvoice, ProductInput } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { ProductRepo } from '../../data/repos/product-repo';
import type { ApplyResult } from '../../data/repos/sync-apply';
import { SyncRepo } from '../../data/repos/sync-repo';
import { MemoryMailbox } from '../memory-mailbox';
import { generateGroupKey } from '../sync-crypto';
import { type SyncKeys, deriveSyncKeys } from '../sync-keys';
import { TEST_IDS, testIdentity } from '../test-registers.spec-util';
import { syncCycle } from '../sync-service';
import type { Mailbox } from '../sync-types';
import { HISTORY_EXPIRED, SyncTransportError } from '../transport-error';
import { FakeLinkNetwork } from './fake-link.spec-util';
import { advance, advanceUntilAsync, trackAsyncWork } from './live-clock.spec-util';
import { LiveMesh, type LiveLog } from './live-mesh';
import { repoLiveLog, repoResync } from './live-service';
import { readLiveStatus } from './live-status';
import { MemorySignalHub } from './memory-signals';

/**
 * Three registers of one business, each a migrated in-memory PGlite with a real SyncRepo, on one group key: their live
 * meshes talk over one MemorySignalHub and one FakeLinkNetwork, each logging through repoLiveLog (the LiveLog that
 * LiveService builds) and nudged by NOTIFY facturador_sync as LiveService wires it. The fake clock starts at the real
 * time (no setSystemTime): PGlite stamps events with it, and a receiver quarantines what is ahead of its own clock.
 */

const CUIT = '20111111112';
const MESH_UP_MS = 40_000;

const product: ProductInput = {
  code: 'L-1',
  barcode: null,
  description: 'Yerba en vivo',
  price: 485_000,
  iva: { kind: 'gravado', ivaId: 5 },
  category: null,
};

const invoice = (ptoVta: number): PendingInvoice => ({
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta,
  cbteFch: '2026-12-07',
  environment: 'homo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: { total: 121_000, neto: 100_000, iva: 21_000, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 100_000, importe: 21_000 }] },
  associatedInvoiceId: null,
});

interface Register {
  m: MemoryDb;
  repo: SyncRepo;
  id: string;
  name: string;
  pv: number;
  log: LiveLog;
  mesh: LiveMesh;
  applied: ApplyResult[];
  /** Resyncs this register finished (with the resync option). */
  resynced: () => number;
}

/** A mailbox over `box` that logs where each pull starts, and answers 410 cursor_expired while `expired()` holds. */
function loggedMailbox(box: MemoryMailbox, expired: () => boolean = () => false) {
  const pulls: { after: string | null; overlap: boolean }[] = [];
  const mailbox: Mailbox = {
    push: (b) => box.push(b),
    pull: async (after, limit, opts) => {
      pulls.push({ after, overlap: opts?.overlap === true });
      if (expired()) throw new SyncTransportError('cursor_expired', HISTORY_EXPIRED);
      return box.pull(after, limit, opts);
    },
  };
  return { mailbox, pulls };
}

describe('live sync between registers (integration)', () => {
  let dbs: MemoryDb[];
  let group: CryptoKey;
  let keys: SyncKeys;
  let hub: MemorySignalHub;
  let network: FakeLinkNetwork;
  let meshes: LiveMesh[];
  let unlisten: (() => Promise<void>)[];
  /** How many of TEST_IDS were used in this test. */
  let used: number;

  // Three initdb runs: well past the default hook timeout when the whole suite runs at once.
  beforeAll(async () => {
    dbs = await Promise.all([openMemoryDb(), openMemoryDb(), openMemoryDb()]);
  }, 60_000);
  afterAll(async () => {
    for (const m of dbs) await m.close();
  });
  beforeEach(async () => {
    for (const m of dbs) await m.reset();
    group = await generateGroupKey();
    keys = await deriveSyncKeys(group);
    vi.useFakeTimers();
    trackAsyncWork();
    hub = new MemorySignalHub();
    network = new FakeLinkNetwork();
    meshes = [];
    unlisten = [];
    used = 0;
  });
  afterEach(async () => {
    for (const mesh of meshes) mesh.stop();
    for (const off of unlisten) await off();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Turns sync on in `m` and builds its mesh; `wrap` may stand between the mesh and repoLiveLog. With `resync`, the mesh
   * resyncs as LiveService wires it (repoResync).
   */
  async function register(m: MemoryDb, name: string, pv: number, wrap?: (log: LiveLog) => LiveLog, resync = false): Promise<Register> {
    const repo = new SyncRepo(m.db);
    const identity = await testIdentity(TEST_IDS[used++]);
    const { registerId: id } = await repo.enable(name, pv, 'homo', { registerId: identity.id });
    const company = { cuit: CUIT, environment: 'homo', puntoVenta: pv } as Company;
    const base = repoLiveLog(repo, id);
    const log = wrap ? wrap(base) : base;
    const applied: ApplyResult[] = [];
    let resynced = 0;
    const mesh = new LiveMesh({
      identity,
      env: 'homo',
      cuit: CUIT,
      groupKey: group,
      keys,
      signals: hub.transport(),
      linkFactory: network.factory,
      log,
      status: () => readLiveStatus(m.db, company, name, pv, true),
      onChange: () => undefined,
      onApplied: (r) => applied.push(r),
      resync: resync
        ? repoResync(repo, id, { fromName: () => name, onApplied: (r) => applied.push(r), onDone: () => resynced++ })
        : undefined,
    });
    meshes.push(mesh);
    unlisten.push(await m.pg.listen(SYNC_NOTIFY_CHANNEL, () => mesh.localChange()));
    return { m, repo, id, name, pv, log, mesh, applied, resynced: () => resynced };
  }

  const cycle = (r: Register, mailbox: Mailbox) =>
    testIdentity(r.id).then((identity) => syncCycle(r.repo, mailbox, { env: 'homo', cuit: CUIT, puntoVenta: r.pv, keys, identity }));
  const productOn = (r: Register, id: string) => new ProductRepo(r.m.db).get(id);
  const eventsOf = async (r: Register, origin: string) =>
    (await r.m.db.query<{ n: number }>('select count(*)::int as n from sync_event where register_id = $1', [origin]))[0].n;

  async function authorize(m: MemoryDb, ptoVta: number, nro: number) {
    const repo = new InvoiceRepo(m.db);
    const inv = await repo.insertPending(invoice(ptoVta));
    await repo.setNumber(inv.id, nro);
    await repo.markAuthorized(inv.id, { cae: '76123456789012', caeVto: '2026-12-17', observations: [], qrUrl: null });
    return inv;
  }

  it('a product saved on A reaches B and C live, and the mailbox cycle afterwards skips it as already known', async () => {
    const a = await register(dbs[0], 'Caja 1', 3);
    const b = await register(dbs[1], 'Caja 2', 4);
    const c = await register(dbs[2], 'Caja 3', 5);
    for (const r of [a, b, c]) r.mesh.start();
    await advance(MESH_UP_MS);
    for (const r of [a, b, c]) expect(r.mesh.peers().filter((p) => p.direct)).toHaveLength(2);

    const p = await new ProductRepo(a.m.db).upsert(product);
    await advanceUntilAsync(async () => (await productOn(b, p.id)) !== null && (await productOn(c, p.id)) !== null, 10_000);
    for (const r of [b, c]) {
      expect(await productOn(r, p.id)).toMatchObject({ code: 'L-1', description: 'Yerba en vivo', price: 485_000 });
      expect((await r.repo.registers()).map((x) => x.name)).toEqual([r.name, ...['Caja 1', 'Caja 2', 'Caja 3'].filter((n) => n !== r.name)]);
      // Heard from A live: its last seen time is set.
      expect((await r.repo.registers()).find((x) => x.registerId === a.id)?.lastSeenAt).toEqual(expect.any(String));
    }

    // The mailbox afterwards: A pushes its log; B pulls it and finds every event already known.
    const mailbox = new MemoryMailbox();
    const pushed = await cycle(a, mailbox);
    expect(pushed.pushed).toBe(await eventsOf(a, a.id));
    const pulled = await cycle(b, mailbox);
    expect(pulled).toMatchObject({ applied: 0, skipped: pushed.pushed, conflicts: [], undecryptable: 0, quarantined: 0 });
  });

  it("with the A–C link missing, A's invoice reaches C through B as a copy with synced_from = A", async () => {
    const a = await register(dbs[0], 'Caja 1', 3);
    const b = await register(dbs[1], 'Caja 2', 4);
    const c = await register(dbs[2], 'Caja 3', 5);
    network.block(a.id, c.id);
    for (const r of [a, b, c]) r.mesh.start();
    await advance(MESH_UP_MS);
    expect(c.mesh.peers().filter((p) => p.direct).map((p) => p.registerId)).toEqual([b.id]);

    const inv = await authorize(a.m, 3, 1);
    await advanceUntilAsync(async () => (await new InvoiceRepo(c.m.db).get(inv.id)) !== null, 15_000);
    expect(await new InvoiceRepo(c.m.db).get(inv.id)).toMatchObject({
      ptoVta: 3,
      nro: 1,
      status: 'authorized',
      syncedFrom: a.id,
      saleId: null,
    });
    // Through B: every bundle of A's events that reached C came from B.
    const toC = network.sent.filter((s) => s.to === c.id && (s.message as { type: string }).type === 'bundle');
    const ofA = toC.filter((s) => (s.message as { bundle: { registerId: string } }).bundle.registerId === a.id);
    expect(ofA.length).toBeGreaterThan(0);
    expect(ofA.every((s) => s.from === b.id)).toBe(true);
    expect(c.applied.some((r) => r.applied > 0)).toBe(true);
  });

  it('turning sync off on B while linked closes its links; a live apply in flight for the old register writes nothing', async () => {
    // A product logged on A before the link opens: A streams it (and its register event) to B on open.
    const a = await register(dbs[0], 'Caja 1', 3);
    const p = await new ProductRepo(a.m.db).upsert(product);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = false;
    const b = await register(dbs[1], 'Caja 2', 4, (log) => ({
      ...log,
      apply: async (origin, events) => {
        entered = true;
        await gate;
        return log.apply(origin, events);
      },
    }));
    const oldLog = b.log;
    a.mesh.start();
    b.mesh.start();
    await advanceUntilAsync(async () => entered, MESH_UP_MS + 5_000);

    // Sync off on B (what LiveService then does: stop its mesh), then on again as another register.
    await b.repo.disable();
    b.mesh.stop();
    expect(network.links().filter((l) => l.selfId === b.id).every((l) => l.state === 'closed')).toBe(true);
    await advance(2_000);
    expect(a.mesh.peers().find((x) => x.registerId === b.id)?.direct).toBe(false);
    const again = await b.repo.enable('Caja 2', 4, 'homo');
    expect(again.registerId).not.toBe(b.id);

    // The apply in flight ends now, for the old register: nothing reaches the new one. Nor does the old log's markSeen.
    release();
    await advance(2_000);
    await oldLog.markSeen(a.id, new Date());
    expect(await eventsOf(b, a.id)).toBe(0);
    expect(await productOn(b, p.id)).toBeNull();
    expect(await b.repo.registers()).toEqual([expect.objectContaining({ registerId: again.registerId, self: true, lastSeenAt: null })]);
    expect(await b.repo.have()).toEqual({ [again.registerId]: expect.any(Number) });
    expect(await b.m.db.query('select * from sync_quarantine')).toEqual([]);
    expect(b.applied).toEqual([]);
  });

  it('a register whose mailbox history expired gets a resync from a connected register', async () => {
    const box = new MemoryMailbox();
    const a = await register(dbs[0], 'Caja 1', 3, undefined, true);
    // B's live applies wait until its resync is done: what B has by then came from the snapshot.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await register(dbs[1], 'Caja 2', 4, (log) => ({ ...log, apply: async (origin, events) => (await gate, log.apply(origin, events)) }), true);

    // A's product (edited) and invoice go to the mailbox; B's history there has expired (410 on its pull).
    const p = await new ProductRepo(a.m.db).upsert(product);
    await new ProductRepo(a.m.db).upsert({ ...product, id: p.id, description: 'Yerba editada' });
    const inv = await authorize(a.m, 3, 1);
    const aBox = loggedMailbox(box);
    await cycle(a, aBox.mailbox);
    const expiredBox = loggedMailbox(box, () => true);
    expect(await cycle(b, expiredBox.mailbox)).toMatchObject({ pushed: 1, applied: 0 });
    expect(expiredBox.pulls).toEqual([{ after: null, overlap: false }]);
    expect((await b.repo.state())?.resyncNeeded).toBe(true);
    // A pulls B's announcement: its cursor moves past it.
    await cycle(a, aBox.mailbox);
    const senderCursor = (await a.repo.state())!.pullCursor;
    expect(senderCursor).not.toBeNull();
    // B changes a product of its own, not sent yet.
    const q = await new ProductRepo(b.m.db).upsert({ ...product, code: 'B-1', description: 'Mate de la caja 2' });
    const pendingBefore = (await b.repo.pending(10_000))!;
    expect(pendingBefore.events.some((e) => e.entityId === q.id)).toBe(true);

    a.mesh.start();
    b.mesh.start();
    await advanceUntilAsync(async () => b.resynced() === 1, MESH_UP_MS + 10_000);
    // From the snapshot: A's rows (the invoice as a copy of A's), and of A's log its announcement and the events that
    // rebuild them, which it can pass on.
    expect(await productOn(b, p.id)).toMatchObject({ code: 'L-1', description: 'Yerba editada', price: 485_000 });
    expect(await new InvoiceRepo(b.m.db).get(inv.id)).toMatchObject({ ptoVta: 3, nro: 1, status: 'authorized', syncedFrom: a.id, saleId: null });
    const brought = await b.m.db.query<{ kind: string; sig: string | null }>('select kind, sig from sync_event where register_id = $1 order by kind', [a.id]);
    expect(brought.map((e) => e.kind)).toEqual(['invoice', 'product', 'register']);
    expect(brought.every((e) => e.sig !== null)).toBe(true);
    expect((await b.repo.registers()).map((r) => r.name)).toEqual(['Caja 2', 'Caja 1']);
    // Its history is complete again (Cajas' note goes), it pulls next from A's cursor, and its change is still pending.
    expect(await b.repo.state()).toMatchObject({ resyncNeeded: false, pullCursor: senderCursor, lastPushedSeq: pendingBefore.fromSeq - 1 });
    expect(await b.repo.pending(10_000)).toEqual(pendingBefore);
    expect((await b.repo.have())[a.id]).toBe(await eventsOf(a, a.id));
    expect(await productOn(b, q.id)).toMatchObject({ description: 'Mate de la caja 2' });

    // The live applies held back go through now, changing nothing the snapshot brought.
    release();
    await advance(2_000);
    expect(b.applied.flatMap((r) => r.conflicts)).toEqual([]);
    expect(await productOn(b, p.id)).toMatchObject({ description: 'Yerba editada' });

    // B's next cycle pushes its change and pulls from A's cursor (with the overlap), and A gets the change.
    const bBox = loggedMailbox(box);
    const next = await cycle(b, bBox.mailbox);
    expect(next.pushed).toBe(pendingBefore.events.length);
    expect(bBox.pulls[0]).toEqual({ after: senderCursor, overlap: true });
    expect(await b.repo.pendingCount()).toBe(0);
    await cycle(a, aBox.mailbox);
    expect(await productOn(a, q.id)).toMatchObject({ code: 'B-1', description: 'Mate de la caja 2' });
  });

  it('live bundles of an origin interleaved with snapshot chunks give the same rows as either order', async () => {
    // A writes; S has A's first events and edits other columns concurrently; R gets S's snapshot and A's events live.
    const a = await register(dbs[0], 'Caja 1', 3);
    const s = await register(dbs[1], 'Caja 2', 4);
    const fromA = new ProductRepo(a.m.db);
    const fromS = new ProductRepo(s.m.db);
    const p1 = await fromA.upsert(product);
    const p2 = await fromA.upsert({ ...product, code: 'L-2', description: 'Segundo' });
    const invoices = new InvoiceRepo(a.m.db);
    const inv = await invoices.insertPending(invoice(3));
    const early = await a.repo.eventsFrom(a.id, 0, 10_000);
    expect((await s.repo.applyRemote(a.id, early, 4)).conflicts).toEqual([]);
    await fromS.upsert({ ...product, id: p1.id, price: 500_000 });
    await fromS.upsert({ ...product, id: p2.id, code: 'L-2', description: 'Segundo de S' });
    const q = await fromS.upsert({ ...product, code: 'S-1', description: 'De S' });
    await fromA.upsert({ ...product, id: p1.id, description: 'De A' });
    await fromA.upsert({ ...product, id: p2.id, code: 'L-2', description: 'Segundo', price: 600_000 });
    await invoices.setNumber(inv.id, 1);
    await invoices.markAuthorized(inv.id, { cae: '76123456789012', caeVto: '2026-12-17', observations: [], qrUrl: null });

    const snap = await s.repo.snapshot();
    // Products first (two of them may share a creation time under the fake clock), then the invoice.
    expect(snap.rows.map((r) => r.event.entityId).slice(0, 3).sort()).toEqual([p1.id, p2.id, q.id].sort());
    expect(snap.rows.at(-1)?.event.entityId).toBe(inv.id);
    const events = await a.repo.eventsFrom(a.id, 0, 10_000);
    const split = early.length + 1;
    const bundles = [events.slice(0, split), events.slice(split)];
    const chunks = [snap.rows.slice(0, 2), snap.rows.slice(2)];
    expect(bundles[1].length).toBeGreaterThan(0);

    type Step = 'begin' | 'chunk0' | 'chunk1' | 'end' | 'bundle0' | 'bundle1';
    /** R's rows after it takes the steps in this order, on a fresh database. */
    const play = async (order: Step[]) => {
      await dbs[2].reset();
      const repo = new SyncRepo(dbs[2].db);
      const { registerId } = await repo.enable('Caja 3', 5, 'homo');
      const log = repoLiveLog(repo, registerId);
      const conflicts: unknown[] = [];
      const sink = repoResync(repo, registerId, { fromName: () => 'Caja 3', onApplied: (r) => conflicts.push(...r.conflicts), onDone: () => undefined }).sink();
      for (const step of order) {
        if (step === 'begin') {
          await sink.begin({ type: 'snapshot-begin', transfer: crypto.randomUUID(), from: s.id, fromName: 'Caja 2', vector: snap.vector, cursor: snap.cursor, rows: snap.rows.length, pairing: null });
          await sink.registers(snap.registerEvents);
        } else if (step === 'end') await sink.end();
        else if (step === 'chunk0' || step === 'chunk1') await sink.rows(chunks[Number(step.at(-1))]);
        else conflicts.push(...(await log.apply(a.id, bundles[Number(step.at(-1))])).conflicts);
      }
      expect(conflicts).toEqual([]);
      return {
        products: await dbs[2].db.query(
          `select id, to_jsonb(t) - '{sync_hlc,updated_at,tile_slot,search,sync_clocks}'::text[] as row, sync_clocks, sync_hlc from product t order by id`,
        ),
        invoices: await dbs[2].db.query(
          `select id, to_jsonb(t) - '{sync_hlc,updated_at,sale_id,synced_from,cierre_id}'::text[] as row, sync_hlc, synced_from from invoice t order by id`,
        ),
        coverage: (await repo.have())[a.id],
      };
    };

    const snapshotFirst = await play(['begin', 'chunk0', 'chunk1', 'end', 'bundle0', 'bundle1']);
    const eventsFirst = await play(['bundle0', 'bundle1', 'begin', 'chunk0', 'chunk1', 'end']);
    const interleaved = await play(['begin', 'chunk0', 'bundle0', 'chunk1', 'bundle1', 'end']);
    const reversed = await play(['bundle1', 'begin', 'chunk1', 'bundle0', 'chunk0', 'end']);
    for (const other of [eventsFirst, interleaved, reversed]) expect(other).toEqual(snapshotFirst);
    // Both concurrent edits of each product, the snapshot's own product, and the invoice as A authorized it.
    const byId = new Map(snapshotFirst.products.map((r) => [(r as { id: string }).id, (r as { row: Record<string, unknown> }).row]));
    expect(byId.get(p1.id)).toMatchObject({ description: 'De A', price: 5000 });
    expect(byId.get(p2.id)).toMatchObject({ description: 'Segundo de S', price: 6000 });
    expect(byId.get(q.id)).toMatchObject({ code: 'S-1' });
    expect(snapshotFirst.invoices).toEqual([expect.objectContaining({ id: inv.id, synced_from: a.id, row: expect.objectContaining({ status: 'authorized', nro: 1 }) })]);
    expect(snapshotFirst.coverage).toBe(events.length);
  });
});
