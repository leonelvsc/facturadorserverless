import { EnvironmentInjector, createEnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { relayRefusalMessage } from '../afip/relay-signature';
import { KEY_STORE } from '../core/key-store-token';
import { WorkspaceService } from '../core/workspace';
import { Database, inTransaction } from '../data/database';
import { MemoryDb, openMemoryDb } from '../data/memory-db.spec-util';
import { MIGRATIONS } from '../data/migrations';
import type { Company, Workspace } from '../data/models';
import { ProductRepo } from '../data/repos/product-repo';
import { SettingsRepo } from '../data/repos/settings-repo';
import { FORMER_REGISTERS_SETTING, PV_PENDING_SETTING, SyncRepo } from '../data/repos/sync-repo';
import { exportDatabaseSql, restoreDatabaseSql } from '../features/backup/sql-export';
import { savePuntoVenta } from '../features/setup/point-of-sale-picker';
import { retentionFloorCursor } from './mailbox-cursor';
import { MemoryMailbox } from './memory-mailbox';
import { isSignedId, signEvents, verifyEvents } from './register-identity';
import { RelayMailbox, SyncTransportError } from './relay-mailbox';
import {
  BundleDecryptError,
  decryptBundle,
  encryptBundle,
  generateGroupKey,
  keyFromPairingCode,
  pairingCode,
  PairingCodeError,
} from './sync-crypto';
import { bundleAadV2, deriveSyncKeys } from './sync-keys';
import {
  MAILBOX_SETTING,
  type MailboxTarget,
  MissingGroupKeyError,
  MissingRegisterKeyError,
  SYNC_CHANNEL,
  SYNC_INTERVAL_MS,
  SYNC_KEY_STORE,
  SYNC_MAILBOX,
  SYNC_MIN_GAP_MS,
  SYNC_REQUEST_TIMEOUT_MS,
  SyncCancelledError,
  SyncService,
  SyncSetupError,
  defaultMailbox,
  syncCycle,
} from './sync-service';
import type { IncomingBundle, Mailbox, OutgoingBundle, PullResult, SyncEvent } from './sync-types';
import { FakeBus, memoryKeys } from './tab-doubles.spec-util';
import { TEST_IDS, testIdentity } from './test-registers.spec-util';
import { HISTORY_EXPIRED } from './transport-error';

const COMPANY = { cuit: '20111111112', environment: 'homo', puntoVenta: 3 } as Company;

/** This register (its key is in `keys`), another one, and the id this one takes when turned on again behind the service's back. */
const [SELF, OTHER, AGAIN] = TEST_IDS;
/** A register id from before signatures. */
const OLD_OTHER = '6f1c1b8e-0000-4000-8000-000000000002';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A MemoryMailbox that remembers what was pushed, which cursors were pulled (with or without overlap) and the ids each
 * pull served. `expired` answers every pull like a mailbox whose history is gone (410 cursor_expired); bundles whose
 * id is in `tamperOnOverlap` are served by an overlap pull with a ciphertext that no longer opens.
 */
class RecordingMailbox extends MemoryMailbox {
  readonly pushes: OutgoingBundle[] = [];
  readonly pulls: (string | null)[] = [];
  readonly overlaps: boolean[] = [];
  readonly served: string[][] = [];
  expired = false;
  tamperOnOverlap = new Set<string>();
  override async push(b: OutgoingBundle): Promise<void> {
    this.pushes.push(b);
    await super.push(b);
  }
  override async pull(after: string | null, limit?: number, opts?: { overlap?: boolean }): Promise<PullResult> {
    this.pulls.push(after);
    this.overlaps.push(opts?.overlap === true);
    if (this.expired) throw new SyncTransportError('cursor_expired', HISTORY_EXPIRED);
    const page = await super.pull(after, limit, opts);
    this.served.push(page.bundles.map((b) => b.id));
    if (!opts?.overlap) return page;
    return { ...page, bundles: page.bundles.map((b) => (this.tamperOnOverlap.has(b.id) ? { ...b, ct: GARBAGE_CT } : b)) };
  }
}

/** A ciphertext no key opens (it is shorter than an AES-GCM tag plus a gzip header). */
const GARBAGE_CT = 'AAAAAAAAAAAAAAAAAAAAAAAA';
const DAY_MS = 86_400_000;
/** A time (ms) and a document id as the function writes a cursor: `<seconds>.<nanos>.<id>`. */
const relayCursor = (ms: number, id: string) => `${Math.floor(ms / 1000)}.${(ms % 1000) * 1_000_000}.${id}`;

/**
 * The function's paging in memory (functions/src/mailbox.ts and wire.ts): (at, id) order, `<seconds>.<nanos>.<id>`
 * cursors, 410 cursor_expired for a cursor older than 180 days, an overlap pull from 5 s before the cursor, and a final
 * page whose cursor moves up to a minute ago.
 */
class RelayLikeMailbox implements Mailbox {
  readonly bundles: IncomingBundle[] = [];
  readonly pulls: { after: string | null; overlap: boolean }[] = [];
  constructor(private readonly now: () => number = () => Date.now()) {}

  async push(b: OutgoingBundle): Promise<void> {
    this.seed([{ ...b, id: `${b.registerId}-${b.fromSeq}-${b.toSeq}`, at: new Date(this.now()).toISOString() }]);
  }

  seed(bundles: IncomingBundle[]): void {
    for (const b of bundles) if (!this.bundles.some((x) => x.id === b.id)) this.bundles.push({ ...b });
    this.bundles.sort((x, y) => Date.parse(x.at) - Date.parse(y.at) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  }

  async pull(after: string | null, limit = 50, opts: { overlap?: boolean } = {}): Promise<PullResult> {
    this.pulls.push({ after, overlap: opts.overlap === true });
    const now = this.now();
    const m = after === null ? null : /^(\d+)\.(\d+)\.([A-Za-z0-9-]+)$/.exec(after);
    if (after !== null && m === null) throw new SyncTransportError('http', 'El servidor de sincronización respondió con el error 400.');
    const c = m === null ? null : { ms: Number(m[1]) * 1000 + Math.floor(Number(m[2]) / 1_000_000), id: m[3] };
    if (c !== null && c.ms < now - 180 * DAY_MS) throw new SyncTransportError('cursor_expired', HISTORY_EXPIRED);
    const at = (b: IncomingBundle) => Date.parse(b.at);
    const index = (test: (b: IncomingBundle) => boolean) => {
      const i = this.bundles.findIndex(test);
      return i < 0 ? this.bundles.length : i;
    };
    const start =
      c === null ? 0 : opts.overlap ? index((b) => at(b) >= c.ms - 5_000) : index((b) => at(b) > c.ms || (at(b) === c.ms && b.id > c.id));
    const page = this.bundles.slice(start, start + limit);
    const more = start + page.length < this.bundles.length;
    const last = page.at(-1);
    let cursor = last ? relayCursor(at(last), last.id) : after;
    const position = last ? at(last) : (c?.ms ?? Number.NEGATIVE_INFINITY);
    if (!more && position < now - 60_000) cursor = relayCursor(now - 60_000, '-');
    return { bundles: page.map((b) => ({ ...b })), cursor, more };
  }
}

const hlc = (n: number, register = OTHER) => `${String(1796500000000 + n).padStart(15, '0')}.000000.${register}`;

/** Event `seq` of another register's log: its register event, then products. */
function otherRegisterEvent(seq: number): SyncEvent {
  return seq === 1
    ? { seq, hlc: hlc(seq), kind: 'register', entityId: OTHER, payload: { name: 'Caja 2', puntoVenta: 4 } }
    : {
        seq,
        hlc: hlc(seq),
        kind: 'product',
        entityId: crypto.randomUUID(),
        payload: { code: `R-${seq}`, barcode: null, description: `Remoto ${seq}`, price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true },
      };
}

/** OTHER's `events`, signed by it (or by `signer`, in its name), sealed for the group as one mailbox bundle. */
async function bundleOf(groupKey: CryptoKey, events: SyncEvent[], signer = OTHER): Promise<IncomingBundle> {
  const [fromSeq, toSeq] = [events[0].seq, events.at(-1)!.seq];
  const { bundles } = await deriveSyncKeys(groupKey);
  const signed = await signEvents(await testIdentity(signer), events);
  const sealed = await encryptBundle(bundles, bundleAadV2('homo', COMPANY.cuit, OTHER, fromSeq, toSeq), signed);
  return { registerId: OTHER, fromSeq, toSeq, ...sealed, id: `${OTHER}-${fromSeq}-${toSeq}`, at: new Date().toISOString() };
}

/** Another register's events `from..to`, one bundle each. */
async function otherRegisterRun(groupKey: CryptoKey, from: number, to: number): Promise<IncomingBundle[]> {
  const out: IncomingBundle[] = [];
  for (let seq = from; seq <= to; seq++) out.push(await bundleOf(groupKey, [otherRegisterEvent(seq)]));
  return out;
}

/** Another register's first `count` events, one bundle each. */
function otherRegisterBundles(key: CryptoKey, count: number): Promise<IncomingBundle[]> {
  return otherRegisterRun(key, 1, count);
}

describe('SyncService', () => {
  let mem: MemoryDb;
  let isLeader: ReturnType<typeof signal<boolean>>;
  let current: ReturnType<typeof signal<Workspace | null>>;
  let company: ReturnType<typeof signal<Company | null>>;
  let keys: ReturnType<typeof memoryKeys>;
  let mailbox: RecordingMailbox;
  let factory: ReturnType<typeof vi.fn<(t: MailboxTarget) => RecordingMailbox | MemoryMailbox>>;
  let bus: FakeBus;
  let visibility: { mockReturnValue(v: DocumentVisibilityState): unknown };
  /** Whether the workspace has a certificate (the KeyStore's identity carries one). */
  let cert: boolean;
  const tabs: EnvironmentInjector[] = [];

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  /** One tab's view of the shared database (PGlite's worker): only the leader tab runs cycles. */
  const tabDb = (leader: ReturnType<typeof signal<boolean>>) => ({
    query: <T>(sql: string, params?: unknown[]) => mem.db.query<T>(sql, params),
    exec: (sql: string) => mem.db.exec(sql),
    save: mem.db.save.bind(mem.db),
    ready: signal(true),
    isLeader: leader,
  });

  beforeEach(async () => {
    await mem.reset();
    isLeader = signal(true);
    current = signal<Workspace | null>('real');
    company = signal<Company | null>(COMPANY);
    keys = memoryKeys();
    for (const id of [SELF, AGAIN]) await keys.putIdentity(await testIdentity(id));
    mailbox = new RecordingMailbox();
    factory = vi.fn(() => mailbox);
    bus = new FakeBus();
    cert = true;
    // Hidden unless a test says otherwise, so nothing runs on its own (startup, timer) behind a test's back.
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    TestBed.configureTestingModule({
      providers: [
        { provide: Database, useValue: tabDb(isLeader) },
        { provide: WorkspaceService, useValue: { current, company } },
        { provide: KEY_STORE, useValue: { get: async () => (cert ? { privateKey: {} as CryptoKey, certificatePem: 'PEM' } : null) } },
        { provide: SYNC_KEY_STORE, useValue: keys },
        { provide: SYNC_MAILBOX, useValue: factory },
        { provide: SYNC_CHANNEL, useValue: bus.factory },
        { provide: SYNC_REQUEST_TIMEOUT_MS, useValue: 2000 },
      ],
    });
  });
  afterEach(() => {
    for (const t of tabs.splice(0)) t.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const service = () => {
    const s = TestBed.inject(SyncService);
    TestBed.tick();
    return s;
  };

  /** Another tab of the same workspace that is not the database leader. */
  const otherTab = () => {
    const injector = createEnvironmentInjector(
      [{ provide: Database, useValue: tabDb(signal(false)) }, SyncService],
      TestBed.inject(EnvironmentInjector),
    );
    tabs.push(injector);
    const s = injector.get(SyncService);
    TestBed.tick();
    return s;
  };

  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('is off until turned on; turning on creates a group key, the register, and runs a first cycle', async () => {
    const sync = service();
    await sync.refresh();
    expect(sync.status()).toBe('off');
    expect(sync.registers()).toEqual([]);

    await sync.turnOn('  Caja mostrador ');

    const key = keys.keys.get('real')!;
    expect(key).toBeDefined();
    expect(await keyFromPairingCode(await sync.pairingCode())).toBeDefined();
    expect(sync.status()).toBe('idle');
    expect(sync.registers()).toEqual([
      { registerId: expect.stringMatching(UUID), name: 'Caja mostrador', puntoVenta: 3, updatedAt: expect.any(String), lastSeenAt: null, self: true },
    ]);
    expect(sync.pending()).toBe(0);
    expect(sync.lastSyncAt()).toEqual(expect.any(String));
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ env: 'homo', cuit: COMPANY.cuit, puntoVenta: 3, key }));
    expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([[1, 1]]);
    await expect(sync.turnOn('Otra')).rejects.toThrow(/ya está activada/);
  });

  it('joining uses the key of the pairing code; a bad code is refused and turns nothing on', async () => {
    const sync = service();
    await expect(sync.turnOn('Caja 2', 'AAAAA-BBBBB')).rejects.toBeInstanceOf(PairingCodeError);
    expect(await new SyncRepo(mem.db).state()).toBeNull();

    const shared = await generateGroupKey();
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', shared));
    await sync.turnOn('Caja 2', await pairingCode(shared));
    const stored = new Uint8Array(await crypto.subtle.exportKey('raw', keys.keys.get('real')!));
    expect(stored).toEqual(raw);
  });

  it('a cycle pushes pending events in bundles of at most 500', async () => {
    await mem.db.save((tx) =>
      tx.query(
        `insert into product (code, description, price, iva_kind, iva_id, search)
         select 'P-' || g, 'Producto ' || g, 100, 'gravado', 5, 'p ' || g from generate_series(1, 1100) g`,
      ),
    );
    const sync = service();
    await sync.turnOn('Caja 1');

    expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([
      [1, 500],
      [501, 1000],
      [1001, 1101],
    ]);
    const state = (await new SyncRepo(mem.db).state())!;
    const { bundles } = await deriveSyncKeys(keys.keys.get('real')!);
    for (const b of mailbox.pushes) {
      expect(b.registerId).toBe(state.registerId);
      const events = await decryptBundle(bundles, bundleAadV2('homo', COMPANY.cuit, b.registerId, b.fromSeq, b.toSeq), b);
      expect(events.map((e) => e.seq)).toEqual(Array.from({ length: b.toSeq - b.fromSeq + 1 }, (_, i) => b.fromSeq + i));
    }
    expect(state.lastPushedSeq).toBe(1101);
    expect(sync.pending()).toBe(0);
  });

  it('a cycle pushes bundles of signed events, which open with the bundles key and bundleAadV2, never with the group key', async () => {
    await new ProductRepo(mem.db).upsert({ code: 'V-1', barcode: null, description: 'Nuevo', price: 100, iva: { kind: 'exento' }, category: null });
    const sync = service();
    await sync.turnOn('Caja 1');

    const group = keys.keys.get('real')!;
    const { bundles } = await deriveSyncKeys(group);
    expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([[1, 2]]);
    for (const b of mailbox.pushes) {
      const events = await decryptBundle(bundles, bundleAadV2('homo', COMPANY.cuit, b.registerId, b.fromSeq, b.toSeq), b);
      expect(events.map((e) => [e.seq, e.kind])).toEqual([
        [1, 'register'],
        [2, 'product'],
      ]);
      expect(await verifyEvents(b.registerId, events)).toBe(true);
      await expect(decryptBundle(group, bundleAadV2('homo', COMPANY.cuit, b.registerId, b.fromSeq, b.toSeq), b)).rejects.toBeInstanceOf(BundleDecryptError);
    }
  });

  it('keyMaterial: the group key and its derived keys, derived once per key object; null without a stored group key', async () => {
    const sync = service();
    expect(await sync.keyMaterial()).toBeNull();
    await sync.turnOn('Caja 1');

    const group = keys.keys.get('real')!;
    const material = (await sync.keyMaterial())!;
    expect(material.group).toBe(group);
    const expected = await deriveSyncKeys(group);
    expect([material.keys.roomId, material.keys.fingerprint]).toEqual([expected.roomId, expected.fingerprint]);
    expect((await sync.keyMaterial())!.keys).toBe(material.keys);

    await sync.turnOff();
    expect(await sync.keyMaterial()).toBeNull();
    await sync.turnOn('Caja 1');
    const next = (await sync.keyMaterial())!;
    expect(next.group).not.toBe(group);
    expect(next.keys.roomId).not.toBe(material.keys.roomId);

    current.set(null);
    TestBed.tick();
    expect(await sync.keyMaterial()).toBeNull();
  });

  it("fingerprint: the group key's \"Huella del grupo\" (XXXX-XXXX), the same for a register that joined with the code; without a group key it throws", async () => {
    const sync = service();
    await expect(sync.fingerprint()).rejects.toBeInstanceOf(MissingGroupKeyError);
    await sync.turnOn('Caja 1');
    const fingerprint = await sync.fingerprint();
    expect(fingerprint).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(fingerprint).toBe((await deriveSyncKeys(keys.keys.get('real')!)).fingerprint);
    // A register that joins with this group's code computes the same fingerprint from its own copy of the key.
    const joined = await deriveSyncKeys(await keyFromPairingCode(await sync.pairingCode()));
    expect(joined.fingerprint).toBe(fingerprint);
  });

  describe('signatures', () => {
    const joined = async (bundles: (key: CryptoKey) => Promise<IncomingBundle[]>) => {
      const key = await generateGroupKey();
      mailbox.seed(await bundles(key));
      const sync = service();
      await sync.turnOn('Caja 1', await pairingCode(key));
      return { key, sync };
    };
    /** As a register from before signatures pushed it, `ms` from now: its id names no key, its events have no proof. */
    const unsigned = async (key: CryptoKey, seq: number, ms: number): Promise<IncomingBundle> => {
      const e = { ...otherRegisterEvent(seq), hlc: hlc(seq, OLD_OTHER) };
      const sealed = await encryptBundle((await deriveSyncKeys(key)).bundles, bundleAadV2('homo', COMPANY.cuit, OLD_OTHER, seq, seq), [e]);
      return { registerId: OLD_OTHER, fromSeq: seq, toSeq: seq, ...sealed, id: `${OLD_OTHER}-${seq}-${seq}`, at: new Date(Date.now() + ms).toISOString() };
    };

    it('turning sync on gives this register a key of its own: its id is made from it, and it stays on this device', async () => {
      const sync = service();
      await sync.turnOn('Caja 1');
      const { registerId } = (await new SyncRepo(mem.db).state())!;
      expect(isSignedId(registerId)).toBe(true);
      const identity = await sync.identityOf(registerId);
      expect(identity.id).toBe(registerId);
      expect(identity.privateKey.extractable).toBe(false);
      await expect(sync.identityOf(OTHER)).rejects.toBeInstanceOf(MissingRegisterKeyError);

      // Off and on again: a new key, and the old one signs that the new register replaces it.
      await sync.turnOff();
      await sync.turnOn('Caja 1');
      const next = (await new SyncRepo(mem.db).state())!.registerId;
      expect(next).not.toBe(registerId);
      const events = await signEvents(await sync.identityOf(next), (await new SyncRepo(mem.db).eventsFrom(next, 0, 1)));
      expect((events[0].payload['replaces'] as { id: string }[]).map((r) => r.id)).toEqual([registerId]);
      expect(await verifyEvents(next, events)).toBe(true);
    });

    it("a bundle in another register's name that it did not sign is refused whole and listed; the real ones apply", async () => {
      const { sync } = await joined(async (key) => [
        await bundleOf(key, [otherRegisterEvent(1)]),
        await bundleOf(key, [otherRegisterEvent(2), otherRegisterEvent(3)], AGAIN),
        await bundleOf(key, [otherRegisterEvent(4)]),
      ]);
      expect(sync.conflicts()).toEqual([{ registerId: OTHER, seq: 2, kind: null, entityId: null, reason: 'bad_signature' }]);
      expect((await new ProductRepo(mem.db).search('remoto')).map((p) => p.code)).toEqual(['R-4']);
      expect((await new SyncRepo(mem.db).have())[OTHER]).toBe(1);
      expect(sync.undecryptable()).toBe(0);
      expect(sync.lastError()).toBeNull();
      // Reported once: the next cycle's overlap does not read it again.
      await sync.syncNow();
      expect(sync.conflicts()).toHaveLength(1);
    });

    it('one tampered event refuses the bundle it is in', async () => {
      const { sync } = await joined(async (key) => {
        const { bundles } = await deriveSyncKeys(key);
        const events = await signEvents(await testIdentity(OTHER), [1, 2, 3].map(otherRegisterEvent));
        events[1] = { ...events[1], payload: { ...events[1].payload, price: 1 } };
        const sealed = await encryptBundle(bundles, bundleAadV2('homo', COMPANY.cuit, OTHER, 1, 3), events);
        return [{ registerId: OTHER, fromSeq: 1, toSeq: 3, ...sealed, id: `${OTHER}-1-3`, at: new Date().toISOString() }];
      });
      expect(sync.conflicts().map((c) => [c.seq, c.reason])).toEqual([[1, 'bad_signature']]);
      expect(await new ProductRepo(mem.db).search('remoto')).toEqual([]);
      expect(sync.registers()).toHaveLength(1);
    });

    it('bundles from before signatures are skipped: old ones quietly, newer ones say a register has not updated', async () => {
      const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
      const { key, sync } = await joined(async (k) => [await unsigned(k, 1, -DAY_MS), await unsigned(k, 2, -60_000)]);
      expect(decrypt).not.toHaveBeenCalled();
      expect([sync.unsigned(), sync.undecryptable(), sync.conflicts().length, sync.registers().length]).toEqual([0, 0, 0, 1]);

      mailbox.seed([await unsigned(key, 3, 60_000)]);
      await sync.syncNow();
      expect([sync.unsigned(), sync.undecryptable(), sync.conflicts().length]).toEqual([1, 0, 0]);
      expect(await new ProductRepo(mem.db).search('remoto')).toEqual([]);
      expect(bus.posted.filter((m) => m.kind === 'status').at(-1)).toMatchObject({ snapshot: { on: true } });

      // It updated: it joins the list under its new id, and there is nothing left to say.
      mailbox.seed([{ ...(await bundleOf(key, [otherRegisterEvent(1)])), at: new Date(Date.now() + 120_000).toISOString() }]);
      await sync.syncNow();
      expect(sync.registers()).toHaveLength(2);
      expect(sync.unsigned()).toBe(0);
    });

    it('a register that sent changes with the previous version and then updated raises nothing, even when both come in one cycle', async () => {
      const { key, sync } = await joined(async () => []);
      const updated = { ...(await bundleOf(key, [otherRegisterEvent(1)])), at: new Date(Date.now() + 120_000).toISOString() };
      mailbox.seed([await unsigned(key, 3, 60_000), updated]);
      await sync.syncNow();
      expect(sync.registers()).toHaveLength(2);
      expect(sync.unsigned()).toBe(0);

      // One that writes with the previous version after that still has to update.
      mailbox.seed([await unsigned(key, 4, 180_000)]);
      await sync.syncNow();
      expect(sync.unsigned()).toBe(1);
    });

    it('a register from before signatures gets a key and a new id on its first cycle, and sends everything again', async () => {
      const product = await new ProductRepo(mem.db).upsert({ code: 'V-1', barcode: null, description: 'Viejo', price: 100, iva: { kind: 'exento' }, category: null });
      const repo = new SyncRepo(mem.db);
      const old = (await repo.enable('Caja 1', 3, 'homo', {})).registerId;
      expect(isSignedId(old)).toBe(false);
      await repo.markPushed(old, 1);
      const key = await generateGroupKey();
      keys.keys.set('real', key);
      await new SettingsRepo(mem.db).set(MAILBOX_SETTING, { env: 'homo', cuit: COMPANY.cuit });
      const sync = service();
      await Promise.all([sync.syncNow(), sync.syncNow()]);

      const state = (await repo.state())!;
      expect(isSignedId(state.registerId)).toBe(true);
      expect(state.registerName).toBe('Caja 1');
      expect(await repo.formerRegisterIds()).toEqual([old]);
      expect(sync.lastError()).toBeNull();
      expect(sync.registers().map((r) => [r.registerId, r.name, r.puntoVenta, r.self])).toEqual([[state.registerId, 'Caja 1', 3, true]]);
      expect(mailbox.pushes.map((b) => [b.registerId, b.fromSeq, b.toSeq])).toEqual([[state.registerId, 1, 2]]);
      const { bundles } = await deriveSyncKeys(key);
      const events = await decryptBundle(bundles, bundleAadV2('homo', COMPANY.cuit, state.registerId, 1, 2), mailbox.pushes[0]);
      expect(events.map((e) => e.entityId)).toEqual([state.registerId, product.id]);
      expect(await verifyEvents(state.registerId, events)).toBe(true);
      // Once: the next cycle changes nothing.
      await sync.syncNow();
      expect((await repo.state())!.registerId).toBe(state.registerId);
      expect([...keys.identities.keys()].filter((id) => id !== SELF && id !== AGAIN)).toEqual([state.registerId]);
    });

    it('a waiting register from before signatures changes id too; another tab leaves it to the leader', async () => {
      cert = false;
      const repo = new SyncRepo(mem.db);
      const old = (await repo.enable('Caja 1', null, 'homo', {})).registerId;
      keys.keys.set('real', await generateGroupKey());
      isLeader.set(false);
      const sync = service();
      await sync.syncNow();
      expect((await repo.state())!.registerId).toBe(old);
      isLeader.set(true);
      await sync.syncNow();
      expect(isSignedId((await repo.state())!.registerId)).toBe(true);
      expect(sync.waiting()).toBe('certificate');
      expect(mailbox.pushes).toEqual([]);
    });

    it("without this register's key the cycle says so and pushes nothing", async () => {
      const sync = service();
      await sync.turnOn('Caja 1');
      const pushes = mailbox.pushes.length;
      keys.identities.clear();
      await sync.syncNow();
      expect(sync.status()).toBe('error');
      expect(sync.lastError()).toContain('firma');
      expect(mailbox.pushes.length).toBe(pushes);
    });
  });

  it('after migration 4 marked the cursor, a register that skipped bundles it could not read then reads them again', async () => {
    const t0 = Date.now();
    const now = () => new Date(t0);
    const relay = new RelayLikeMailbox(() => t0);
    const group = await generateGroupKey();
    const derived = await deriveSyncKeys(group);
    const repo = new SyncRepo(mem.db);
    const { registerId } = await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: derived };
    // A version that could not open some bundles.
    const previousVersion = { ...target, keys: { ...derived, bundles: await generateGroupKey() } };
    relay.seed(await otherRegisterBundles(group, 2));
    expect(await syncCycle(repo, relay, target, { now })).toMatchObject({ applied: 2, undecryptable: 0, conflicts: [] });

    // It skips seq 3, and its cursor moves past it.
    relay.seed(await otherRegisterRun(group, 3, 3));
    // (The overlap hands it seqs 1 and 2 again too.)
    expect(await syncCycle(repo, relay, previousVersion, { now })).toMatchObject({ applied: 0, undecryptable: 3 });
    const end = (await repo.state())!.pullCursor!;
    const last = relay.bundles.at(-1)!;
    expect(end).toBe(relayCursor(Date.parse(last.at), last.id));
    expect((await repo.have())[OTHER]).toBe(2);

    // This register updates: migration 4 runs (replayed here from its own text) and marks the cursor.
    await mem.db.exec(MIGRATIONS.find((m) => m.version === 4)!.sql);
    expect(await repo.state()).toMatchObject({ registerId, pullCursor: `r:${end}` });

    const result = await syncCycle(repo, relay, target, { now });
    // The marked cursor is newer than the retention floor, so the pull starts there: everything the mailbox holds.
    expect(relay.pulls.at(-1)).toEqual({ after: retentionFloorCursor(now()), overlap: true });
    expect(result).toMatchObject({ pushed: 0, applied: 1, skipped: 2, undecryptable: 0, conflicts: [], quarantined: 0 });
    expect((await new ProductRepo(mem.db).search('remoto')).map((p) => p.code).sort()).toEqual(['R-2', 'R-3']);
    expect((await repo.have())[OTHER]).toBe(3);
    expect((await repo.state())!.pullCursor).toBe(end);
  });

  it('a restore of a recent backup keeps the cursor: the next cycle goes on from it, with no re-read', async () => {
    const t0 = Date.now();
    const now = () => new Date(t0);
    const relay = new RelayLikeMailbox(() => t0);
    const group = await generateGroupKey();
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: await deriveSyncKeys(group) };
    const repo = new SyncRepo(mem.db);
    await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    // What the mailbox still holds: a bundle of 100 days ago and one of yesterday (anything older has expired).
    const [b1, b2] = await otherRegisterBundles(group, 2);
    relay.seed([
      { ...b1, at: new Date(t0 - 100 * DAY_MS).toISOString() },
      { ...b2, at: new Date(t0 - DAY_MS).toISOString() },
    ]);
    expect(await syncCycle(repo, relay, target, { now })).toMatchObject({ pushed: 1, applied: 2 });
    const cursor = (await repo.state())!.pullCursor!;
    expect(cursor).toMatch(/^\d+\.\d+\./);

    const backup = await exportDatabaseSql(mem.db, { workspace: 'real', createdAt: now() });
    await restoreDatabaseSql(mem.db, backup, { workspace: 'real' });
    expect((await repo.state())!.pullCursor).toBe(cursor);

    // The restore touched no sync table: the cycle starts 5 s before the cursor and reads nothing it had.
    const pulls = relay.pulls.length;
    const result = await syncCycle(repo, relay, target, { now });
    expect(relay.pulls.slice(pulls)).toEqual([{ after: cursor, overlap: true }]);
    expect(result).toMatchObject({ pushed: 0, applied: 0, skipped: 0, undecryptable: 0, conflicts: [] });
    const state = (await repo.state())!;
    expect(state.resyncNeeded).toBe(false);
    expect(state.pullCursor).toBe(cursor);
  });

  it('a re-read interrupted after its first page, resumed 2 days later (clock moved), gets no 410 and ends with a plain cursor past C', async () => {
    const t0 = Date.now();
    let clock = t0;
    const relay = new RelayLikeMailbox(() => clock);
    const group = await generateGroupKey();
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: await deriveSyncKeys(group) };
    const repo = new SyncRepo(mem.db);
    const { registerId } = await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    await repo.markPushed(registerId, 1);
    // 55 bundles from just after the retention floor (179 days ago), then 5 of yesterday; this register had read all
    // of them (C, half a day ago).
    const old = Array.from({ length: 55 }, (_, i) => t0 - 179 * DAY_MS + 3_600_000 + i * 60_000);
    const recent = Array.from({ length: 5 }, (_, i) => t0 - DAY_MS + i * 1_000);
    relay.seed(
      [...old, ...recent].map((ms, i) => ({
        registerId: OTHER, fromSeq: i + 1, toSeq: i + 1, iv: 'AAAAAAAAAAAAAAAA', ct: GARBAGE_CT, id: `${OTHER}-${i + 1}-${i + 1}`, at: new Date(ms).toISOString(),
      })),
    );
    const c = relayCursor(t0 - DAY_MS / 2, 'MmMmMmMmMmMmMmMmMmMm');
    await repo.setCursor(registerId, c, new Date(t0 - DAY_MS / 2));
    await mem.db.exec(MIGRATIONS.find((m) => m.version === 4)!.sql);
    expect((await repo.state())!.pullCursor).toBe(`r:${c}`);

    // The re-read starts at the floor and stops after its first page (the tab closed, say).
    const setCursor = vi.spyOn(SyncRepo.prototype, 'setCursor');
    const now = () => new Date(clock);
    await expect(syncCycle(repo, relay, target, { now, alive: () => setCursor.mock.calls.length < 1 })).rejects.toBeInstanceOf(SyncCancelledError);
    expect(relay.pulls).toEqual([{ after: retentionFloorCursor(now()), overlap: true }]);
    // Its first page ended about 179 days ago, before C: the mark is kept, not that cursor.
    expect(setCursor.mock.calls[0][1]).toBe(`r:${c}`);
    expect((await repo.state())!.pullCursor).toBe(`r:${c}`);

    // Two days later a cursor from that page would be over 180 days old (a false 410); the mark gives a new floor.
    clock = t0 + 2 * DAY_MS;
    setCursor.mockClear();
    const result = await syncCycle(repo, relay, target, { now });
    expect(relay.pulls.at(-1)).toEqual({ after: retentionFloorCursor(now()), overlap: true });
    expect(result.undecryptable).toBe(5);
    const state = (await repo.state())!;
    expect(state.resyncNeeded).toBe(false);
    expect(state.pullCursor).toBe(relayCursor(clock - 60_000, '-'));
    expect(state.pullCursor! > c).toBe(true);
  });

  it('a restore of a backup whose cursor is older than 180 days gets the history-expired state', async () => {
    const relay = new RelayLikeMailbox();
    factory.mockImplementation(() => relay as unknown as RecordingMailbox);
    const sync = service();
    await sync.turnOn('Caja 1');
    expect(sync.historyExpired()).toBe(false);
    const repo = new SyncRepo(mem.db);
    const { registerId } = (await repo.state())!;
    // This register last pulled 200 days ago.
    const old = relayCursor(Date.now() - 200 * DAY_MS, 'AbCdEfGhIjKlMnOpQrSt');
    await repo.setCursor(registerId, old, new Date(Date.now() - 200 * DAY_MS));
    const backup = await exportDatabaseSql(mem.db, { workspace: 'real', createdAt: new Date() });
    await restoreDatabaseSql(mem.db, backup, { workspace: 'real' });
    expect((await repo.state())!.pullCursor).toBe(old);

    await sync.syncNow();
    // The cursor is sent as it is, and the mailbox's 410 is genuine (bundles this register never pulled may have
    // expired).
    expect(relay.pulls.at(-1)).toEqual({ after: old, overlap: true });
    expect(sync.historyExpired()).toBe(true);
    expect(sync.lastError()).toBeNull();
    expect(sync.status()).toBe('idle');
    // The cursor moves to the retention floor, so the next cycles pull what the mailbox still holds.
    const state = (await repo.state())!;
    expect(state.resyncNeeded).toBe(true);
    expect(state.pullCursor).toMatch(/^\d+\.\d+\.-$/);
    expect(state.pullCursor! > old).toBe(true);
  });

  it('a bundle the server refuses as too large (413) is pushed again in halves within the cycle', async () => {
    await mem.db.save((tx) =>
      tx.query(
        `insert into product (code, description, price, iva_kind, iva_id, search)
         select 'P-' || g, 'Producto ' || g, 100, 'gravado', 5, 'p ' || g from generate_series(1, 1100) g`,
      ),
    );
    const refused: number[] = [];
    factory.mockImplementation(() => ({
      push: async (b: OutgoingBundle) => {
        const size = b.toSeq - b.fromSeq + 1;
        if (size > 200) {
          refused.push(size);
          throw new SyncTransportError('too_large', 'Un cambio de esta caja es demasiado grande para el servidor de sincronización, así que no se pudo enviar.');
        }
        return mailbox.push(b);
      },
      pull: (after: string | null, limit?: number) => mailbox.pull(after, limit),
    }) as unknown as RecordingMailbox);
    const sync = service();
    await sync.turnOn('Caja 1');

    expect(sync.lastError()).toBeNull();
    expect(sync.pending()).toBe(0);
    expect((await new SyncRepo(mem.db).state())!.lastPushedSeq).toBe(1101);
    expect(refused).toEqual([500, 250]);
    const ranges = mailbox.pushes.map((b) => [b.fromSeq, b.toSeq]);
    expect(ranges.every(([from, to]) => to - from + 1 <= 200)).toBe(true);
    expect(ranges.map(([from]) => from)).toEqual(ranges.map((_, i) => (i === 0 ? 1 : ranges[i - 1][1] + 1)));
    expect(ranges.at(-1)![1]).toBe(1101);
  });

  it('a single event the server still refuses as too large stays pending, with the message shown', async () => {
    const message = 'Un cambio de esta caja es demasiado grande para el servidor de sincronización, así que no se pudo enviar.';
    const sizes: number[] = [];
    factory.mockImplementation(() => ({
      push: async (b: OutgoingBundle) => {
        sizes.push(b.toSeq - b.fromSeq + 1);
        throw new SyncTransportError('too_large', message);
      },
      pull: (after: string | null, limit?: number) => mailbox.pull(after, limit),
    }) as unknown as RecordingMailbox);
    await new ProductRepo(mem.db).upsert({ code: 'G-1', barcode: null, description: 'Grande', price: 100, iva: { kind: 'exento' }, category: null });
    const sync = service();
    await sync.turnOn('Caja 1');

    expect(sizes).toEqual([2, 1]);
    expect(sync.lastError()).toBe(message);
    expect(sync.pending()).toBe(2);
  });

  it('pulls page after page until more is false, saving the cursor after each page', async () => {
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    // Stored an hour ago, so the next cycle's overlap (5 s) reaches only this register's own bundle.
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    mailbox.seed((await otherRegisterBundles(key, 120)).map((b) => ({ ...b, at: hourAgo })));
    const setCursor = vi.spyOn(SyncRepo.prototype, 'setCursor');
    const sync = service();
    // Joining with the same key: the first cycle pushes this register's own bundle (121 in the mailbox), then pulls.
    await sync.turnOn('Caja 1', await pairingCode(key));

    expect(mailbox.pulls).toEqual([null, '50', '100']);
    expect(setCursor.mock.calls.map((c) => c[1])).toEqual(['50', '100', '121']);
    expect((await new SyncRepo(mem.db).state())!.pullCursor).toBe('121');
    expect((await new ProductRepo(mem.db).search('remoto', 500)).length).toBe(119);
    expect(sync.registers().map((r) => [r.name, r.puntoVenta, r.self])).toEqual([
      ['Caja 1', 3, true],
      ['Caja 2', 4, false],
    ]);
    expect(sync.conflicts()).toEqual([]);

    // The next cycle starts at the saved cursor, with overlap (it re-reads only its own bundle), and finds nothing new.
    await sync.syncNow();
    expect(mailbox.pulls).toEqual([null, '50', '100', '121']);
    expect(mailbox.overlaps).toEqual([false, false, false, true]);
    expect(mailbox.served.at(-1)).toEqual([`${(await new SyncRepo(mem.db).state())!.registerId}-1-1`]);
  });

  it('the first pull of a cycle asks for overlap, and a bundle seen in the previous cycle is skipped without decrypting', async () => {
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    const [b1, b2, b3] = await otherRegisterBundles(key, 3);
    mailbox.seed([b1, b2]);
    const apply = vi.spyOn(SyncRepo.prototype, 'applyRemote');
    const sync = service();
    await sync.turnOn('Caja 1', await pairingCode(key));
    // Without a cursor there is nothing to overlap.
    expect(mailbox.overlaps).toEqual([false]);
    expect(apply.mock.calls.map((c) => c[1].map((e) => e.seq))).toEqual([[1], [2]]);

    // From now on an overlap pull serves b1 and b2 with a ciphertext that no longer opens: decrypting them again
    // would count them as undecryptable.
    mailbox.tamperOnOverlap = new Set([b1.id, b2.id]);
    mailbox.seed([b3]);
    apply.mockClear();
    await sync.syncNow();

    expect(mailbox.overlaps).toEqual([false, true]);
    expect(mailbox.pulls[1]).toBe('3');
    expect(mailbox.served[1]).toEqual(expect.arrayContaining([b1.id, b2.id, b3.id]));
    expect(apply.mock.calls.map((c) => c[1].map((e) => e.seq))).toEqual([[3]]);
    expect(sync.undecryptable()).toBe(0);
    expect(sync.lastError()).toBeNull();
    expect((await new ProductRepo(mem.db).search('remoto')).map((p) => p.code).sort()).toEqual(['R-2', 'R-3']);
  });

  it('syncCycle skips the ids in opts.seen without decrypting, and adds every other register bundle it handled', async () => {
    const group = await generateGroupKey();
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: await deriveSyncKeys(group) };
    const repo = new SyncRepo(mem.db);
    const { registerId } = await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    const [b1, b2, b3] = await otherRegisterBundles(group, 3);
    const foreign = { ...b3, id: `${OTHER}-9-9`, fromSeq: 9, toSeq: 9, ct: GARBAGE_CT };
    mailbox.seed([b1, { ...b2, ct: GARBAGE_CT }, b3, foreign]);
    const apply = vi.spyOn(SyncRepo.prototype, 'applyRemote');
    const seen = new Set([b2.id]);

    const result = await syncCycle(repo, mailbox, target, { seen });
    expect(result).toMatchObject({ pushed: 1, applied: 2, undecryptable: 1 });
    expect(apply.mock.calls.map((c) => c[1].map((e) => e.seq))).toEqual([[1], [3]]);
    // Applied and undecryptable bundles are remembered; this register's own bundle is skipped anyway, so it is not.
    expect([...seen]).toEqual([b2.id, b1.id, b3.id, foreign.id]);
    expect(seen.has(`${registerId}-1-1`)).toBe(false);
  });

  it('an overlap page that ends at the cursor and says more is followed by a plain pull, never a stuck cycle', async () => {
    const group = await generateGroupKey();
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: await deriveSyncKeys(group) };
    const repo = new SyncRepo(mem.db);
    const { registerId } = await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    await repo.markPushed(registerId, 1);
    // 60 bundles stored within the same second; this register already read the first 50.
    const at = new Date().toISOString();
    mailbox.seed(
      Array.from({ length: 60 }, (_, i) => ({ registerId: OTHER, fromSeq: i + 1, toSeq: i + 1, iv: 'AAAAAAAAAAAAAAAA', ct: GARBAGE_CT, id: `${OTHER}-${i + 1}-${i + 1}`, at })),
    );
    await repo.setCursor(registerId, '50', new Date());

    const result = await syncCycle(repo, mailbox, target);
    expect(mailbox.pulls).toEqual(['50', '50']);
    expect(mailbox.overlaps).toEqual([true, false]);
    expect(mailbox.served[1]).toEqual(Array.from({ length: 10 }, (_, i) => `${OTHER}-${51 + i}-${51 + i}`));
    expect(result.undecryptable).toBe(60);
    expect((await repo.state())!.pullCursor).toBe('60');
  });

  it('a cursor_expired pull marks resync needed and moves the cursor to the retention floor; later cycles push and pull from it, the note stays until a resync', async () => {
    // A mailbox whose history is gone answers 410 even to an empty cursor (its first bundle is older than 180 days).
    mailbox.expired = true;
    const sync = service();
    const other = otherTab();
    const t0 = Date.now();
    await sync.turnOn('Caja 1');
    const repo = new SyncRepo(mem.db);
    const { registerId } = (await repo.state())!;
    const floorSeconds = (cursor: string | null) => Number(/^(\d+)\.\d+\.-$/.exec(cursor ?? '')?.[1]);

    expect(sync.historyExpired()).toBe(true);
    expect(sync.lastError()).toBeNull();
    expect(sync.status()).toBe('idle');
    expect(mailbox.pulls).toEqual([null]);
    expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([[1, 1]]);
    const marked = (await repo.state())!;
    expect(marked).toMatchObject({ resyncNeeded: true, lastSyncAt: null });
    // The cursor is the retention floor of the 410's time (now − 179 days).
    expect(Math.abs(floorSeconds(marked.pullCursor) - floorSeconds(retentionFloorCursor(new Date(t0))))).toBeLessThan(30);
    // The other tabs get it with the leader's state.
    await vi.waitFor(() => expect(other.historyExpired()).toBe(true));

    // Later cycles push this register's changes and pull what the mailbox still holds, from the floor.
    mailbox.expired = false;
    const key = (await keys.get('real'))!;
    mailbox.seed(await otherRegisterRun(key, 1, 2));
    await new ProductRepo(mem.db).upsert({ code: 'N-1', barcode: null, description: 'Nuevo', price: 100, iva: { kind: 'exento' }, category: null });
    await sync.syncNow();
    expect(mailbox.pulls).toEqual([null, marked.pullCursor]);
    expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect((await new ProductRepo(mem.db).search('remoto')).map((p) => p.code)).toEqual(['R-2']);
    expect(sync.pending()).toBe(0);
    // Only a snapshot brings what expired: the note stays.
    expect(sync.historyExpired()).toBe(true);
    expect(sync.lastError()).toBeNull();
    expect((await repo.state())!.resyncNeeded).toBe(true);

    // Once a resync clears it (another register's snapshot), the note goes.
    expect(await repo.finishSnapshot({}, null, registerId)).toBe(true);
    await sync.syncNow();
    expect(sync.historyExpired()).toBe(false);
  });

  it('after a 410 the next cycle pulls from the retention floor and applies the bundles of today', async () => {
    const t0 = Date.now();
    const now = () => new Date(t0);
    const relay = new RelayLikeMailbox(() => t0);
    const group = await generateGroupKey();
    const derived = await deriveSyncKeys(group);
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: derived };
    const repo = new SyncRepo(mem.db);
    const { registerId } = await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    // This register last pulled 200 days ago; the mailbox holds another register's bundles of today.
    const old = relayCursor(t0 - 200 * DAY_MS, 'AbCdEfGhIjKlMnOpQrSt');
    await repo.setCursor(registerId, old, new Date(t0 - 200 * DAY_MS));
    relay.seed(await otherRegisterRun(group, 1, 3));

    expect(await syncCycle(repo, relay, target, { now })).toMatchObject({ pushed: 1, applied: 0 });
    expect(relay.pulls).toEqual([{ after: old, overlap: true }]);
    expect(await repo.state()).toMatchObject({ resyncNeeded: true, pullCursor: retentionFloorCursor(now()) });

    expect(await syncCycle(repo, relay, target, { now })).toMatchObject({ applied: 3, conflicts: [] });
    expect(relay.pulls.at(-1)).toEqual({ after: retentionFloorCursor(now()), overlap: true });
    expect((await new ProductRepo(mem.db).search('remoto')).map((p) => p.code).sort()).toEqual(['R-2', 'R-3']);
    const state = (await repo.state())!;
    expect(state.resyncNeeded).toBe(true);
    const last = relay.bundles.at(-1)!;
    expect(state.pullCursor).toBe(relayCursor(Date.parse(last.at), last.id));

    // A resync (another register's snapshot) takes the sender's cursor, as finishSnapshot always did, and clears it.
    expect(await repo.finishSnapshot({}, relayCursor(t0, 'SnApShOtCuRsOr'), registerId)).toBe(true);
    expect(await repo.state()).toMatchObject({ resyncNeeded: false, pullCursor: relayCursor(t0, 'SnApShOtCuRsOr') });
  });

  it('reportApplied appends live conflicts as a cycle does, then refreshes; the other tabs ignore the live peers message', async () => {
    const sync = service();
    const other = otherTab();
    await sync.turnOn('Caja 1');
    const conflict = { registerId: OTHER, seq: 2, kind: 'product' as const, entityId: null, reason: 'invalid_event' as const };
    // A live apply recorded another register's announcement: the registers come from the database again.
    await new SyncRepo(mem.db).applyRemote(OTHER, [otherRegisterEvent(1)], 3);

    sync.reportApplied({ applied: 1, skipped: 0, conflicts: [conflict], quarantined: 0 });
    expect(sync.conflicts()).toEqual([conflict]);
    await vi.waitFor(() => expect(sync.registers().map((r) => r.name)).toEqual(['Caja 1', 'Caja 2']));
    // Nothing applied, quarantined or refused: nothing appended, and nothing read again.
    await vi.waitFor(() => expect(other.registers().map((r) => r.name)).toEqual(['Caja 1', 'Caja 2']));
    const refresh = vi.spyOn(sync, 'refresh');
    sync.reportApplied({ applied: 0, skipped: 3, conflicts: [], quarantined: 0 });
    expect(sync.conflicts()).toEqual([conflict]);
    expect(refresh).not.toHaveBeenCalled();
    sync.reportApplied({ applied: 0, skipped: 0, conflicts: [], quarantined: 1 });
    expect(refresh).toHaveBeenCalledTimes(1);
    // The leader's state reaches the other tabs, conflicts included.
    await vi.waitFor(() => expect(other.conflicts()).toEqual([conflict]));

    // A live peers message on the channel changes nothing in SyncService.
    const before = other.registers();
    bus.factory('facturador-sync-real').postMessage({ kind: 'live', peers: [], clockOff: false });
    await settle();
    expect(other.registers()).toEqual(before);
    expect(other.conflicts()).toEqual([conflict]);
  });

  it('SyncService remembers the last 500 bundle ids it handled, oldest out first, and forgets them when the workspace changes', async () => {
    const sync = service();
    await sync.turnOn('Caja 1');
    // 600 bundles of a register in another group: none decrypts, so each counts once when it is handled.
    const at = new Date().toISOString();
    const foreign = Array.from({ length: 600 }, (_, i) => ({
      registerId: OTHER, fromSeq: i + 1, toSeq: i + 1, iv: 'AAAAAAAAAAAAAAAA', ct: GARBAGE_CT, id: `${OTHER}-${i + 1}-${i + 1}`, at,
    }));
    mailbox.seed(foreign);
    await sync.syncNow();
    expect(sync.undecryptable()).toBe(600);

    // The next cycle's overlap serves them all again (they were stored in the same instant): only the 100 oldest, no
    // longer remembered, are tried again.
    const before = mailbox.served.length;
    await sync.syncNow();
    expect(mailbox.overlaps[before]).toBe(true);
    expect(mailbox.served.slice(before).flat()).toEqual(expect.arrayContaining(foreign.map((b) => b.id)));
    expect(sync.undecryptable()).toBe(700);

    // Another workspace and back: nothing is remembered.
    current.set(null);
    TestBed.tick();
    current.set('real');
    TestBed.tick();
    await sync.syncNow();
    expect(sync.undecryptable()).toBe(600);
  });

  it("skips this register's own bundles without decrypting them", async () => {
    const sync = service();
    await sync.turnOn('Caja 1');
    const { registerId } = (await new SyncRepo(mem.db).state())!;
    const apply = vi.spyOn(SyncRepo.prototype, 'applyRemote');
    // Not even valid ciphertext: decrypting it would fail.
    mailbox.seed([{ registerId, fromSeq: 50, toSeq: 50, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA', id: `${registerId}-50-50`, at: new Date().toISOString() }]);

    await sync.syncNow();

    expect(apply).not.toHaveBeenCalled();
    expect(sync.lastError()).toBeNull();
    expect(sync.undecryptable()).toBe(0);
    expect(sync.status()).toBe('idle');
  });

  it('saves the cursor after a page whose events were all conflicts, so the page is never fetched again', async () => {
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    // Too malformed to keep as seen in the log (not even a uuid): only the cursor stops it from coming back, and the
    // bundle ids SyncService remembers stop the next cycle's overlap from applying it again.
    const bad: SyncEvent[] = [
      { seq: 1, hlc: hlc(1), kind: 'product', entityId: 'not-a-uuid', payload: { code: 'X' } },
      { seq: 2, hlc: 'nope', kind: 'product', entityId: crypto.randomUUID(), payload: { code: 'Y' } },
    ];
    mailbox.seed([await bundleOf(key, bad)]);
    const sync = service();
    await sync.turnOn('Caja 1', await pairingCode(key));

    expect(sync.conflicts().map((c) => [c.seq, c.reason])).toEqual([
      [1, 'invalid_event'],
      [2, 'invalid_event'],
    ]);
    expect((await new SyncRepo(mem.db).state())!.pullCursor).toBe('2');
    expect(sync.lastError()).toBeNull();

    const apply = vi.spyOn(SyncRepo.prototype, 'applyRemote');
    await sync.syncNow();
    expect(mailbox.pulls.at(-1)).toBe('2');
    expect(apply).not.toHaveBeenCalled();
    expect(sync.conflicts().length).toBe(2);
  });

  it("a bundle that does not decrypt is skipped and counted; the cycle goes on", async () => {
    const sync = service();
    await sync.turnOn('Caja 1');
    const foreign = await otherRegisterBundles(await generateGroupKey(), 2);
    mailbox.seed(foreign);

    await sync.syncNow();

    expect(sync.undecryptable()).toBe(2);
    expect(sync.lastError()).toBeNull();
    expect(sync.registers().length).toBe(1);
  });

  it('a cycle applies quarantined events whose time has come', async () => {
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    // The other register's clock runs 11 minutes ahead when it writes its second event.
    const ahead: SyncEvent = {
      seq: 2,
      hlc: `${String(Date.now() + 11 * 60_000).padStart(15, '0')}.000000.${OTHER}`,
      kind: 'product',
      entityId: crypto.randomUUID(),
      payload: { code: 'R-2', barcode: null, description: 'Adelantado', price: 10, iva_kind: 'exento', iva_id: null, category: null, active: true },
    };
    mailbox.seed([...(await otherRegisterBundles(key, 1)), await bundleOf(key, [ahead])]);
    const sync = service();
    const repo = new SyncRepo(mem.db);
    await sync.turnOn('Caja 1', await pairingCode(key));

    expect(await new ProductRepo(mem.db).get(ahead.entityId)).toBeNull();
    expect(await repo.clockAheadRegisters()).toEqual([OTHER]);
    expect((await repo.have())[OTHER]).toBe(1);

    // Two minutes later the event is within 10 minutes of local time: the next cycle applies it, with nothing to pull.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    const pulls = mailbox.pulls.length;
    await sync.syncNow();

    expect(mailbox.pulls.length).toBe(pulls + 1);
    expect(await new ProductRepo(mem.db).get(ahead.entityId)).toMatchObject({ code: 'R-2', description: 'Adelantado' });
    expect(await repo.clockAheadRegisters()).toEqual([]);
    expect((await repo.have())[OTHER]).toBe(2);
    expect(sync.conflicts()).toEqual([]);
    expect(sync.lastError()).toBeNull();
  });

  it('a page of bundles from one register costs one markSeen save, at the latest server time among them', async () => {
    const key = await generateGroupKey();
    const target = { env: 'homo' as const, cuit: COMPANY.cuit, puntoVenta: 3, identity: await testIdentity(SELF), keys: await deriveSyncKeys(key) };
    const repo = new SyncRepo(mem.db);
    const { registerId } = await repo.enable('Caja 1', 3, 'homo', { registerId: SELF });
    await repo.markPushed(registerId, 1);
    const times = ['2026-12-07T10:00:00.000Z', '2026-12-07T10:05:00.000Z', '2026-12-07T10:02:00.000Z', '2026-12-07T10:01:00.000Z'];
    mailbox.seed((await otherRegisterBundles(key, 4)).map((b, i) => ({ ...b, at: times[i] })));
    const markSeen = vi.spyOn(SyncRepo.prototype, 'markSeen');

    expect(await syncCycle(repo, mailbox, target)).toMatchObject({ applied: 4 });
    expect(mailbox.served).toEqual([[1, 2, 3, 4].map((n) => `${OTHER}-${n}-${n}`)]);
    expect(markSeen.mock.calls).toEqual([[OTHER, new Date('2026-12-07T10:05:00.000Z'), registerId]]);
    expect((await repo.registers()).find((r) => !r.self)?.lastSeenAt).toBe('2026-12-07T10:05:00.000Z');
  });

  it("a cycle records when each register was last seen, from the bundle's server time", async () => {
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    const bundles = await otherRegisterBundles(key, 3);
    const times = ['2026-12-07T10:00:00.000Z', '2026-12-07T10:05:00.000Z', '2026-12-07T10:02:00.000Z'];
    mailbox.seed(bundles.map((b, i) => ({ ...b, at: times[i] })));
    // A bundle that does not decrypt says nothing about when its register was seen.
    const [foreign] = await otherRegisterBundles(await generateGroupKey(), 1);
    mailbox.seed([{ ...foreign, id: `${OTHER}-9-9`, fromSeq: 9, toSeq: 9, at: '2026-12-07T11:00:00.000Z' }]);
    const sync = service();
    await sync.turnOn('Caja 1', await pairingCode(key));

    expect(sync.registers().map((r) => [r.name, r.lastSeenAt])).toEqual([
      ['Caja 1', null],
      ['Caja 2', '2026-12-07T10:05:00.000Z'],
    ]);
    expect(sync.undecryptable()).toBe(1);
  });

  it('surfaces SyncTransportError messages in lastError and clears them after a good cycle', async () => {
    const message = relayRefusalMessage('cuit_mismatch');
    let failing = true;
    factory.mockImplementation(() => ({
      push: async (b: OutgoingBundle) => {
        if (failing) throw new SyncTransportError('refused', message);
        return mailbox.push(b);
      },
      pull: (after: string | null, limit?: number) => mailbox.pull(after, limit),
    }) as unknown as RecordingMailbox);
    const sync = service();
    await sync.turnOn('Caja 1');

    expect(sync.lastError()).toBe(message);
    expect(sync.status()).toBe('error');
    expect(sync.pending()).toBe(1);

    failing = false;
    await sync.syncNow();
    expect(sync.lastError()).toBeNull();
    expect(sync.status()).toBe('idle');
    expect(sync.pending()).toBe(0);
  });

  it('a failure that is not the transport shows a generic Spanish message', async () => {
    factory.mockImplementation(() => {
      throw new Error('internal detail');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sync = service();
    await sync.turnOn('Caja 1');
    expect(sync.lastError()).toMatch(/^No se pudo sincronizar/);
    expect(sync.lastError()).not.toContain('internal detail');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('internal detail');
  });


  describe('waiting for the certificate or the punto de venta (a register that joined by pairing)', () => {
    /** Sync on as a register that joined by pairing: no punto de venta announced, the company's default 1, the mark. */
    async function joinedByPairing(): Promise<string> {
      company.set({ ...COMPANY, puntoVenta: 1 });
      const registerId = await mem.db.save(async (tx) => {
        const t = inTransaction(tx);
        await new SettingsRepo(t).set(MAILBOX_SETTING, { env: 'homo', cuit: COMPANY.cuit });
        await new SettingsRepo(t).set(PV_PENDING_SETTING, true);
        return (await new SyncRepo(t).enable('Caja 3', null, 'homo', { registerId: SELF })).registerId;
      });
      keys.keys.set('real', await generateGroupKey());
      return registerId;
    }

    it("with sync on and no certificate no cycle runs and waiting() is 'certificate'; with the pending mark it is 'punto_venta'; neither shows an error", async () => {
      cert = false;
      const sync = service();
      await sync.refresh();
      expect(sync.waiting()).toBeNull();
      await joinedByPairing();
      await sync.refresh();
      expect(sync.waiting()).toBe('certificate');
      await sync.syncNow();
      expect(factory).not.toHaveBeenCalled();
      expect(sync.lastError()).toBeNull();
      expect(sync.status()).toBe('idle');
      expect(sync.lastSyncAt()).toBeNull();

      // The certificate arrives: the punto de venta is still missing.
      cert = true;
      await sync.syncNow();
      expect(sync.waiting()).toBe('punto_venta');
      await sync.syncNow();
      expect(factory).not.toHaveBeenCalled();
      expect(sync.lastError()).toBeNull();
      expect(sync.pending()).toBe(1);

      // Another tab shows what the leader sent.
      const other = otherTab();
      await other.syncNow();
      expect(other.waiting()).toBe('punto_venta');

      // Waiting is the real workspace's: the demo never waits (its certificate is simulated).
      current.set('demo');
      TestBed.tick();
      await sync.refresh();
      expect(sync.waiting()).toBeNull();
    });

    it("turning sync on while a pairing's mark exists announces no punto de venta; turning it off keeps the mark", async () => {
      company.set({ ...COMPANY, puntoVenta: 1 });
      await new SettingsRepo(mem.db).set(PV_PENDING_SETTING, true);
      const sync = service();
      const announced = async () =>
        ((await new SyncRepo(mem.db).pending(100))?.events ?? []).filter((e) => e.kind === 'register').map((e) => e.payload);
      await sync.turnOn('Caja 3');
      expect(await announced()).toEqual([{ name: 'Caja 3', puntoVenta: null }]);
      expect(sync.waiting()).toBe('punto_venta');
      expect(mailbox.pushes).toEqual([]);
      const first = (await new SyncRepo(mem.db).state())!.registerId;

      await sync.turnOff();
      expect(await new SettingsRepo(mem.db).get(PV_PENDING_SETTING)).toBe(true);
      await sync.turnOn('Caja 3');
      expect(await announced()).toEqual([{ name: 'Caja 3', puntoVenta: null, replaces: [{ id: first, proof: expect.any(String) }] }]);
      expect(sync.waiting()).toBe('punto_venta');
      expect(mailbox.pushes).toEqual([]);
    });

    it('saving the punto de venta clears the mark and the next cycle announces it', async () => {
      const registerId = await joinedByPairing();
      const sync = service();
      await sync.syncNow();
      expect(sync.waiting()).toBe('punto_venta');
      expect(mailbox.pushes).toEqual([]);

      // The punto de venta picker's save: the company and the mark in one transaction.
      const full: Company = {
        cuit: COMPANY.cuit,
        razonSocial: 'Almacén Don José',
        condicionIva: 'RI',
        domicilio: 'Av. Siempre Viva 742',
        inicioActividades: '2020-03-01',
        iibb: '901-123456-7',
        environment: 'homo',
        puntoVenta: 1,
      };
      const db = TestBed.inject(Database);
      const saves = vi.spyOn(db, 'save');
      await savePuntoVenta(db, full, 5);
      expect(saves).toHaveBeenCalledTimes(1);
      expect(await new SettingsRepo(mem.db).get(PV_PENDING_SETTING)).toBeNull();
      expect((await mem.db.query<{ punto_venta: number }>('select punto_venta from company'))[0].punto_venta).toBe(5);
      saves.mockRestore();
      company.set({ ...full, puntoVenta: 5 });
      TestBed.tick();
      await sync.refresh();
      expect(sync.waiting()).toBeNull();

      await sync.syncNow();
      expect(sync.lastError()).toBeNull();
      const { bundles } = await deriveSyncKeys(keys.keys.get('real')!);
      const pushed = (
        await Promise.all(mailbox.pushes.map((b) => decryptBundle(bundles, bundleAadV2('homo', COMPANY.cuit, b.registerId, b.fromSeq, b.toSeq), b)))
      ).flat();
      expect(pushed.filter((e) => e.kind === 'register').map((e) => e.payload)).toEqual([
        { name: 'Caja 3', puntoVenta: null },
        { name: 'Caja 3', puntoVenta: 5 },
      ]);
      expect(sync.registers()).toEqual([expect.objectContaining({ registerId, name: 'Caja 3', puntoVenta: 5, self: true })]);
    });
  });

  it('a group key left without sync (a tab closed between storing it and turning sync on) goes at refresh, never while one is being stored', async () => {
    keys.keys.set('real', await generateGroupKey());
    const sync = service();
    await sync.refresh();
    expect(keys.keys.has('real')).toBe(false);

    // While a key is being stored (turning sync on, a pairing's join), refresh leaves it alone.
    let release!: () => void;
    const storing = sync.storingGroupKey('real', async () => {
      await keys.put('real', await generateGroupKey());
      await new Promise<void>((r) => (release = r));
    });
    await settle();
    await sync.refresh();
    expect(keys.keys.has('real')).toBe(true);
    release();
    await storing;
    // Nothing turned sync on after all: the key is an orphan now.
    await sync.refresh();
    expect(keys.keys.has('real')).toBe(false);

    // With sync on, the key is the group's.
    await sync.turnOn('Caja 1');
    await sync.refresh();
    expect(keys.keys.has('real')).toBe(true);
  });

  it('refuses a name longer than 40 characters, like the form', async () => {
    const sync = service();
    await expect(sync.turnOn('x'.repeat(41))).rejects.toBeInstanceOf(SyncSetupError);
    expect(await new SyncRepo(mem.db).state()).toBeNull();
    await sync.turnOn('x'.repeat(40));
    expect((await new SyncRepo(mem.db).state())!.registerName).toBe('x'.repeat(40));
  });

  it('aborts turning on, storing no key and turning nothing on, when the workspace changes meanwhile', async () => {
    const sync = service();
    const state = SyncRepo.prototype.state;
    vi.spyOn(SyncRepo.prototype, 'state').mockImplementationOnce(async function (this: SyncRepo) {
      current.set('demo');
      return state.call(this);
    });
    await expect(sync.turnOn('Caja 1')).rejects.toBeInstanceOf(SyncSetupError);
    expect(keys.keys.size).toBe(0);
    expect(await new SyncRepo(mem.db).state()).toBeNull();
    expect(await new SettingsRepo(mem.db).get(MAILBOX_SETTING)).toBeNull();
  });

  it("turning on runs its first cycle after enabling, even when a cycle that read the state as off is still running", async () => {
    const sync = service();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(SyncRepo.prototype, 'state').mockImplementationOnce(async () => {
      await gate;
      return null;
    });
    const early = sync.syncNow();
    const on = sync.turnOn('Caja 1');
    await vi.waitFor(async () => expect(await new SyncRepo(mem.db).state()).not.toBeNull());
    release();
    await on;
    await early;

    expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([[1, 1]]);
    expect(sync.pending()).toBe(0);
  });

  it('remembers the mailbox it was turned on for; a changed environment or CUIT pauses sync instead of switching mailbox', async () => {
    const sync = service();
    await sync.turnOn('Caja 1');
    expect(await new SettingsRepo(mem.db).get(MAILBOX_SETTING)).toEqual({ env: 'homo', cuit: COMPANY.cuit });
    const pulls = mailbox.pulls.length;

    company.set({ ...COMPANY, environment: 'prod' });
    await sync.syncNow();
    expect(sync.status()).toBe('error');
    expect(sync.lastError()).toMatch(/^La sincronización está en pausa: el entorno o el CUIT .* cambió/);
    expect(sync.lastError()).toContain('Homologación');
    expect(sync.lastError()).toContain('20-11111111-2');
    // It also says how to sync with the new environment or CUIT instead.
    expect(sync.lastError()).toContain('«Desactivar sincronización en esta caja»');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(mailbox.pulls.length).toBe(pulls);

    company.set({ ...COMPANY, cuit: '20222222223' });
    await sync.syncNow();
    expect(sync.lastError()).toMatch(/en pausa/);
    expect(factory).toHaveBeenCalledTimes(1);

    company.set(COMPANY);
    await sync.syncNow();
    expect(sync.lastError()).toBeNull();
    expect(mailbox.pulls.length).toBe(pulls + 1);
  });

  describe('turning sync off', () => {
    it('deletes the log, the registers, the mailbox setting and the group key, keeps the rows, and can be turned on again', async () => {
      const key = await generateGroupKey();
      keys.keys.set('real', key);
      mailbox.seed(await otherRegisterBundles(key, 3));
      const sync = service();
      await sync.turnOn('Caja 1', await pairingCode(key));
      const first = (await new SyncRepo(mem.db).state())!.registerId;
      expect((await new ProductRepo(mem.db).search('remoto')).length).toBe(2);
      expect(sync.registers()).toHaveLength(2);

      await sync.turnOff();

      expect(sync.status()).toBe('off');
      expect(sync.registers()).toEqual([]);
      expect(sync.pending()).toBe(0);
      expect(sync.lastError()).toBeNull();
      expect(await new SyncRepo(mem.db).state()).toBeNull();
      expect(await mem.db.query('select count(*)::int as n from sync_event')).toEqual([{ n: 0 }]);
      expect(await mem.db.query('select count(*)::int as n from sync_register')).toEqual([{ n: 0 }]);
      expect(await new SettingsRepo(mem.db).get(MAILBOX_SETTING)).toBeNull();
      expect(keys.keys.has('real')).toBe(false);
      await expect(sync.pairingCode()).rejects.toBeInstanceOf(MissingGroupKeyError);
      // What already arrived stays.
      expect((await new ProductRepo(mem.db).search('remoto')).length).toBe(2);

      // On again, this time creating a group: a new key and a new register, and its first cycle runs.
      await sync.turnOn('Caja 1');
      expect(sync.status()).toBe('idle');
      expect((await new SyncRepo(mem.db).state())!.registerId).not.toBe(first);
      expect(keys.keys.get('real')).toBeDefined();
      expect(keys.keys.get('real')).not.toBe(key);
    });

    it("joining the same group again skips the old register id's bundles without decrypting them", async () => {
      const key = await generateGroupKey();
      keys.keys.set('real', key);
      mailbox.seed(await otherRegisterBundles(key, 2));
      const sync = service();
      await sync.turnOn('Caja 1', await pairingCode(key));
      const first = (await new SyncRepo(mem.db).state())!.registerId;
      await sync.turnOff();
      expect(await new SettingsRepo(mem.db).get(FORMER_REGISTERS_SETTING)).toEqual([first]);

      const apply = vi.spyOn(SyncRepo.prototype, 'applyRemote');
      await sync.turnOn('Caja 1', await pairingCode(key));

      // Only the other register's two bundles are applied; the old id's are never opened.
      expect(apply.mock.calls.map((c) => c[0])).toEqual([OTHER, OTHER]);
      expect(sync.conflicts()).toEqual([]);
      expect(sync.lastError()).toBeNull();
      expect(sync.registers().map((r) => [r.name, r.puntoVenta, r.self])).toEqual([
        ['Caja 1', 3, true],
        ['Caja 2', 4, false],
      ]);
    });

    it('a sync paused by a changed environment syncs with the new one after turning it off and on again', async () => {
      const sync = service();
      await sync.turnOn('Caja 1');
      company.set({ ...COMPANY, environment: 'prod' });
      await sync.syncNow();
      expect(sync.lastError()).toMatch(/en pausa/);

      await sync.turnOff();
      await sync.turnOn('Caja 1');

      expect(sync.lastError()).toBeNull();
      expect(sync.status()).toBe('idle');
      expect(await new SettingsRepo(mem.db).get(MAILBOX_SETTING)).toEqual({ env: 'prod', cuit: COMPANY.cuit });
      expect(factory).toHaveBeenLastCalledWith(expect.objectContaining({ env: 'prod', cuit: COMPANY.cuit }));
    });

    it('waits for the cycle in flight, and reports nothing about it', async () => {
      const sync = service();
      await sync.turnOn('Caja 1');
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const pull = mailbox.pull.bind(mailbox);
      vi.spyOn(mailbox, 'pull').mockImplementationOnce(async (after, limit) => {
        await gate;
        return pull(after, limit);
      });
      const errors = vi.spyOn(console, 'error');

      const cycle = sync.syncNow();
      await vi.waitFor(() => expect(sync.status()).toBe('syncing'));
      const off = sync.turnOff();
      await settle();
      expect(await new SyncRepo(mem.db).state()).not.toBeNull();
      release();
      await off;
      await cycle;

      expect(sync.status()).toBe('off');
      expect(sync.lastError()).toBeNull();
      expect(errors).not.toHaveBeenCalled();
      expect(await new SyncRepo(mem.db).state()).toBeNull();
    });

    it("a cycle still in flight when sync is turned off and on again writes nothing onto the new register's state", async () => {
      const sync = service();
      await sync.turnOn('Caja 1');
      const oldKey = keys.keys.get('real')!;
      mailbox.seed(await otherRegisterBundles(oldKey, 2));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const pull = mailbox.pull.bind(mailbox);
      vi.spyOn(mailbox, 'pull').mockImplementationOnce(async (after, limit) => {
        await gate;
        return pull(after, limit);
      });
      const errors = vi.spyOn(console, 'error');

      const cycle = sync.syncNow();
      await vi.waitFor(() => expect(sync.status()).toBe('syncing'));
      // Another tab turns sync off (it does not wait for this leader's cycle) and on again.
      const repo = new SyncRepo(mem.db);
      await repo.disable();
      const again = await repo.enable('Caja 1', 3, 'homo', { registerId: AGAIN });
      release();
      await cycle;

      expect(await repo.state()).toMatchObject({ registerId: again.registerId, lastPushedSeq: 0, pullCursor: null, lastSyncAt: null });
      expect((await repo.registers()).map((r) => r.name)).toEqual(['Caja 1']);
      expect(await mem.db.query("select count(*)::int as n from sync_event where kind = 'product'")).toEqual([{ n: 0 }]);
      expect(sync.lastError()).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    });

    it("a push still in flight when sync is turned off and on again never marks the new register's events as pushed", async () => {
      const sync = service();
      await sync.turnOn('Caja 1');
      await new ProductRepo(mem.db).upsert({ code: 'L-1', barcode: null, description: 'Local', price: 100, iva: { kind: 'exento' }, category: null });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const push = mailbox.push.bind(mailbox);
      vi.spyOn(mailbox, 'push').mockImplementationOnce(async (b) => {
        await gate;
        return push(b);
      });

      const cycle = sync.syncNow();
      await vi.waitFor(() => expect(sync.status()).toBe('syncing'));
      await vi.waitFor(() => expect(mailbox.push).toHaveBeenCalled());
      const repo = new SyncRepo(mem.db);
      await repo.disable();
      const again = await repo.enable('Caja 1', 3, 'homo', { registerId: AGAIN });
      release();
      await cycle;

      expect(await repo.state()).toMatchObject({ registerId: again.registerId, lastPushedSeq: 0 });
      expect(await repo.pendingCount()).toBe(2); // its register event and the product it captured
      expect(mailbox.pushes.every((b) => b.registerId !== again.registerId)).toBe(true);
      expect(sync.lastError()).toBeNull();
    });

    it('in a non-leader tab it never waits for an answer: the database is already off', async () => {
      // Sync on, and no leader tab around to answer (the request would wait SYNC_REQUEST_TIMEOUT_MS, 2 s here).
      keys.keys.set('real', await generateGroupKey());
      await new SyncRepo(mem.db).enable('Caja 1', 3, 'homo', { registerId: SELF });
      await new SettingsRepo(mem.db).set(MAILBOX_SETTING, { env: 'homo', cuit: COMPANY.cuit });
      const other = otherTab();
      await other.refresh();
      expect(other.status()).toBe('idle');

      const off = other.turnOff().then(() => 'done');
      const waited = new Promise((r) => setTimeout(() => r('still waiting'), 500));
      expect(await Promise.race([off, waited])).toBe('done');
      expect(other.status()).toBe('off');
      expect(await new SyncRepo(mem.db).state()).toBeNull();
    });

    it('in a non-leader tab: every tab shows sync off, and the leader no longer reaches the mailbox', async () => {
      const leader = service();
      await leader.turnOn('Caja 1');
      const other = otherTab();
      await other.refresh();
      expect(other.status()).toBe('idle');

      await other.turnOff();

      expect(other.status()).toBe('off');
      await vi.waitFor(() => expect(leader.status()).toBe('off'));
      expect(keys.keys.has('real')).toBe(false);
      const pulls = mailbox.pulls.length;
      await leader.syncNow();
      expect(mailbox.pulls.length).toBe(pulls);
    });
  });

  it('chooses the mailbox by workspace: the in-memory one only in the demo workspace', async () => {
    const key = await generateGroupKey();
    const signer = async () => null;
    const demo = await defaultMailbox({ workspace: 'demo', env: 'demo', cuit: COMPANY.cuit, puntoVenta: 3, key, signer });
    expect(demo).toBeInstanceOf(MemoryMailbox);
    const real = await defaultMailbox({ workspace: 'real', env: 'homo', cuit: COMPANY.cuit, puntoVenta: 3, key, signer });
    expect(real).toBeInstanceOf(RelayMailbox);
    expect(() => defaultMailbox({ workspace: 'real', env: 'demo', cuit: COMPANY.cuit, puntoVenta: 3, key, signer })).toThrow();
  });

  it('in the real workspace, a company in demo mode cannot turn sync on, and pauses a sync already on', async () => {
    company.set({ ...COMPANY, environment: 'demo' });
    const sync = service();
    await expect(sync.turnOn('Caja 1')).rejects.toThrow(/modo demo/);
    expect(await new SyncRepo(mem.db).state()).toBeNull();

    company.set(COMPANY);
    await sync.turnOn('Caja 1');
    company.set({ ...COMPANY, environment: 'demo' });
    await sync.syncNow();
    expect(sync.status()).toBe('error');
    expect(sync.lastError()).toMatch(/modo demo/);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('a cycle in flight stops at a workspace switch without writing anything', async () => {
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    const sync = service();
    await sync.turnOn('Caja 1', await pairingCode(key));
    const before = { cursor: (await new SyncRepo(mem.db).state())!.pullCursor, log: await mem.db.query('select count(*)::int as n from sync_event') };
    mailbox.seed(await otherRegisterBundles(key, 5));
    let release!: () => void;
    let waiting = false;
    const gate = new Promise<void>((r) => (release = r));
    const pull = mailbox.pull.bind(mailbox);
    mailbox.pull = async (after, limit) => {
      waiting = true;
      await gate;
      return pull(after, limit);
    };

    const cycle = sync.syncNow();
    await vi.waitFor(() => expect(waiting).toBe(true));
    current.set(null);
    TestBed.tick();
    release();
    await cycle;

    expect((await new SyncRepo(mem.db).state())!.pullCursor).toBe(before.cursor);
    expect(await mem.db.query('select count(*)::int as n from sync_event')).toEqual(before.log);
    expect(await new ProductRepo(mem.db).search('remoto')).toEqual([]);
    expect(sync.status()).toBe('off');
    expect(sync.lastError()).toBeNull();
  });

  describe('across tabs', () => {
    it("a non-leader tab never touches the mailbox: its button asks the leader, which runs exactly one cycle, and the status reaches it", async () => {
      const leader = service();
      await leader.turnOn('Caja 1');
      const other = otherTab();
      const pulls = mailbox.pulls.length;

      await other.syncNow();

      expect(mailbox.pulls.length).toBe(pulls + 1);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(other.lastSyncAt()).toBe(leader.lastSyncAt());
      expect(other.status()).toBe('idle');
      expect(other.registers()).toEqual(leader.registers());
      await settle();
      expect(mailbox.pulls.length).toBe(pulls + 1);
      expect(bus.posted.filter((m) => m.kind === 'request')).toHaveLength(1);
    });

    it("the leader's errors reach the other tab", async () => {
      const message = relayRefusalMessage('clock_skew');
      let failing = false;
      const refuse = () => Promise.reject(new SyncTransportError('refused', message));
      factory.mockImplementation(() => ({
        push: (b: OutgoingBundle) => (failing ? refuse() : mailbox.push(b)),
        pull: (after: string | null, limit?: number) => (failing ? refuse() : mailbox.pull(after, limit)),
      }) as unknown as RecordingMailbox);
      const leader = service();
      await leader.turnOn('Caja 1');
      const other = otherTab();
      failing = true;

      await other.syncNow();

      expect(other.status()).toBe('error');
      expect(other.lastError()).toBe(message);
      expect(leader.lastError()).toBe(message);
    });

    it('turning sync on in a non-leader tab runs the first cycle in the leader', async () => {
      const leader = service();
      const other = otherTab();

      await other.turnOn('Caja 1');

      expect(mailbox.pushes.map((b) => [b.fromSeq, b.toSeq])).toEqual([[1, 1]]);
      expect(other.status()).toBe('idle');
      expect(other.pending()).toBe(0);
      expect(other.lastSyncAt()).toEqual(expect.any(String));
      await vi.waitFor(() => expect(leader.registers().map((r) => r.name)).toEqual(['Caja 1']));
    });

    it("a visible non-leader tab asks every 30 s, and the leader runs even with its own tab hidden", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const leader = service();
      await leader.turnOn('Caja 1');
      const pulls = mailbox.pulls.length;
      // Only the other tab is visible: the spy answers for both, so make the leader's own timer find it hidden.
      const other = otherTab();
      visibility.mockReturnValue('visible');
      const leaderTick = vi.spyOn(leader as unknown as { auto: (g: number) => void }, 'auto').mockImplementation(() => undefined);

      vi.advanceTimersByTime(SYNC_INTERVAL_MS);
      await vi.waitFor(() => expect(mailbox.pulls.length).toBe(pulls + 1));
      await vi.waitFor(() => expect(other.status()).toBe('idle'));
      expect(leaderTick).toHaveBeenCalled();
    });

    it('a button, the timer and another tab at the same time give one cycle', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const leader = service();
      await leader.turnOn('Caja 1');
      const other = otherTab();
      visibility.mockReturnValue('visible');
      const pulls = mailbox.pulls.length;
      // Hold the cycle open at its pull, so the timer and the other tab's request arrive while it runs.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const pull = mailbox.pull.bind(mailbox);
      mailbox.pull = async (after, limit) => {
        await gate;
        return pull(after, limit);
      };

      const click = leader.syncNow();
      const otherClick = other.syncNow();
      vi.advanceTimersByTime(SYNC_INTERVAL_MS);
      await settle();
      release();
      await click;
      await otherClick;
      await settle();

      expect(mailbox.pulls.length).toBe(pulls + 1);
      expect(other.status()).toBe('idle');
    });
  });

  it('runs on startup, when the tab becomes visible and when the connection comes back, never closer than the minimum gap', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const key = await generateGroupKey();
    keys.keys.set('real', key);
    await new SyncRepo(mem.db).enable('Caja 1', 3, 'homo', { registerId: SELF });
    visibility.mockReturnValue('visible');
    const pulls = () => mailbox.pulls.length;

    const sync = service();
    await vi.waitFor(() => expect(pulls()).toBe(1));
    await vi.waitFor(() => expect(sync.status()).toBe('idle'));

    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(pulls()).toBe(1);

    vi.setSystemTime(Date.now() + SYNC_MIN_GAP_MS);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(pulls()).toBe(2));
    await vi.waitFor(() => expect(sync.status()).toBe('idle'));

    vi.setSystemTime(Date.now() + SYNC_MIN_GAP_MS);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(pulls()).toBe(3));
    // No group key setting yet (sync was turned on before this version): the current mailbox is adopted.
    expect(await new SettingsRepo(mem.db).get(MAILBOX_SETTING)).toEqual({ env: 'homo', cuit: COMPANY.cuit });
  });

  it('runs every 30 s while visible and online, and stops when the workspace changes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const sync = service();
    await sync.turnOn('Caja 1');
    visibility.mockReturnValue('visible');
    const pulls = () => mailbox.pulls.length;
    expect(pulls()).toBe(1);

    vi.advanceTimersByTime(SYNC_INTERVAL_MS);
    await vi.waitFor(() => expect(pulls()).toBe(2));
    await vi.waitFor(() => expect(sync.status()).toBe('idle')); // the timer's cycle has finished

    online.mockReturnValue(false);
    vi.advanceTimersByTime(SYNC_INTERVAL_MS);
    online.mockReturnValue(true);
    visibility.mockReturnValue('hidden');
    vi.advanceTimersByTime(SYNC_INTERVAL_MS);
    await settle();
    expect(pulls()).toBe(2);

    visibility.mockReturnValue('visible');
    current.set(null);
    TestBed.tick();
    expect(sync.status()).toBe('off');
    vi.advanceTimersByTime(SYNC_INTERVAL_MS * 3);
    await settle();
    expect(pulls()).toBe(2);
  });
});
