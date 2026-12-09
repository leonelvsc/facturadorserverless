import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import { KEY_STORE } from '../core/key-store-token';
import { WorkspaceService } from '../core/workspace';
import { KeyStore } from '../crypto/key-store';
import { Database } from '../data/database';
import { MemoryDb, openMemoryDb } from '../data/memory-db.spec-util';
import { ClientRepo } from '../data/repos/client-repo';
import { InvoiceRepo } from '../data/repos/invoice-repo';
import { ProductRepo } from '../data/repos/product-repo';
import { SyncRepo } from '../data/repos/sync-repo';
import { DEMO_COMPANY } from '../data/seed-demo';
import { APP_VERSION } from '../core/app-version';
import { DEMO_REGISTER_ID, DEMO_REGISTER_NAME, demoLiveStatus, demoIdentity, demoMailbox, demoRegisterEvents } from './demo-register';
import { parseLiveStatus } from './live/live-messages';
import { registerIdOf, verifyEvents } from './register-identity';
import { decryptBundle, generateGroupKey } from './sync-crypto';
import { bundleAadV2, deriveSyncKeys } from './sync-keys';
import type { SyncEvent } from './sync-types';
import { memoryKeys } from './tab-doubles.spec-util';
import { MAILBOX_SETTING, SYNC_CHANNEL, SYNC_KEY_STORE, SyncService, syncCycle } from './sync-service';
import { SettingsRepo } from '../data/repos/settings-repo';

/** The spec's local-only columns: a payload carries every other column of the row. */
const LOCAL_ONLY: Record<string, readonly string[]> = {
  product: ['sync_hlc', 'updated_at', 'tile_slot', 'search', 'sync_clocks'],
  client: ['sync_hlc', 'updated_at', 'search', 'is_default', 'sync_clocks'],
  invoice: ['sync_hlc', 'updated_at', 'sale_id', 'synced_from', 'cierre_id'],
};

