import { EnvironmentInjector, createEnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Company, Workspace } from '../../data/models';
import { CajaRepo } from '../../data/repos/caja-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { ProductRepo } from '../../data/repos/product-repo';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { type ApplyResult, PV_PENDING_SETTING, type RemoteEvent, SyncRepo } from '../../data/repos/sync-repo';
import { APP_VERSION } from '../../core/app-version';
import { DEMO_REGISTER_ID, DEMO_REGISTER_NAME, demoLiveStatus, demoRegisterEvents } from '../demo-register';
import { MemoryMailbox } from '../memory-mailbox';
import { generateGroupKey } from '../sync-crypto';
import { deriveSyncKeys } from '../sync-keys';
import { MAILBOX_SETTING, SYNC_CHANNEL, SYNC_KEY_STORE, SYNC_MAILBOX, SYNC_REQUEST_TIMEOUT_MS, SyncService } from '../sync-service';
import { TEST_IDS, testIdentity } from '../test-registers.spec-util';
import type { SignalTransport } from './signal-transport';
import type { SyncEvent } from '../sync-types';
import { FakeBus, memoryKeys } from '../tab-doubles.spec-util';
import { FakeLinkNetwork } from './fake-link.spec-util';
import { advance, settle, trackAsyncWork } from './live-clock.spec-util';
import type { LiveStatus } from './live-messages';
import { HAVE_INTERVAL_MS, LiveMesh, type LiveMeshOptions, POLL_INTERVAL_MS } from './live-mesh';
import { LIVE_LINK_FACTORY, LIVE_SIGNALS, LIVE_VISIBLE_GRACE_MS, LiveService, type LivePeerView, repoLiveLog, repoResync } from './live-service';
import { readLiveStatus } from './live-status';
import { MemoryLiveLog } from './memory-live-log.spec-util';
import { MemorySignalHub } from './memory-signals';

/**
 * LiveService on the TestBed setup of sync-service.spec (a fake bus between tabs, the workspace and company as
 * signals, an in-memory group key store and mailbox), with the live transports replaced through their tokens: one
 * MemorySignalHub and one FakeLinkNetwork. The other register is a LiveMesh over a MemoryLiveLog on the same hub and
 * network, in the same group. Timers are fake (live-clock.spec-util.ts); the page is visible and online unless a test
 * says otherwise.
 */

const COMPANY = { cuit: '20111111112', environment: 'homo', puntoVenta: 3 } as Company;
/** The other register of the group. */
const PEER = TEST_IDS[6];
/** The ids of this register in the specs that turn sync on themselves. */
const [FIRST, SECOND] = TEST_IDS;
const MESH_UP_MS = 45_000;
const BASE_MS = Date.UTC(2026, 11, 2, 12, 0, 0);

const peerStatus: LiveStatus = {
  name: 'Caja 2',
  puntoVenta: 4,
  caja: { comprobantes: 2, total: 250_000, efectivoEnCaja: 100_000 },
  lastInvoice: { ptoVta: 4, nro: 2, at: '2026-12-07T12:00:00.000Z' },
  pending: 0,
  environment: 'homo',
  visible: true,
  version: APP_VERSION,
};

const hlc = (seq: number, register = PEER) => `${String(BASE_MS + seq).padStart(15, '0')}.000000.${register}`;
const registerEvent = (seq: number): SyncEvent => ({
  seq,
  hlc: hlc(seq),
  kind: 'register',
  entityId: PEER,
  payload: { name: 'Caja 2', puntoVenta: 4 },
});
const productEvent = (seq: number, extra: Record<string, unknown> = {}): SyncEvent => ({
  seq,
  hlc: hlc(seq),
  kind: 'product',
  entityId: `6f1c1b8e-0000-4000-8000-${String(seq).padStart(12, '0')}`,
  payload: { code: `P-${seq}`, barcode: null, description: `Remoto ${seq}`, price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true, ...extra },
});

