import { EnvironmentInjector, type WritableSignal, createEnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { Database, inTransaction } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Company, PendingInvoice, Workspace } from '../../data/models';
import { ClientRepo } from '../../data/repos/client-repo';
import { CompanyRepo } from '../../data/repos/company-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { ProductRepo } from '../../data/repos/product-repo';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { PV_PENDING_SETTING, type RemoteEvent, SyncRepo } from '../../data/repos/sync-repo';
import { savePuntoVenta } from '../../features/setup/point-of-sale-picker';
import { MemoryMailbox } from '../memory-mailbox';
import { toBase64 } from '../../crypto/pem';
import { isSignedId, signEvents, verifyEvents } from '../register-identity';
import { generateGroupKey, pairingCode } from '../sync-crypto';
import { LIVE_SALT_BYTES, type SyncKeys, deriveSyncKeys, roomSignalAad } from '../sync-keys';
import { MAILBOX_SETTING, SYNC_CHANNEL, SYNC_KEY_STORE, SYNC_MAILBOX, SyncService, SyncSetupError } from '../sync-service';
import type { Mailbox, SyncEvent } from '../sync-types';
import { memoryKeys } from '../tab-doubles.spec-util';
import { TEST_IDS, testIdentity } from '../test-registers.spec-util';
import { SyncTransportError } from '../transport-error';
import { FakeLinkNetwork } from './fake-link.spec-util';
import type { LinkFactory, LinkOptions } from './link';
import { advance, advanceUntil, settle, trackAsyncWork } from './live-clock.spec-util';
import { LIVE_LINK_FACTORY } from './live-service';
import { MemoryRoomHub } from './memory-signals';
import { sealSignal } from './signal-guard';
import {
  HOST_POLL_MS,
  type HostPhase,
  JOIN_CONNECT_MS,
  JOINER_POLL_MS,
  type JoinPhase,
  MEMBER_ID,
  PAIRING_MS,
  PAIR_BACKOFF_MS,
  type PairingHost,
  PairingError,
  PairingJoiner,
} from './pairing';
import { type JoinSummary, PAIRING_ROOMS, type PairingRooms, PairingService } from './pairing-service';
import type { RoomHost, RoomPage, RoomTransport } from './signal-transport';

/**
 * Pairing end to end over the in-process signaling stub: register A (sync on, "Caja 1", punto de venta 3, a group that
 * knows "Caja 2") and a new device B (real workspace, no company, sync off), each a migrated in-memory PGlite behind its
 * own PairingService and SyncService, on one MemoryRoomHub (PAIRING_ROOMS) and one FakeLinkNetwork (LIVE_LINK_FACTORY),
 * with real keys from one pairing code. Timers are fake (live-clock.spec-util.ts); PGlite and crypto run for real.
 */

const CUIT = '20111111112';
const EMPRESA = {
  cuit: CUIT,
  razonSocial: 'Almacén Don José',
  condicionIva: 'RI' as const,
  domicilio: 'Av. Siempre Viva 742',
  inicioActividades: '2020-03-01',
  iibb: '901-123456-7',
};
const COMPANY_A: Company = { ...EMPRESA, environment: 'homo', puntoVenta: 3 };
/** "Caja 2", the group's other register, which A knows. */
const X = TEST_IDS[1];
/** A register whose row reaches B stamped 11 minutes ahead of B's clock. */
const W = TEST_IDS[2];

const invoice: PendingInvoice = {
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta: 3,
  cbteFch: '2026-12-07',
  environment: 'homo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: { total: 121_000, neto: 100_000, iva: 21_000, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 100_000, importe: 21_000 }] },
  associatedInvoiceId: null,
};

interface Side {
  m: MemoryDb;
  workspace: { refreshCompany(): Promise<void> };
  current: WritableSignal<Workspace | null>;
  company: WritableSignal<Company | null>;
  keys: ReturnType<typeof memoryKeys>;
  cert: { on: boolean };
  /** Where each of this side's mailbox pulls started, with or without overlap. */
  pulls: { after: string | null; overlap: boolean }[];
  injector: EnvironmentInjector;
  sync: SyncService;
  pairing: PairingService;
}

/** Records how a promise settled, so a test can advance fake time until it does. */
function settled<T>(p: Promise<T>) {
  const t = { done: false, value: undefined as T | undefined, error: undefined as unknown };
  p.then(
    (v) => {
      t.done = true;
      t.value = v;
    },
    (e: unknown) => {
      t.done = true;
      t.error = e;
    },
  );
  return t;
}