describe('demo register (Caja 2 simulada)', () => {
  let mem: MemoryDb;
  let seq = 0;
  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  afterEach(() => vi.unstubAllGlobals());

  async function demo() {
    await mem.reset();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    TestBed.configureTestingModule({
      providers: [
        { provide: KEY_STORE, useValue: new KeyStore(`facturador-keys-demo-register-${++seq}`) },
        { provide: SYNC_KEY_STORE, useValue: memoryKeys() },
        { provide: SYNC_CHANNEL, useValue: () => null },
      ],
    });
    const db = TestBed.inject(Database);
    vi.spyOn(db, 'open').mockImplementation(async () => db.openWith(mem.db));
    await TestBed.inject(WorkspaceService).choose('demo');
    const sync = TestBed.inject(SyncService);
    TestBed.tick();
    return sync;
  }

  it('its events carry exactly the synced columns of each table', async () => {
    const events = demoRegisterEvents(4, new Date('2026-12-06T15:00:00.000Z'));
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.map((e) => e.kind)).toEqual(['register', 'product', 'product', 'client', 'invoice', 'invoice', 'invoice']);
    expect(events[0]).toMatchObject({ kind: 'register', entityId: DEMO_REGISTER_ID, payload: { name: DEMO_REGISTER_NAME, puntoVenta: 4 } });
    for (const table of ['product', 'client', 'invoice']) {
      const rows = await mem.db.query<{ c: string }>(
        `select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1`,
        [table],
      );
      const columns = rows.map((r) => r.c).filter((c) => !LOCAL_ONLY[table].includes(c)).sort();
      for (const e of events.filter((x) => x.kind === table)) {
        expect(Object.keys(e.payload).sort()).toEqual(columns);
        expect(e.payload['id']).toBe(e.entityId);
      }
    }
    expect(events.every((e) => e.hlc.endsWith(`.${DEMO_REGISTER_ID}`))).toBe(true);
    expect([...events.map((e) => e.hlc)].sort()).toEqual(events.map((e) => e.hlc));
  });

  it('turning sync on in the demo pulls Caja 2 (simulada) with its product, client and three authorized invoices', async () => {
    const sync = await demo();
    const products = new ProductRepo(mem.db);
    const te = (await products.search('7790009'))[0];
    expect(te.price).toBe(175000);

    await sync.turnOn('Caja 1');

    expect(sync.lastError()).toBeNull();
    expect(sync.conflicts()).toEqual([]);
    expect(await new SettingsRepo(mem.db).get(MAILBOX_SETTING)).toEqual({ env: 'demo', cuit: DEMO_COMPANY.cuit });
    expect(sync.registers().map((r) => [r.name, r.puntoVenta, r.self])).toEqual([
      ['Caja 1', DEMO_COMPANY.puntoVenta, true],
      [DEMO_REGISTER_NAME, DEMO_COMPANY.puntoVenta + 1, false],
    ]);
    // A new product, and an edit of a demo product (matched by code: this register keeps its id and its tile).
    expect((await products.search('alfajor')).map((p) => p.description)).toEqual(['Alfajor triple de chocolate']);
    expect(await products.get(te.id)).toMatchObject({ code: '7790009', price: 189000, tileSlot: te.tileSlot });
    expect((await new ClientRepo(mem.db).search('espiga')).map((c) => c.razonSocial)).toEqual(['Panadería La Espiga S.R.L.']);

    const theirs = await new InvoiceRepo(mem.db).list({ own: false });
    expect(theirs).toHaveLength(3);
    expect(theirs.every((i) => i.status === 'authorized' && i.environment === 'demo' && i.saleId === null && i.cae !== null)).toBe(true);
    expect(theirs.every((i) => i.ptoVta === DEMO_COMPANY.puntoVenta + 1 && i.syncedFrom === DEMO_REGISTER_ID)).toBe(true);
    expect(theirs.map((i) => `${i.letter}${i.nro}`).sort()).toEqual(['A1', 'B1', 'B2']);
    expect(await new InvoiceRepo(mem.db).list({ own: true })).toEqual([]);
  });

  it('seeding the demo mailbox again (after a reload) applies nothing new', async () => {
    const sync = await demo();
    await sync.turnOn('Caja 1');
    const repo = new SyncRepo(mem.db);
    const before = await mem.db.query('select count(*)::int as n from sync_event');

    const key = (await TestBed.inject(SYNC_KEY_STORE).get('demo'))!;
    const again = await demoMailbox(key, DEMO_COMPANY.cuit, DEMO_COMPANY.puntoVenta);
    await repo.setCursor((await repo.state())!.registerId, null, new Date());
    const target = { env: 'demo' as const, cuit: DEMO_COMPANY.cuit, puntoVenta: DEMO_COMPANY.puntoVenta, keys: await deriveSyncKeys(key), identity: await sync.identityOf((await repo.state())!.registerId) };
    const result = await syncCycle(repo, again, target);

    expect(result).toMatchObject({ applied: 0, conflicts: [], undecryptable: 0 });
    expect(result.skipped).toBe(7);
    expect(await mem.db.query('select count(*)::int as n from sync_event')).toEqual(before);
  });

  it("demoLiveStatus counts the simulated register's three invoices", () => {
    const now = new Date('2026-12-06T15:00:00.000Z');
    const invoices = demoRegisterEvents(5, now).filter((e) => e.kind === 'invoice');
    expect(invoices).toHaveLength(3);
    // B 2 alfajores + 1 té, A 3 harinas + 1 aceite, B 1 yerba + 1 leche: $ 17.990,00 in all.
    const total = 1_799_000;
    const status = demoLiveStatus(5, now);
    expect(status).toEqual({
      name: DEMO_REGISTER_NAME,
      puntoVenta: 5,
      caja: { comprobantes: 3, total, efectivoEnCaja: total },
      lastInvoice: { ptoVta: 5, nro: 2, at: invoices[2].payload['created_at'] },
      pending: 0,
      environment: 'demo',
      visible: true,
      version: APP_VERSION,
    });
    // The third invoice, 30 minutes before `now`; a status peers would accept.
    expect(status.lastInvoice?.at).toBe('2026-12-06T14:30:00.000Z');
    expect(parseLiveStatus(status)).toEqual(status);
  });

  it('the demo mailbox holds two bundles of events the simulated register signed', async () => {
    const group = await generateGroupKey();
    const { bundles } = await deriveSyncKeys(group);
    const box = await demoMailbox(group, DEMO_COMPANY.cuit, DEMO_COMPANY.puntoVenta);
    const page = await box.pull(null);
    expect(page.bundles.map((b) => b.registerId)).toEqual([DEMO_REGISTER_ID, DEMO_REGISTER_ID]);
    expect(page.bundles.map((b) => [b.fromSeq, b.toSeq])).toEqual([
      [1, 4],
      [5, 7],
    ]);
    const events: SyncEvent[] = [];
    for (const b of page.bundles) {
      events.push(...(await decryptBundle(bundles, bundleAadV2('demo', DEMO_COMPANY.cuit, b.registerId, b.fromSeq, b.toSeq), b)));
    }
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(DEMO_REGISTER_ID).toBe(await registerIdOf((await demoIdentity()).publicKey));
    expect(await verifyEvents(DEMO_REGISTER_ID, events)).toBe(true);
    expect(events[0]).toMatchObject({ kind: 'register', entityId: DEMO_REGISTER_ID, payload: { puntoVenta: DEMO_COMPANY.puntoVenta + 1 } });
  });
});