describe('LiveService', () => {
  let mem: MemoryDb;
  let isLeader: ReturnType<typeof signal<boolean>>;
  let current: ReturnType<typeof signal<Workspace | null>>;
  let company: ReturnType<typeof signal<Company | null>>;
  let keys: ReturnType<typeof memoryKeys>;
  let bus: FakeBus;
  let hub: MemorySignalHub;
  let network: FakeLinkNetwork;
  let mailbox: MemoryMailbox;
  let cert: boolean;
  let visibility: { mockReturnValue(v: DocumentVisibilityState): unknown };
  let online: { mockReturnValue(v: boolean): unknown };
  /** What each LIVE_SIGNALS call was for. */
  let signalsFor: { env: string; cuit: string }[];
  let meshes: LiveMesh[];
  const tabs: EnvironmentInjector[] = [];

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  /** One tab's view of the shared database (PGlite's worker), with its saves counted. */
  const tabDb = (leader: ReturnType<typeof signal<boolean>>) => {
    const saves = { n: 0 };
    return {
      saves,
      query: <T>(sql: string, params?: unknown[]) => mem.db.query<T>(sql, params),
      exec: (sql: string) => mem.db.exec(sql),
      save: <T>(fn: Parameters<typeof mem.db.save<T>>[0]) => {
        saves.n++;
        return mem.db.save(fn);
      },
      listen: async (channel: string, onNotify: () => void) => mem.pg.listen(channel, () => onNotify()),
      ready: signal(true),
      isLeader: leader,
    };
  };

  beforeEach(async () => {
    await mem.reset();
    vi.useFakeTimers();
    trackAsyncWork();
    isLeader = signal(true);
    current = signal<Workspace | null>('real');
    company = signal<Company | null>(COMPANY);
    keys = memoryKeys();
    bus = new FakeBus();
    hub = new MemorySignalHub();
    network = new FakeLinkNetwork();
    mailbox = new MemoryMailbox();
    cert = true;
    signalsFor = [];
    meshes = [];
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    TestBed.configureTestingModule({
      providers: [
        { provide: Database, useValue: tabDb(isLeader) },
        { provide: WorkspaceService, useValue: { current, company } },
        { provide: SYNC_KEY_STORE, useValue: keys },
        { provide: SYNC_MAILBOX, useValue: () => mailbox },
        { provide: SYNC_CHANNEL, useValue: bus.factory },
        { provide: SYNC_REQUEST_TIMEOUT_MS, useValue: 2000 },
        { provide: KEY_STORE, useValue: { get: async () => (cert ? { privateKey: {} as CryptoKey, certificatePem: 'PEM' } : null) } },
        { provide: LIVE_LINK_FACTORY, useValue: network.factory },
        {
          provide: LIVE_SIGNALS,
          useValue: (t: { env: string; cuit: string }): SignalTransport => {
            signalsFor.push({ env: t.env, cuit: t.cuit });
            return hub.transport();
          },
        },
      ],
    });
  });
  afterEach(() => {
    for (const m of meshes) m.stop();
    for (const t of tabs.splice(0)) t.destroy();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Advances like advance(), flushing the Angular effects first at every second. */
  async function step(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 1_000) {
      TestBed.tick();
      await advance(Math.min(1_000, left));
    }
    TestBed.tick();
  }

  async function until(done: () => boolean, maxMs: number): Promise<void> {
    for (let t = 0; t < maxMs && !done(); t += 1_000) await step(1_000);
    expect(done(), `within ${maxMs} ms`).toBe(true);
  }

  /** This tab (the leader) with sync on: SyncService turned on, then LiveService. */
  async function leader(): Promise<{ sync: SyncService; live: LiveService }> {
    const sync = TestBed.inject(SyncService);
    TestBed.tick();
    await sync.turnOn('Caja 1');
    const live = TestBed.inject(LiveService);
    TestBed.tick();
    return { sync, live };
  }

  /** Another tab of the workspace that is not the database leader, with its own transports counted. */
  function otherTab(): { live: LiveService; sync: SyncService; db: ReturnType<typeof tabDb>; links: () => number } {
    const db = tabDb(signal(false));
    let links = 0;
    const injector = createEnvironmentInjector(
      [
        { provide: Database, useValue: db },
        { provide: LIVE_LINK_FACTORY, useValue: (o: Parameters<typeof network.factory>[0]) => (links++, network.factory(o)) },
        SyncService,
        LiveService,
      ],
      TestBed.inject(EnvironmentInjector),
    );
    tabs.push(injector);
    const sync = injector.get(SyncService);
    const live = injector.get(LiveService);
    TestBed.tick();
    return { live, sync, db, links: () => links };
  }

  /**
   * The other register, in this tab's group: its log starts with its register event (Caja 2, punto de venta 4). With
   * `resync`, it serves resyncs as that option says.
   */
  async function peer(resync?: LiveMeshOptions['resync'], clockMs = 0): Promise<{ log: MemoryLiveLog; mesh: LiveMesh }> {
    const group = (await keys.get('real'))!;
    const log = new MemoryLiveLog(PEER);
    log.record(PEER, registerEvent(1));
    const mesh = new LiveMesh({
      identity: await testIdentity(PEER),
      env: 'homo',
      cuit: COMPANY.cuit,
      groupKey: group,
      keys: await deriveSyncKeys(group),
      signals: hub.transport(),
      linkFactory: network.factory,
      log,
      status: async () => peerStatus,
      onChange: () => undefined,
      resync,
      now: () => Date.now() + clockMs,
    });
    meshes.push(mesh);
    mesh.start();
    return { log, mesh };
  }

  const view = (live: LiveService, id: string): LivePeerView | undefined => live.peers().find((p) => p.registerId === id);
  const linked = (live: LiveService) => view(live, PEER)?.state === 'direct';
  const openLinks = () => network.links().filter((l) => l.state === 'open');
  const selfId = async () => (await new SyncRepo(mem.db).state())!.registerId;

  it('runs the mesh only in the leader tab with sync on, a certificate and a visible page; a non-leader tab opens no link and writes nothing to the log', async () => {
    cert = false;
    const sync = TestBed.inject(SyncService);
    const live = TestBed.inject(LiveService);
    TestBed.tick();
    // Sync off: nothing runs.
    await step(6_000);
    expect(live.running()).toBe(false);
    await sync.turnOn('Caja 1');
    // Sync on, but no certificate yet: still nothing (the signals route needs it).
    await step(6_000);
    expect(live.running()).toBe(false);
    expect(signalsFor).toEqual([]);
    // The certificate arrives: within a check.
    cert = true;
    await until(() => live.running(), 6_000);
    expect(signalsFor).toEqual([{ env: 'homo', cuit: COMPANY.cuit }]);

    const p = await peer();
    // Linked, and the first ping went round.
    await until(() => linked(live) && view(live, PEER)?.rttMs !== null, MESH_UP_MS);
    const self = await selfId();
    expect(live.peers()).toEqual([
      expect.objectContaining({ registerId: self, name: 'Caja 1', puntoVenta: 3, self: true, clockAhead: false, simulated: false }),
      {
        registerId: PEER,
        name: 'Caja 2',
        puntoVenta: 4,
        self: false,
        state: 'direct',
        rttMs: expect.any(Number),
        lastSeenAt: expect.any(String),
        status: peerStatus,
        clockAhead: false,
        data: null,
        simulated: false,
      },
    ]);
    // The peer got this register's log live.
    await until(() => p.log.seqs(self).length > 0, 10_000);

    // Another tab, visible too, but not the leader: no transports, no link, no write.
    const other = otherTab();
    const signalsBefore = signalsFor.length;
    await step(2 * HAVE_INTERVAL_MS);
    expect(other.live.running()).toBe(false);
    expect(other.links()).toBe(0);
    expect(signalsFor).toHaveLength(signalsBefore);
    expect(other.db.saves.n).toBe(0);
    expect(openLinks().filter((l) => l.selfId === self)).toHaveLength(1);
  });

  it('turning sync off, going offline, a paused mailbox or a workspace change stops the mesh and closes every link', async () => {
    const { sync, live } = await leader();
    await peer();
    await until(() => linked(live), MESH_UP_MS);
    const linkOf = (id: string) => network.links().filter((l) => l.selfId === id);
    const closedAll = (id: string) => linkOf(id).length > 0 && linkOf(id).every((l) => l.state === 'closed');

    // Sync off.
    let self = await selfId();
    const code = await sync.pairingCode();
    await sync.turnOff();
    await until(() => !live.running(), 6_000);
    expect(closedAll(self)).toBe(true);
    expect(live.peers()).toEqual([]);

    // On again in the same group (a new register id): it runs and links again.
    await sync.turnOn('Caja 1', code);
    await until(() => live.running(), 6_000);
    self = await selfId();
    await until(() => openLinks().some((l) => l.selfId === self), MESH_UP_MS);

    // Offline.
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await until(() => !live.running(), 6_000);
    expect(closedAll(self)).toBe(true);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await until(() => live.running(), 6_000);
    await until(() => openLinks().some((l) => l.selfId === self), MESH_UP_MS);

    // A paused mailbox: the company's CUIT changed since sync was turned on.
    company.set({ ...COMPANY, cuit: '20222222223' });
    await until(() => !live.running(), 6_000);
    expect(closedAll(self)).toBe(true);
    company.set(COMPANY);
    await until(() => live.running(), 6_000);
    await until(() => openLinks().some((l) => l.selfId === self), MESH_UP_MS);

    // Another workspace.
    current.set('demo');
    TestBed.tick();
    expect(live.running()).toBe(false);
    expect(closedAll(self)).toBe(true);
    expect(live.peers()).toEqual([]);
  });

  it('stops 60 s after the last visible tab hid; a visible non-leader tab\'s requests keep it running', async () => {
    const { live } = await leader();
    await until(() => live.running(), 6_000);
    const hide = () => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    };

    hide();
    await step(LIVE_VISIBLE_GRACE_MS - 5_000);
    expect(live.running()).toBe(true);
    await until(() => !live.running(), 11_000);

    // Shown again: it runs again. Hidden, but another tab of the workspace is visible and asks every 30 s.
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await until(() => live.running(), 6_000);
    hide();
    const otherTabChannel = bus.factory('facturador-sync-real');
    const ask = () => otherTabChannel.postMessage({ kind: 'request', id: null, explicit: false, fresh: false });
    for (let i = 0; i < 4; i++) {
      ask();
      await step(30_000);
      expect(live.running()).toBe(true);
    }
    // That tab hid too (no more requests): stopped 60 s after its last one.
    await step(LIVE_VISIBLE_GRACE_MS - 35_000);
    expect(live.running()).toBe(true);
    await until(() => !live.running(), 11_000);
  });

  it('a row saved in any tab (NOTIFY facturador_sync) reaches the connected peers', async () => {
    const { live } = await leader();
    const p = await peer();
    await until(() => linked(live), MESH_UP_MS);
    const self = await selfId();
    await until(() => p.log.seqs(self).length > 0, 10_000);
    const nudged = vi.spyOn(LiveMesh.prototype, 'localChange');
    const before = p.log.seqs(self).length;
    const mark = network.sent.length;
    const savedAt = Date.now();
    // Another tab's write goes through the same PGlite: the trigger logs it and notifies.
    const saved = await new ProductRepo(mem.db).upsert({ code: 'N-1', barcode: null, description: 'Nuevo', price: 1000, iva: { kind: 'exento' }, category: null });
    await settle();
    expect(nudged).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    await settle();
    const pushed = network.sent.slice(mark).filter((m) => m.from === self && (m.message as { type: string }).type === 'bundle');
    expect(pushed).toHaveLength(1);
    expect(pushed[0].at - savedAt).toBeLessThanOrEqual(300);
    await until(() => p.log.seqs(self).length === before + 1, 3_000);
    expect((await p.log.events(self, before, 1))[0]).toMatchObject({ kind: 'product', entityId: saved.id, payload: expect.objectContaining({ code: 'N-1' }) });
  });

  it('peers reach the other tabs over facturador-sync-<workspace>', async () => {
    const { live } = await leader();
    const other = otherTab();
    await peer();
    await until(() => linked(live), MESH_UP_MS);
    await until(() => view(other.live, PEER)?.state === 'direct', 6_000);
    expect(bus.posted.some((m) => m.kind === 'live')).toBe(true);
    expect(view(other.live, PEER)).toMatchObject({ name: 'Caja 2', state: 'direct', status: peerStatus });
    // The other tab's SyncService ignored the live messages.
    expect(other.sync.status()).toBe('idle');
  });

  it('conflicts from live applies appear in SyncService.conflicts', async () => {
    const { sync, live } = await leader();
    const p = await peer();
    await until(() => linked(live), MESH_UP_MS);
    // The peer logs a product event whose column clocks are malformed: refused here as invalid_event.
    p.log.record(PEER, productEvent(2, { clocks: 'nope' }));
    p.mesh.localChange();
    await until(() => sync.conflicts().length > 0, 6_000);
    expect(sync.conflicts()).toEqual([expect.objectContaining({ registerId: PEER, seq: 2, reason: 'invalid_event' })]);
    // A good one applies.
    p.log.record(PEER, productEvent(3));
    p.mesh.localChange();
    await step(3_000);
    expect(await new ProductRepo(mem.db).get(productEvent(3).entityId)).toMatchObject({ code: 'P-3' });
    expect(sync.conflicts()).toHaveLength(1);
  });

  it("a peer whose clock runs ahead is shown so while the mesh runs, and no longer once it stops", async () => {
    const { live } = await leader();
    const p = await peer();
    await until(() => linked(live), MESH_UP_MS);
    // The peer's next event is stamped 11 minutes ahead: it waits in quarantine here.
    p.log.record(PEER, { ...productEvent(2), hlc: `${String(Date.now() + 11 * 60_000).padStart(15, '0')}.000000.${PEER}` });
    p.mesh.localChange();
    await until(() => view(live, PEER)?.clockAhead === true, 2 * HAVE_INTERVAL_MS);

    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await until(() => !live.running(), 6_000);
    expect(view(live, PEER)).toMatchObject({ state: 'offline', clockAhead: false });
  });

  it("a clock more than 30 s off the server's: clockOff() while the mesh runs, in the other tabs too, and it still links on the server's time", async () => {
    // The server (the hub) and the peer run 3 minutes behind this tab's clock: this register's clock is the one off.
    hub = new MemorySignalHub(() => Date.now() - 180_000);
    const { live } = await leader();
    const other = otherTab();
    expect(live.clockOff()).toBe(false);
    await peer(undefined, -180_000);
    await until(() => live.clockOff(), 3 * POLL_INTERVAL_MS);
    await until(() => other.live.clockOff(), 6_000);
    await until(() => live.peers().some((p) => p.state === 'direct'), MESH_UP_MS + 30_000);

    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await until(() => !live.running(), 6_000);
    expect(live.clockOff()).toBe(false);
    await until(() => !other.live.clockOff(), 6_000);
  });

  it("a register whose mailbox history expired is resynced by a connected peer: historyExpired() turns false and the peer's rows arrive", async () => {
    const { sync, live } = await leader();
    const self = await selfId();
    await new SyncRepo(mem.db).setResyncNeeded(self, true);
    await sync.refresh();
    expect(sync.historyExpired()).toBe(true);
    const row = productEvent(2);
    const snapshots: number[] = [];
    await peer({
      needed: async () => false,
      snapshot: async () => {
        snapshots.push(Date.now());
        return {
          from: PEER,
          vector: { [PEER]: 2 },
          cursor: '1',
          registerEvents: [{ registerId: PEER, event: registerEvent(1) }],
          rows: [{ registerId: PEER, event: row }],
        };
      },
      fromName: () => 'Caja 2',
      sink: () => {
        throw new Error('The peer receives no resync');
      },
      onDone: () => undefined,
    });
    await until(() => linked(live) && !sync.historyExpired(), MESH_UP_MS);
    expect(snapshots).toHaveLength(1);
    expect(await new ProductRepo(mem.db).get(row.entityId)).toMatchObject({ code: 'P-2', description: 'Remoto 2' });
    expect((await new SyncRepo(mem.db).have())[PEER]).toBe(2);
    expect(sync.registers().map((r) => r.name)).toEqual(['Caja 1', 'Caja 2']);
    // Asked once: the resync is done.
    await step(3 * HAVE_INTERVAL_MS);
    expect(snapshots).toHaveLength(1);
  });

  it("destroying the tab's injector stops its mesh and closes its links", async () => {
    const sync = TestBed.inject(SyncService);
    TestBed.tick();
    await sync.turnOn('Caja 1');
    // Destroyed by the test itself, so not in `tabs`.
    const injector = createEnvironmentInjector([{ provide: Database, useValue: tabDb(signal(true)) }, SyncService, LiveService], TestBed.inject(EnvironmentInjector));
    const live = injector.get(LiveService);
    TestBed.tick();
    await peer();
    await until(() => linked(live), MESH_UP_MS);
    const self = await selfId();
    expect(openLinks().filter((l) => l.selfId === self)).toHaveLength(1);

    injector.destroy();
    expect(network.links().filter((l) => l.selfId === self).every((l) => l.state === 'closed')).toBe(true);
    expect(live.running()).toBe(false);
    const sent = network.sent.filter((m) => m.from === self).length;
    const signalled = hub.stored.filter((s) => s.from === self).length;
    await step(40_000);
    expect(network.sent.filter((m) => m.from === self)).toHaveLength(sent);
    expect(hub.stored.filter((s) => s.from === self)).toHaveLength(signalled);
  });

  it('no mesh runs in the demo', async () => {
    current.set('demo');
    company.set({ ...COMPANY, environment: 'demo' });
    const { live } = await leader();
    await step(2 * HAVE_INTERVAL_MS);
    expect(live.running()).toBe(false);
    expect(signalsFor).toEqual([]);
    expect(network.links()).toEqual([]);
    expect(hub.stored).toEqual([]);
  });

  it('in the demo with sync on, peers include Caja 2 (simulada): direct, 8 ms, its simulated status, simulated; this register\'s own status is read without a mesh', async () => {
    current.set('demo');
    company.set({ ...COMPANY, environment: 'demo' });
    const { sync, live } = await leader();
    // The simulated register's events, as the demo mailbox brings them (this spec's mailbox is an empty one).
    const repo = new SyncRepo(mem.db);
    expect((await repo.applyRemote(DEMO_REGISTER_ID, demoRegisterEvents(4, new Date()), 3)).conflicts).toEqual([]);
    await sync.refresh();
    await until(() => view(live, DEMO_REGISTER_ID) !== undefined && live.peers().find((p) => p.self)?.status != null, 6_000);
    const updatedAt = sync.registers().find((r) => r.registerId === DEMO_REGISTER_ID)!.updatedAt;
    expect(view(live, DEMO_REGISTER_ID)).toEqual({
      registerId: DEMO_REGISTER_ID,
      name: DEMO_REGISTER_NAME,
      puntoVenta: 4,
      self: false,
      state: 'direct',
      rttMs: 8,
      lastSeenAt: null,
      status: demoLiveStatus(4, new Date(updatedAt)),
      clockAhead: false,
      data: null,
      simulated: true,
    });
    expect(live.peers().find((p) => p.self)?.status).toEqual(
      await readLiveStatus(mem.db, { ...COMPANY, environment: 'demo' }, 'Caja 1', 3, true),
    );
    expect(live.running()).toBe(false);
    expect(network.links()).toEqual([]);

    // Its own status follows local state at LiveService's next check (every 5 s), still with no mesh.
    await new SyncRepo(mem.db).announce('Caja 1 renombrada', 3);
    await until(() => live.peers().find((p) => p.self)?.status?.name === 'Caja 1 renombrada', 6_000);
  });

  it("a status read that fails once with PGlite's leader change logs nothing; failing twice in a row, or with any other error, logs once by name", async () => {
    current.set('demo');
    company.set({ ...COMPANY, environment: 'demo' });
    const { live } = await leader();
    await until(() => live.peers().find((p) => p.self)?.status != null, 6_000);
    const db = TestBed.inject(Database) as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
    const query = db.query;
    const leaderChanged = () => new Error('Leader changed, pending operation in indeterminate state');
    const failures: (() => Error)[] = [];
    vi.spyOn(db, 'query').mockImplementation((sql, params) => {
      const fail = sql.includes('from sync_quarantine') ? failures.shift() : undefined;
      return fail ? Promise.reject(fail()) : query(sql, params);
    });
    const warn = vi.spyOn(console, 'warn');
    const statusWarnings = () => warn.mock.calls.filter((c) => String(c[0]).includes("could not read this register's status"));

    // One read lost to a leader change: the next check reads again, nothing is logged.
    failures.push(leaderChanged);
    await step(6_000);
    expect(failures).toEqual([]);
    expect(statusWarnings()).toEqual([]);

    // A leader change at two checks in a row, and on: logged once.
    failures.push(leaderChanged, leaderChanged, leaderChanged);
    await step(16_000);
    expect(failures).toEqual([]);
    expect(statusWarnings()).toEqual([["[live] could not read this register's status:", { name: 'Error' }]]);
    expect(live.peers().find((p) => p.self)?.status).not.toBeNull();

    // Recovered (a good read), then any other error: logged at once, once, by name only.
    await step(6_000);
    failures.push(() => new TypeError('fila con datos'), () => new TypeError('fila con datos'));
    await step(6_000);
    expect(statusWarnings()).toEqual([
      ["[live] could not read this register's status:", { name: 'Error' }],
      ["[live] could not read this register's status:", { name: 'TypeError' }],
    ]);
    await step(6_000);
    expect(failures).toEqual([]);
    expect(statusWarnings()).toHaveLength(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('fila con datos');
  });

  it("while no tab of the workspace is visible, this register's status is not read", async () => {
    current.set('demo');
    company.set({ ...COMPANY, environment: 'demo' });
    const { live } = await leader();
    await until(() => live.peers().find((p) => p.self)?.status != null, 6_000);
    const db = TestBed.inject(Database) as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
    const queries = vi.spyOn(db, 'query');
    // clockAheadRegisters: only this register's status reads it.
    const statusReads = () => queries.mock.calls.filter(([sql]) => sql.includes('select distinct register_id::text as register_id from sync_quarantine')).length;

    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    // Still read during the grace after the last visible moment.
    await step(LIVE_VISIBLE_GRACE_MS + 1_000);
    const hidden = statusReads();
    expect(hidden).toBeGreaterThan(0);
    await step(30_000);
    expect(statusReads()).toBe(hidden);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await step(6_000);
    expect(statusReads()).toBeGreaterThan(hidden);
  });

  it('with the mesh running and no link open, this register\'s status is still read, and a register whose clock runs ahead is still flagged', async () => {
    const { sync, live } = await leader();
    await until(() => live.running(), 6_000);
    await until(() => live.peers().find((p) => p.self)?.status != null, 6_000);
    expect(live.peers().find((p) => p.self)).toMatchObject({ state: 'online', status: { name: 'Caja 1', puntoVenta: 3, pending: expect.any(Number) } });

    // The mailbox brings PEER's announcement, then an event stamped 11 minutes ahead: it waits in quarantine. PEER is
    // nowhere near (no link, no hello), and its later events wait behind that one: this badge is the only sign of it.
    const repo = new SyncRepo(mem.db);
    const ahead = { ...productEvent(2), hlc: `${String(Date.now() + 11 * 60_000).padStart(15, '0')}.000000.${PEER}` };
    expect(await repo.applyRemote(PEER, [registerEvent(1), ahead], 3)).toMatchObject({ applied: 1, quarantined: 1 });
    // Outside the demo, a register with the simulated register's id is an ordinary one.
    expect((await repo.applyRemote(DEMO_REGISTER_ID, demoRegisterEvents(4, new Date()).slice(0, 1), 3)).applied).toBe(1);
    await sync.refresh();
    await until(() => view(live, PEER)?.clockAhead === true, 6_000);
    expect(view(live, PEER)).toMatchObject({ state: 'offline', clockAhead: true });
    expect(view(live, DEMO_REGISTER_ID)).toMatchObject({ state: 'offline', rttMs: null, status: null, simulated: false });
    expect(network.links()).toEqual([]);
  });

  it('no mesh runs while this register waits for its punto de venta (a pairing left the mark); it starts once the mark goes', async () => {
    const { sync, live } = await leader();
    await until(() => live.running(), 6_000);
    // The mark of a register that joined by pairing: its punto de venta is not chosen yet.
    await new SettingsRepo(mem.db).set(PV_PENDING_SETTING, true);
    await sync.refresh();
    expect(sync.waiting()).toBe('punto_venta');
    await until(() => !live.running(), 6_000);
    await step(2 * HAVE_INTERVAL_MS);
    expect(live.running()).toBe(false);
    expect(network.links().filter((l) => l.state !== 'closed')).toEqual([]);

    await new SettingsRepo(mem.db).delete(PV_PENDING_SETTING);
    await sync.refresh();
    expect(sync.waiting()).toBeNull();
    await until(() => live.running(), 6_000);
  });

  it('repoLiveLog applies the quarantined events whose time has come before the live ones, keyed by the register it started as', async () => {
    const repo = new SyncRepo(mem.db);
    const first = (await repo.enable('Caja 1', 3, 'homo', { registerId: FIRST })).registerId;
    const now = Date.now();
    const at = (ms: number, seq: number): SyncEvent => ({ ...productEvent(seq), hlc: `${String(ms).padStart(15, '0')}.000000.${PEER}` });
    // PEER's event 1 is stamped 11 minutes ahead: it waits in quarantine.
    expect((await repo.applyRemote(PEER, [at(now + 11 * 60_000, 1)], 3, first)).quarantined).toBe(1);
    expect(await repo.clockAheadRegisters()).toEqual([PEER]);

    // 12 minutes later a live bundle brings event 2: event 1 is released and applied first, then 2.
    vi.setSystemTime(now + 12 * 60_000);
    const log = repoLiveLog(repo, first);
    expect(await log.apply(PEER, [at(now + 12 * 60_000, 2)])).toEqual({ applied: 2, skipped: 0, conflicts: [], quarantined: 0 });
    expect(await repo.clockAheadRegisters()).toEqual([]);
    expect((await log.have())[PEER]).toBe(2);
    expect((await log.events(PEER, 0, 500)).map((e) => e.seq)).toEqual([1, 2]);

    // Sync off and on again as another register: the first run's log reads nothing and writes nothing.
    await repo.disable();
    const second = (await repo.enable('Caja 1', 3, 'homo', { registerId: SECOND })).registerId;
    expect(await log.have()).toEqual({});
    expect(await log.held()).toEqual({});
    expect(await log.apply(PEER, [at(now, 3)])).toEqual({ applied: 0, skipped: 1, conflicts: [], quarantined: 0 });
    expect(await repo.have()).toEqual({ [second]: expect.any(Number) });
    expect(await mem.db.query('select 1 from sync_event where register_id = $1', [PEER])).toEqual([]);
    // The new register knows PEER (its announcement came through its own sync): the old log still marks nothing.
    await repo.applyRemote(PEER, [{ ...registerEvent(1), hlc: `${String(now).padStart(15, '0')}.000000.${PEER}` }], 3, second);
    await log.markSeen(PEER, new Date());
    expect((await repo.registers()).find((r) => r.registerId === PEER)).toMatchObject({ name: 'Caja 2', lastSeenAt: null });
    // The new register's own log does.
    await repoLiveLog(repo, second).markSeen(PEER, new Date());
    expect((await repo.registers()).find((r) => r.registerId === PEER)?.lastSeenAt).toEqual(expect.any(String));
  });

  it("repoResync's sink raises no coverage for a register whose event waits for its time, and reports a refused event once", async () => {
    const W = TEST_IDS[7];
    const repo = new SyncRepo(mem.db);
    const self = (await repo.enable('Caja 1', 3, 'homo', { registerId: FIRST })).registerId;
    const taken = await new ProductRepo(mem.db).upsert({ code: 'TAKEN', barcode: null, description: 'Uno', price: 1000, iva: { kind: 'exento' }, category: null });
    const renamed = await new ProductRepo(mem.db).upsert({ code: 'MINE', barcode: null, description: 'Dos', price: 1000, iva: { kind: 'exento' }, category: null });
    const at = (ms: number, register: string) => `${String(ms).padStart(15, '0')}.000000.${register}`;
    // PEER renames a local product onto a code another one holds (refused as duplicate_key); W's product was written 11
    // minutes ahead (it waits).
    const clash: RemoteEvent = {
      registerId: PEER,
      event: {
        seq: 2, kind: 'product', entityId: renamed.id, hlc: at(Date.now() + 60_000, PEER),
        payload: { id: renamed.id, code: 'TAKEN', barcode: null, description: 'Dos', price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true },
      },
    };
    const aheadId = crypto.randomUUID();
    const ahead: RemoteEvent = {
      registerId: W,
      event: { ...clash.event, seq: 7, entityId: aheadId, hlc: at(Date.now() + 11 * 60_000, W), payload: { ...clash.event.payload, id: aheadId, code: 'W-1' } },
    };
    const reported: ApplyResult[] = [];
    const transfer = async () => {
      const sink = repoResync(repo, self, { fromName: () => 'Caja 1', onApplied: (r) => reported.push(r), onDone: () => undefined }).sink();
      await sink.begin({ type: 'snapshot-begin', transfer: crypto.randomUUID(), from: PEER, fromName: 'Caja 2', vector: { [PEER]: 2, [W]: 7 }, cursor: '1', rows: 2, pairing: null });
      await sink.rows([clash]);
      await sink.rows([ahead]);
      await sink.end();
    };

    await transfer();
    const covered = await repo.have();
    expect([covered[self] > 0, covered[PEER], covered[W]]).toEqual([true, 2, 0]);
    expect(await new ProductRepo(mem.db).get(aheadId)).toBeNull();
    // A second transfer, even in another run of the mesh, brings the same refused event: it is known, and reported once.
    await transfer();
    expect(reported.flatMap((r) => r.conflicts)).toEqual([{ registerId: PEER, seq: 2, kind: 'product', entityId: renamed.id, reason: 'duplicate_key' }]);
    expect(reported.map((r) => r.quarantined)).toEqual([0, 1, 0, 1]);
    expect(await new ProductRepo(mem.db).get(renamed.id)).toMatchObject({ code: 'MINE' });
    expect(await new ProductRepo(mem.db).get(taken.id)).toMatchObject({ code: 'TAKEN' });
  });

  it('a register from before signatures runs no mesh until its first cycle gave it a key; then it links as its new id', async () => {
    const repo = new SyncRepo(mem.db);
    const old = (await repo.enable('Caja 1', 3, 'homo')).registerId;
    keys.keys.set('real', await generateGroupKey());
    await new SettingsRepo(mem.db).set(MAILBOX_SETTING, { env: 'homo', cuit: COMPANY.cuit });
    const sync = TestBed.inject(SyncService);
    const live = TestBed.inject(LiveService);
    TestBed.tick();
    await peer();
    await until(() => linked(live), MESH_UP_MS);
    const self = await selfId();
    expect(self).not.toBe(old);
    expect(hub.stored.some((s) => s.from === old)).toBe(false);
    expect(hub.stored.some((s) => s.from === self)).toBe(true);
    expect(sync.lastError()).toBeNull();
  });

  it('readLiveStatus reports the open caja, the last own authorized invoice, the changes waiting and the app version', async () => {
    const db = mem.db;
    const quiet = await readLiveStatus(db, COMPANY, 'Caja 1', 3, false);
    expect(quiet).toEqual({
      name: 'Caja 1',
      puntoVenta: 3,
      caja: null,
      lastInvoice: null,
      pending: 0,
      environment: 'homo',
      visible: false,
      version: APP_VERSION,
    });

    await new SyncRepo(db).enable('Caja 1', 3, 'homo');
    const invoices = new InvoiceRepo(db);
    const inv = await invoices.insertPending({
      saleId: null, kind: 'factura', letter: 'B', cbteTipo: 6, ptoVta: 3, cbteFch: '2026-12-07', environment: 'homo', docTipo: 99,
      docNro: '0', condicionIvaReceptorId: 5, receiverName: 'Consumidor final',
      totals: { total: 121_000, neto: 100_000, iva: 21_000, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 100_000, importe: 21_000 }] },
      associatedInvoiceId: null,
    });
    await invoices.setNumber(inv.id, 7);
    await invoices.markAuthorized(inv.id, { cae: '76123456789012', caeVto: '2026-12-17', observations: [], qrUrl: null });
    const caja = await new CajaRepo(db).open('homo');
    const status = await readLiveStatus(db, COMPANY, 'Caja 1', 3, true);
    expect(status).toEqual({
      name: 'Caja 1',
      puntoVenta: 3,
      caja: { comprobantes: 1, total: 121_000, efectivoEnCaja: caja.efectivo.enCaja },
      lastInvoice: { ptoVta: 3, nro: 7, at: (await invoices.get(inv.id))!.createdAt },
      pending: await new SyncRepo(db).pendingCount(),
      environment: 'homo',
      visible: true,
      version: APP_VERSION,
    });
    expect(status.pending).toBeGreaterThan(0);
  });
});