describe('pairing end to end over the in-process signaling stub', () => {
  let a: MemoryDb;
  let b: MemoryDb;
  let hub: MemoryRoomHub;
  let network: FakeLinkNetwork;
  let box: MemoryMailbox;
  let group: CryptoKey;
  let keys: SyncKeys;
  let code: string;
  let A: Side;
  let B: Side;
  /** What stands between each side and the hub (a test may count or refuse requests). */
  let wrapHost: (r: RoomHost) => RoomHost;
  let wrapJoiner: (r: RoomTransport) => RoomTransport;
  let linkFactory: LinkFactory;
  const rooms: PairingRooms = {
    host: (t) => wrapHost(hub.host(t.roomId)),
    joiner: (roomId) => wrapJoiner(hub.joiner(roomId)),
  };

  beforeAll(async () => {
    [a, b] = await Promise.all([openMemoryDb(), openMemoryDb()]);
  }, 60_000);
  afterAll(async () => {
    await a.close();
    await b.close();
  });

  function side(m: MemoryDb, company: Company | null): Side {
    const current = signal<Workspace | null>('real');
    const companyState = signal<Company | null>(company);
    const groupKeys = memoryKeys();
    const cert = { on: company !== null };
    const pulls: Side['pulls'] = [];
    const mailbox: Mailbox = {
      push: (bundle) => box.push(bundle),
      pull: (after, limit, opts) => {
        pulls.push({ after, overlap: opts?.overlap === true });
        return box.pull(after, limit, opts);
      },
    };
    const workspace = {
      current,
      company: companyState,
      refreshCompany: async () => companyState.set(await new CompanyRepo(m.db).get()),
    };
    const injector = createEnvironmentInjector(
      [
        {
          provide: Database,
          useValue: {
            query: <T>(sql: string, params?: unknown[]) => m.db.query<T>(sql, params),
            exec: (sql: string) => m.db.exec(sql),
            save: m.db.save.bind(m.db),
            ready: signal(true),
            isLeader: signal(true),
          },
        },
        { provide: WorkspaceService, useValue: workspace },
        { provide: KEY_STORE, useValue: { get: async () => (cert.on ? { privateKey: {} as CryptoKey, certificatePem: 'PEM' } : null) } },
        { provide: SYNC_KEY_STORE, useValue: groupKeys },
        { provide: SYNC_MAILBOX, useValue: () => mailbox },
        { provide: SYNC_CHANNEL, useValue: () => null },
        { provide: PAIRING_ROOMS, useValue: rooms },
        { provide: LIVE_LINK_FACTORY, useValue: (o: LinkOptions) => linkFactory(o) },
        SyncService,
        PairingService,
      ],
      TestBed.inject(EnvironmentInjector),
    );
    const s: Side = {
      m,
      workspace,
      current,
      company: companyState,
      keys: groupKeys,
      cert,
      pulls,
      injector,
      sync: injector.get(SyncService),
      pairing: injector.get(PairingService),
    };
    TestBed.tick();
    return s;
  }

  beforeEach(async () => {
    await a.reset();
    await b.reset();
    vi.useFakeTimers();
    trackAsyncWork();
    // Hidden: no cycle runs on its own (startup, timer) behind a test's back.
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    hub = new MemoryRoomHub();
    network = new FakeLinkNetwork();
    box = new MemoryMailbox();
    wrapHost = (r) => r;
    wrapJoiner = (r) => r;
    linkFactory = network.factory;
    group = await generateGroupKey();
    keys = await deriveSyncKeys(group);
    code = await pairingCode(group);
    A = side(a, COMPANY_A);
    B = side(b, null);
    await setUpA();
  });
  afterEach(() => {
    for (const s of [A, B]) s.injector.destroy();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A: the company, sync on as "Caja 1" with punto de venta 3, a group that knows "Caja 2", and data to copy. */
  async function setUpA(): Promise<void> {
    await new CompanyRepo(a.db).save(COMPANY_A);
    await a.db.save(async (tx) => {
      const t = inTransaction(tx);
      await new SettingsRepo(t).set(MAILBOX_SETTING, { env: 'homo', cuit: CUIT });
      await new SyncRepo(t).enable('Caja 1', 3, 'homo', { registerId: TEST_IDS[0] });
    });
    await A.keys.putIdentity(await testIdentity(TEST_IDS[0]));
    // Stored once sync is on: a key stored with sync off is an orphan to SyncService.refresh (turnOn and a join
    // store theirs under storingGroupKey).
    A.keys.keys.set('real', group);
    const caja2: SyncEvent = { seq: 1, hlc: `${String(Date.now() - 60_000).padStart(15, '0')}.000000.${X}`, kind: 'register', entityId: X, payload: { name: 'Caja 2', puntoVenta: 4 } };
    expect((await new SyncRepo(a.db).applyRemote(X, await signEvents(await testIdentity(X), [caja2]), 3)).conflicts).toEqual([]);
    const products = new ProductRepo(a.db);
    await products.upsert({ code: 'YER-1', barcode: '7790001', description: 'Yerba 1 kg', price: 485_000, iva: { kind: 'gravado', ivaId: 5 }, category: null });
    await products.upsert({ code: 'AZU-1', barcode: null, description: 'Azúcar 1 kg', price: 120_000, iva: { kind: 'gravado', ivaId: 4 }, category: null });
    await new ClientRepo(a.db).upsert({
      docTipo: 80,
      docNro: '30712345678',
      razonSocial: 'Ferretería El Tornillo',
      condicionIvaReceptorId: 1,
      domicilio: null,
      email: null,
    });
    const invoices = new InvoiceRepo(a.db);
    const inv = await invoices.insertPending(invoice);
    await invoices.setNumber(inv.id, 1);
    await invoices.markAuthorized(inv.id, { cae: '76123456789012', caeVto: '2026-12-17', observations: [], qrUrl: null });
    A.company.set(COMPANY_A);
    await A.sync.refresh();
  }

  const aId = async () => (await new SyncRepo(a.db).state())!.registerId;

  async function startHost(): Promise<{ host: PairingHost; phases: HostPhase[] }> {
    const phases: HostPhase[] = [];
    const host = await A.pairing.host((p) => phases.push(p));
    await host.start();
    return { host, phases };
  }

  /** B joins with `pairing`; `name` is what its join form says (null: left as prefilled, so it is numbered). */
  function startJoin(pairing = code, name: string | null = null) {
    const phases: JoinPhase[] = [];
    return Object.assign(settled<JoinSummary>(B.pairing.join(pairing, name, (p) => phases.push(p))), { phases });
  }

  /** What B stores of a pairing: nothing at all after a failure. */
  async function expectNothingStoredOnB(): Promise<void> {
    expect(await new CompanyRepo(b.db).get()).toBeNull();
    expect(await new SyncRepo(b.db).state()).toBeNull();
    expect(await b.db.query('select register_id from sync_register')).toEqual([]);
    expect(await b.db.query('select 1 from sync_event')).toEqual([]);
    expect(await new SettingsRepo(b.db).get(MAILBOX_SETTING)).toBeNull();
    expect(await new SettingsRepo(b.db).get(PV_PENDING_SETTING)).toBeNull();
    expect(await b.db.query('select 1 from product')).toEqual([]);
    expect(B.keys.keys.has('real')).toBe(false);
  }

  const memberLink = () => network.links().find((l) => l.selfId === MEMBER_ID && l.state !== 'closed');
  const joinerLink = () => network.links().find((l) => l.selfId !== MEMBER_ID && l.state !== 'closed');
  const typeOf = (m: unknown) => (m as { type?: unknown } | null)?.type;
  const fromMember = () => network.sent.filter((s) => s.from === MEMBER_ID);

  it('B joins with the group code: A is asked and nothing reaches B before Permitir', async () => {
    // B's local default client (Consumidor final) never syncs, and is not counted as copied.
    await new ClientRepo(b.db).upsert({ docTipo: 99, docNro: '0', razonSocial: 'Consumidor final', condicionIvaReceptorId: 5, domicilio: null, email: null, isDefault: true });
    const { host, phases: hostPhases } = await startHost();
    expect(hostPhases).toEqual(['waiting']);
    expect(hub.isOpen(keys.roomId)).toBe(true);
    const join = startJoin();
    await advanceUntil(() => hostPhases.at(-1) === 'asking' && join.phases.at(-1) === 'waiting_consent', JOIN_CONNECT_MS);
    expect(join.phases).toEqual(['connecting', 'waiting_consent']);

    // Nothing is sent before "Permitir", however long A takes.
    await advance(60_000);
    expect(fromMember()).toEqual([]);
    expect(join.done).toBe(false);
    expect(await new CompanyRepo(b.db).get()).toBeNull();
    expect(await new SyncRepo(b.db).state()).toBeNull();
    expect(B.keys.keys.has('real')).toBe(false);

    void host.allow();
    await advanceUntil(() => join.done && hostPhases.at(-1) === 'done', 60_000);
    expect(join.error).toBeUndefined();
    expect(join.phases).toEqual(['connecting', 'waiting_consent', 'receiving']);
    expect(hostPhases).toEqual(['waiting', 'asking', 'sending', 'done']);

    // The empresa, the environment, the mailbox it syncs on and the pending punto de venta.
    expect(await new CompanyRepo(b.db).get()).toEqual({ ...EMPRESA, environment: 'homo', puntoVenta: 1 });
    expect(B.company()).toEqual({ ...EMPRESA, environment: 'homo', puntoVenta: 1 });
    expect(await new SettingsRepo(b.db).get(MAILBOX_SETTING)).toEqual({ env: 'homo', cuit: CUIT });
    expect(await new SettingsRepo(b.db).get(PV_PENDING_SETTING)).toBe(true);
    // A's products, clients and invoice copies.
    const codes = async (m: MemoryDb) => (await m.db.query<{ code: string }>('select code from product order by code')).map((r) => r.code);
    expect(await codes(b)).toEqual(await codes(a));
    expect(await b.db.query('select razon_social from client where not is_default')).toEqual([{ razon_social: 'Ferretería El Tornillo' }]);
    expect(await b.db.query('select nro, pto_vta, synced_from::text as synced_from from invoice')).toEqual([{ nro: 1, pto_vta: 3, synced_from: await aId() }]);
    // Its own register: "Caja 3" (A knew 2), no punto de venta yet; the group's others as A announced them.
    const registers = await new SyncRepo(b.db).registers();
    expect(registers.map((r) => [r.name, r.puntoVenta, r.self])).toEqual([
      ['Caja 3', null, true],
      ['Caja 1', 3, false],
      ['Caja 2', 4, false],
    ]);
    // The group key, and the waiting state: no certificate yet.
    const raw = async (k: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', k));
    expect(await raw(B.keys.keys.get('real')!)).toEqual(await raw(group));
    expect(B.sync.waiting()).toBe('certificate');
    expect(join.value).toEqual({ products: 2, clients: 1, invoices: 1, fromName: 'Caja 1' });
    // The room closes after a successful pairing; the link is gone.
    expect(hub.isOpen(keys.roomId)).toBe(false);
    expect(network.links().every((l) => l.state === 'closed')).toBe(true);
    expect(network.errors).toEqual([]);
  });

  it("a snapshot event of register W stamped 11 minutes ahead leaves B's have()[W] unraised after the join", async () => {
    const { host, phases: hostPhases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => hostPhases.at(-1) === 'asking', JOIN_CONNECT_MS);
    const ahead = `${String(Date.now() + 11 * 60_000).padStart(15, '0')}.000000.${W}`;
    const payload = { id: crypto.randomUUID(), code: 'ADELANTADO', barcode: null, description: 'Del futuro', price: 100, iva_kind: 'exento', iva_id: null, category: null, active: true };
    const [event] = await signEvents(await testIdentity(W), [
      {
        seq: 5,
        kind: 'product',
        entityId: payload.id,
        hlc: ahead,
        payload: { ...payload, clocks: Object.fromEntries(Object.keys(payload).filter((k) => k !== 'id').map((k) => [k, ahead])) },
      },
    ]);
    const row: RemoteEvent = { registerId: W, event };
    // On the way to B, A's snapshot says it covers W up to 5 and carries W's row.
    network.tamper(MEMBER_ID, joinerLink()!.selfId, (m) => {
      const msg = m as Record<string, unknown>;
      if (msg['type'] === 'snapshot-begin') return { ...msg, vector: { ...(msg['vector'] as object), [W]: 5 }, rows: (msg['rows'] as number) + 1 };
      if (msg['type'] === 'snapshot-rows') return { ...msg, rows: [...(msg['rows'] as RemoteEvent[]), row] };
      return m;
    });
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
    const have = await new SyncRepo(b.db).have();
    // Coverage rose to the vector for X and A, not for W: W's events must still come (and wait until due).
    expect(have[X]).toBe(1);
    expect(have[await aId()]).toBeGreaterThan(1);
    expect(have[W]).toBe(0);
    expect(await b.db.query("select 1 from product where code = 'ADELANTADO'")).toEqual([]);
  });

  it('B takes a key of its own, and everything it copied is signed by the register that wrote it', async () => {
    const { host, phases: hostPhases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => hostPhases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    const self = (await new SyncRepo(b.db).state())!.registerId;
    expect(isSignedId(self)).toBe(true);
    expect(B.keys.identities.get(self)?.id).toBe(self);
    const snap = await new SyncRepo(b.db).snapshot();
    const copied = [...snap.registerEvents, ...snap.rows].filter((r) => r.registerId !== self);
    expect(new Set(copied.map((r) => r.registerId))).toEqual(new Set([await aId(), X]));
    expect(copied.map((r) => r.event.kind)).toEqual(expect.arrayContaining(['register', 'product', 'client', 'invoice']));
    for (const r of copied) expect(await verifyEvents(r.registerId, [r.event])).toBe(true);
  });

  it("a host that changes another register's data on the way fails the join, and B stores nothing", async () => {
    const { host, phases: hostPhases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => hostPhases.at(-1) === 'asking', JOIN_CONNECT_MS);
    network.tamper(MEMBER_ID, joinerLink()!.selfId, (m) => {
      const msg = m as Record<string, unknown>;
      if (msg['type'] !== 'snapshot-registers') return m;
      const events = (msg['events'] as RemoteEvent[]).map((r) => (r.registerId === X ? { ...r, event: { ...r.event, payload: { ...r.event.payload, puntoVenta: 9 } } } : r));
      return { ...msg, events };
    });
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toMatchObject({ name: 'SnapshotError', code: 'forged' });
    await expectNothingStoredOnB();
  });

  it('Rechazar: B fails with rejected and stores nothing (no company, no sync_state, no group key)', async () => {
    const { host, phases: hostPhases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => hostPhases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.reject();
    await advanceUntil(() => join.done, 10_000);
    expect(join.error).toBeInstanceOf(PairingError);
    expect((join.error as PairingError).code).toBe('rejected');
    expect(hostPhases.at(-1)).toBe('rejected');
    expect(fromMember().map((s) => typeOf(s.message))).toEqual(['pair-reject']);
    await expectNothingStoredOnB();
    await advanceUntil(() => !hub.isOpen(keys.roomId), 10_000);
    expect(network.errors).toEqual([]);
  });

  it('no answer within 30 s: connect_timeout, nothing stored anywhere', async () => {
    const empty = async (after: string | null): Promise<RoomPage> => ({ signals: [], cursor: after, more: false });
    // A's room is open, but A never reads B's offer.
    wrapHost = (r) => ({ ...r, poll: empty });
    const { host, phases: hostPhases } = await startHost();
    const registersBefore = await new SyncRepo(a.db).registers();
    const started = Date.now();
    const join = startJoin();
    await advanceUntil(() => join.done, JOIN_CONNECT_MS + 2_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(JOIN_CONNECT_MS);
    expect((join.error as PairingError).code).toBe('connect_timeout');
    await expectNothingStoredOnB();
    expect(await new SyncRepo(a.db).registers()).toEqual(registersBefore);
    expect(hostPhases).toEqual(['waiting']);
    await host.cancel();
  });

  it('a code with no open room: no_room', async () => {
    const join = startJoin();
    await advanceUntil(() => join.done, 5_000);
    expect((join.error as PairingError).code).toBe('no_room');
    await expectNothingStoredOnB();
  });

  it("a host browser that gathers no ICE candidate: A ends in no_direct and closes the room; B fails with host_left", async () => {
    network.gatherNothing((l) => l.selfId === MEMBER_ID);
    const { phases: hostPhases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => join.done && hostPhases.at(-1) === 'no_direct', JOIN_CONNECT_MS);
    expect(hostPhases).toEqual(['waiting', 'no_direct']);
    expect(hub.isOpen(keys.roomId)).toBe(false);
    expect((join.error as PairingError).code).toBe('host_left');
    await expectNothingStoredOnB();
  });

  it('a joiner browser that gathers no ICE candidate: B fails with no_direct and stores nothing', async () => {
    network.gatherNothing((l) => l.selfId !== MEMBER_ID);
    const { host } = await startHost();
    const join = startJoin();
    await advanceUntil(() => join.done, JOIN_CONNECT_MS);
    expect((join.error as PairingError).code).toBe('no_direct');
    await expectNothingStoredOnB();
    await host.cancel();
  });

  it('a link that never opens though both sides gathered candidates: A ends in unreachable, B in connect_timeout', async () => {
    network.blockAll();
    const { phases: hostPhases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => join.done && hostPhases.at(-1) === 'unreachable', JOIN_CONNECT_MS + 10_000);
    expect(hostPhases).toEqual(['waiting', 'unreachable']);
    expect(hub.isOpen(keys.roomId)).toBe(false);
    expect((join.error as PairingError).code).toBe('connect_timeout');
    await expectNothingStoredOnB();
  });

  it('A cancels after B offered: B fails with host_left, not no_room', async () => {
    let hold = true;
    // B reads nothing until A has cancelled: its offer is stored, and its next read finds the room closed.
    wrapJoiner = (r) => ({ ...r, poll: async (after) => (hold ? { signals: [], cursor: after, more: false } : r.poll(after)) });
    const { host } = await startHost();
    const join = startJoin();
    await advanceUntil(() => network.links().some((l) => l.selfId === MEMBER_ID), 10_000);
    await host.cancel();
    hold = false;
    await advanceUntil(() => join.done, JOIN_CONNECT_MS);
    expect((join.error as PairingError).code).toBe('host_left');
  });

  it('the link closing mid-transfer: cut, and B stores nothing; joining again works', async () => {
    const first = await startHost();
    const join = startJoin();
    await advanceUntil(() => first.phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    // A's tab closes once B has the rows, before the end.
    const joinerId = joinerLink()!.selfId;
    network.tamper(MEMBER_ID, joinerId, (m) => (typeOf(m) === 'snapshot-end' ? null : m));
    void first.host.allow();
    await advanceUntil(() => fromMember().some((s) => typeOf(s.message) === 'snapshot-end'), 10_000);
    await advance(1_000);
    expect(join.phases.at(-1)).toBe('receiving');
    memberLink()!.close();
    await advanceUntil(() => join.done, 5_000);
    expect((join.error as PairingError).code).toBe('cut');
    expect(first.phases.at(-1)).toBe('failed');
    await expectNothingStoredOnB();
    expect(hub.isOpen(keys.roomId)).toBe(false);

    // Joining again: a new opening on A, the same code on B.
    network.tamper(MEMBER_ID, joinerId, null);
    const second = await startHost();
    const again = startJoin();
    await advanceUntil(() => second.phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void second.host.allow();
    await advanceUntil(() => again.done, 60_000);
    expect(again.error).toBeUndefined();
    expect(again.value).toEqual({ products: 2, clients: 1, invoices: 1, fromName: 'Caja 1' });
    expect((await new SyncRepo(b.db).registers()).map((r) => r.name)).toEqual(['Caja 3', 'Caja 1', 'Caja 2']);
    expect(B.keys.keys.has('real')).toBe(true);
  });

  it("the name typed on B's join form names its register; one that is empty or too long is refused before anything is stored", async () => {
    for (const bad of ['   ', 'x'.repeat(41)]) {
      const refused = startJoin(code, bad);
      await advanceUntil(() => refused.done, 1_000);
      expect(refused.error).toBeInstanceOf(SyncSetupError);
      await expectNothingStoredOnB();
    }
    const { host, phases } = await startHost();
    const join = startJoin(code, '  Caja depósito  ');
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
    expect((await new SyncRepo(b.db).registers()).map((r) => [r.name, r.self])).toEqual([
      ['Caja depósito', true],
      ['Caja 1', false],
      ['Caja 2', false],
    ]);
  });

  it('a save that fails on B stores nothing: the transaction rolls back and the group key is taken out again', async () => {
    const errors = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const db = B.injector.get(Database);
    // The disk refuses the commit: everything the join wrote in its transaction rolls back.
    vi.spyOn(db, 'save').mockImplementationOnce(<T>(fn: (tx: Parameters<Parameters<typeof db.save>[0]>[0]) => Promise<T>) =>
      b.db.save(async (tx) => {
        await fn(tx);
        // The group key is already stored when the transaction runs (stored first, taken out on failure).
        expect(B.keys.keys.has('real')).toBe(true);
        throw new DOMException('The quota was exceeded', 'QuotaExceededError');
      }),
    );
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done && phases.at(-1) === 'failed', 60_000);
    expect(join.error).toBeInstanceOf(DOMException);
    await expectNothingStoredOnB();
    // B never confirmed: A says the pairing failed, and the room is closed.
    expect(network.sent.filter((s) => typeOf(s.message) === 'snapshot-done')).toEqual([]);
    expect(hub.isOpen(keys.roomId)).toBe(false);
    errors.mockRestore();
  });

  it('A refuses to host while it needs a resync itself (its history expired): it has no complete group to give', async () => {
    await new SyncRepo(a.db).setResyncNeeded(await aId(), true);
    await expect(A.pairing.host()).rejects.toBeInstanceOf(SyncSetupError);
    expect(hub.isOpen(keys.roomId)).toBe(false);

    // Once a resync cleared it, A hosts again.
    await new SyncRepo(a.db).setResyncNeeded(await aId(), false);
    const { host, phases } = await startHost();
    expect(phases).toEqual(['waiting']);
    expect(hub.isOpen(keys.roomId)).toBe(true);
    await host.cancel();
  });

  it('a kept room keeps its expiry: opened 4 minutes earlier, the host ends 6 minutes later', async () => {
    // Another tab of A opened the room 4 minutes ago and never closed it: opening it again keeps it, and its expiry.
    await hub.host(keys.roomId).open();
    const opened = Date.now();
    await advance(4 * 60_000);
    // A's reads never see the server's expiry here: only A's own timer can end the pairing.
    wrapHost = (r) => ({ ...r, poll: async (after) => ({ signals: [], cursor: after, more: false }) });
    const { host, phases } = await startHost();
    expect(host.expiresAt).toBe(opened + PAIRING_MS);
    await advance(6 * 60_000 - 1_000);
    expect(phases).toEqual(['waiting']);
    await advance(1_000);
    expect(phases).toEqual(['waiting', 'expired']);
    expect(Date.now() - opened).toBe(PAIRING_MS);
  });

  it("signals not sealed with the pair key under this room's AAD are dropped: the signals key, another room's AAD, another group's key", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { host, phases } = await startHost();
    const other = await deriveSyncKeys(await generateGroupKey());
    const offer = () => ({
      kind: 'offer' as const,
      session: crypto.randomUUID(),
      at: Date.now(),
      sdp: 'fake:offer',
      salt: toBase64(crypto.getRandomValues(new Uint8Array(LIVE_SALT_BYTES))),
      joinerId: crypto.randomUUID(),
    });
    const aad = roomSignalAad(keys.roomId, 'joiner', 'offer');
    const wrong = [
      await sealSignal(keys.signals, aad, offer()),
      await sealSignal(keys.pair, roomSignalAad(other.roomId, 'joiner', 'offer'), offer()),
      await sealSignal(other.pair, aad, offer()),
    ];
    for (const sealed of wrong) await hub.joiner(keys.roomId).send('offer', sealed);
    await advance(2 * HOST_POLL_MS);
    // None of them is answered: no link, still waiting.
    expect(network.links()).toEqual([]);
    expect(phases).toEqual(['waiting']);
    // Said once, in fixed words: never the signal, its ciphertext or what it carries.
    const dropped = warn.mock.calls.filter((c) => c[0] === '[pairing] a signal did not open with the pairing key and was dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toHaveLength(1);
    const logged = JSON.stringify(warn.mock.calls);
    for (const sealed of wrong) expect(logged).not.toContain(sealed.ct);
    expect(logged).not.toContain('fake:offer');

    // The group's own register still pairs.
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
    warn.mockRestore();
  });

  it('a failure after everything is stored (re-reading the company or the sync state) does not fail the join', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(B.workspace, 'refreshCompany').mockRejectedValueOnce(new Error('read failed for 20111111112'));
    vi.spyOn(B.sync, 'refresh').mockRejectedValueOnce(new Error('read failed for Almacén Don José'));
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done && phases.at(-1) === 'done', 60_000);
    expect(join.error).toBeUndefined();
    expect(join.value).toEqual({ products: 2, clients: 1, invoices: 1, fromName: 'Caja 1' });
    expect(await new SyncRepo(b.db).state()).not.toBeNull();
    expect(B.keys.keys.has('real')).toBe(true);
    // Logged by name only.
    expect(errors).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/20111111112|Almacén/);
    errors.mockRestore();
  });

  it('a refresh while the join stores everything never takes its group key for an orphan', async () => {
    const db = B.injector.get(Database);
    // Another reason to re-read the sync state (a company change, a cycle) arrives just as the join's transaction runs:
    // the key is stored and sync not on yet.
    vi.spyOn(db, 'save').mockImplementationOnce(async <T>(fn: (tx: Parameters<Parameters<typeof db.save>[0]>[0]) => Promise<T>) => {
      expect(B.keys.keys.has('real')).toBe(true);
      await B.sync.refresh();
      return b.db.save(fn);
    });
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
    expect(B.keys.keys.has('real')).toBe(true);
    expect(await new SyncRepo(b.db).state()).not.toBeNull();
  });

  it('a save that committed before it failed keeps the group key: sync is on and needs it', async () => {
    const db = B.injector.get(Database);
    // The transaction commits, then writing it to IndexedDB fails.
    vi.spyOn(db, 'save').mockImplementationOnce(async <T>(fn: (tx: Parameters<Parameters<typeof db.save>[0]>[0]) => Promise<T>) => {
      await b.db.save(fn);
      throw new DOMException('The write to disk failed', 'UnknownError');
    });
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeInstanceOf(DOMException);
    expect(await new SyncRepo(b.db).state()).not.toBeNull();
    expect(B.keys.keys.has('real')).toBe(true);
  });

  it('pressing Permitir twice sends one transfer', async () => {
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    void host.allow();
    await advanceUntil(() => join.done && phases.at(-1) === 'done', 60_000);
    void host.allow();
    await advance(2_000);
    expect(fromMember().filter((s) => typeOf(s.message) === 'snapshot-begin')).toHaveLength(1);
    expect(phases).toEqual(['waiting', 'asking', 'sending', 'done']);
    expect(join.error).toBeUndefined();
  });

  it('a second joiner gets no answer while the first pairs', async () => {
    const { host, phases } = await startHost();
    const join = startJoin();
    await advance(1_000);
    const secondPhases: JoinPhase[] = [];
    const second = settled(
      new PairingJoiner({ room: hub.joiner(keys.roomId), roomId: keys.roomId, keys, groupKey: group, linkFactory: network.factory, onPhase: (p) => secondPhases.push(p) }).run(),
    );
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    // A answered the first offer only: one link on A's side.
    expect(network.links().filter((l) => l.selfId === MEMBER_ID)).toHaveLength(1);
    await advanceUntil(() => second.done, JOIN_CONNECT_MS + 2_000);
    expect((second.error as PairingError).code).toBe('connect_timeout');
    expect(secondPhases).toEqual(['connecting']);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
    expect(network.links().filter((l) => l.selfId === MEMBER_ID)).toHaveLength(1);
  });

  it('the room closes after a successful pairing, on Cancelar, and after 10 minutes', async () => {
    const closes: number[] = [];
    wrapHost = (r) => ({
      ...r,
      close: () => {
        closes.push(Date.now());
        return r.close();
      },
    });
    // After a successful pairing.
    const paired = await startHost();
    const join = startJoin();
    await advanceUntil(() => paired.phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void paired.host.allow();
    await advanceUntil(() => join.done && paired.phases.at(-1) === 'done', 60_000);
    await settle();
    expect(closes).toHaveLength(1);
    expect(hub.isOpen(keys.roomId)).toBe(false);

    // On Cancelar.
    const cancelled = await startHost();
    expect(hub.isOpen(keys.roomId)).toBe(true);
    await advance(5_000);
    await cancelled.host.cancel();
    expect(cancelled.phases).toEqual(['waiting', 'cancelled']);
    expect(closes).toHaveLength(2);
    expect(hub.isOpen(keys.roomId)).toBe(false);

    // After 10 minutes: A deletes the room itself (the server's expiry is only the backstop, so A's reads here never
    // see it).
    const inner = wrapHost;
    wrapHost = (r) => ({ ...inner(r), poll: async (after) => ({ signals: [], cursor: after, more: false }) });
    const expired = await startHost();
    const opened = Date.now();
    await advance(PAIRING_MS - 1_000);
    expect(expired.phases).toEqual(['waiting']);
    await advance(1_000);
    expect(expired.phases).toEqual(['waiting', 'expired']);
    expect(closes).toHaveLength(3);
    expect(closes[2] - opened).toBe(PAIRING_MS);
    expect(hub.isOpen(keys.roomId)).toBe(false);
    // Nothing happens after the end: no poll, no second close.
    await advance(30_000);
    expect(closes).toHaveLength(3);
  });

  it('host and joiner stay under 60 room requests a minute through a handshake with 6 ICE batches per side', async () => {
    const requests: { side: 'member' | 'joiner'; what: 'send' | 'poll'; at: number }[] = [];
    const counting = <T extends RoomTransport>(r: T, s: 'member' | 'joiner'): T => ({
      ...r,
      send: (kind, sealed) => {
        requests.push({ side: s, what: 'send', at: Date.now() });
        return r.send(kind, sealed);
      },
      poll: (after) => {
        requests.push({ side: s, what: 'poll', at: Date.now() });
        return r.poll(after);
      },
    });
    wrapHost = (r) => counting(r, 'member');
    wrapJoiner = (r) => counting(r, 'joiner');
    // Each side sends six ICE batches, as a device with several interfaces can.
    linkFactory = (o) =>
      network.factory({
        ...o,
        sendSignal: async (s) => {
          if (s.kind !== 'ice') return o.sendSignal(s);
          for (let i = 0; i < 6; i++) await o.sendSignal(s);
        },
      });
    const { host, phases } = await startHost();
    await advance(30_000);
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
    expect(requests.filter((r) => r.what === 'send').map((r) => r.side)).toEqual([...Array(7).fill('joiner'), ...Array(7).fill('member')]);
    // Over any minute, both sides together (the room's own window counts both).
    const most = Math.max(...requests.map((r) => requests.filter((q) => q.at >= r.at && q.at < r.at + 60_000).length));
    expect(most).toBeLessThan(60);
    // The pace: A every 4 s, B every 3 s while it waits for the answer.
    const polls = (s: 'member' | 'joiner') => requests.filter((r) => r.side === s && r.what === 'poll').map((r) => r.at);
    expect(new Set(polls('member').slice(1).map((t, i) => t - polls('member')[i]))).toEqual(new Set([4_000]));
    expect(polls('joiner').length).toBeGreaterThan(0);
    expect(polls('joiner').slice(1).every((t, i) => t - polls('joiner')[i] === JOINER_POLL_MS)).toBe(true);
  });

  it('a rate_limited room answer backs off 5 s, then 10 s, and the pairing still completes; a success resets the back-off', async () => {
    const polls: number[] = [];
    wrapJoiner = (r) => ({
      ...r,
      poll: async (after) => {
        polls.push(Date.now());
        if (polls.length <= 2) throw new SyncTransportError('rate_limited', 'x');
        // The third answer succeeds without the answer in it yet.
        if (polls.length === 3) return { signals: [], cursor: after, more: false };
        return r.poll(after);
      },
    });
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    // B's run starts (its link is created, its offer posted) once the code's keys are derived.
    const started = network.links().find((l) => l.selfId !== MEMBER_ID)!.createdAt;
    expect(polls.length).toBeGreaterThanOrEqual(4);
    expect(polls[0] - started).toBe(JOINER_POLL_MS);
    expect(polls.slice(1, 4).map((t, i) => t - polls[i])).toEqual([PAIR_BACKOFF_MS[0], PAIR_BACKOFF_MS[1], JOINER_POLL_MS]);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
  });

  it('a send answered 429 is retried with the same sealed body after the back-off', async () => {
    const sends: { kind: string; iv: string; ct: string; at: number }[] = [];
    let refused = false;
    wrapHost = (r) => ({
      ...r,
      send: async (kind, sealed) => {
        sends.push({ kind, ...sealed, at: Date.now() });
        if (!refused) {
          refused = true;
          throw new SyncTransportError('rate_limited', 'x');
        }
        return r.send(kind, sealed);
      },
    });
    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    expect(sends[0].kind).toBe('answer');
    expect(sends[1]).toEqual({ ...sends[0], at: sends[0].at + PAIR_BACKOFF_MS[0] });
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();
  });

  it('a conflict from the room fails B with busy, and so do rate_limited answers until the 30 s connect deadline; B stores nothing', async () => {
    const { host } = await startHost();
    // The room took its 20 signals.
    wrapJoiner = (r) => ({
      ...r,
      send: async () => {
        throw new SyncTransportError('conflict', 'x');
      },
    });
    const full = startJoin();
    await advanceUntil(() => full.done, 5_000);
    expect((full.error as PairingError).code).toBe('busy');
    await expectNothingStoredOnB();

    // Every poll answered 429 until the connect deadline.
    wrapJoiner = (r) => ({
      ...r,
      poll: async () => {
        throw new SyncTransportError('rate_limited', 'x');
      },
    });
    const started = Date.now();
    const limited = startJoin();
    await advanceUntil(() => limited.done, JOIN_CONNECT_MS + 2_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(JOIN_CONNECT_MS);
    expect((limited.error as PairingError).code).toBe('busy');
    await expectNothingStoredOnB();
    await host.cancel();
  });

  it('after B saves a punto de venta and gets a certificate, its first cycle announces its punto de venta and pulls from A\'s cursor', async () => {
    // A synced before: it has a cursor, and the mailbox holds its events.
    await A.sync.syncNow();
    expect(A.sync.lastError()).toBeNull();
    const cursorA = (await new SyncRepo(a.db).state())!.pullCursor;
    expect(cursorA).not.toBeNull();

    const { host, phases } = await startHost();
    const join = startJoin();
    await advanceUntil(() => phases.at(-1) === 'asking', JOIN_CONNECT_MS);
    void host.allow();
    await advanceUntil(() => join.done, 60_000);
    expect(join.error).toBeUndefined();

    // Waiting: no cycle reaches the mailbox.
    await B.sync.syncNow();
    expect(B.pulls).toEqual([]);
    expect(B.sync.waiting()).toBe('certificate');
    B.cert.on = true;
    await B.sync.syncNow();
    expect(B.sync.waiting()).toBe('punto_venta');
    expect(B.pulls).toEqual([]);

    // The cashier saves punto de venta 5.
    await savePuntoVenta(B.injector.get(Database), B.company()!, 5);
    B.company.set({ ...B.company()!, puntoVenta: 5 });
    TestBed.tick();
    await B.sync.refresh();
    expect(B.sync.waiting()).toBeNull();
    await B.sync.syncNow();
    expect(B.sync.lastError()).toBeNull();
    expect(B.pulls[0]).toEqual({ after: cursorA, overlap: true });
    const self = (await new SyncRepo(b.db).registers()).find((r) => r.self)!;
    expect([self.name, self.puntoVenta]).toEqual(['Caja 3', 5]);

    // A hears of it at its next cycle: "Caja 3" with punto de venta 5.
    await A.sync.syncNow();
    expect(A.sync.registers().map((r) => [r.name, r.puntoVenta])).toEqual([
      ['Caja 1', 3],
      ['Caja 2', 4],
      ['Caja 3', 5],
    ]);
  });
});
