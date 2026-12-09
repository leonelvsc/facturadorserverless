import 'fake-indexeddb/auto';
import { TestBed } from '@angular/core/testing';
import { KeyStore } from '../crypto/key-store';
import { Database } from '../data/database';
import { MemoryDb, openMemoryDb } from '../data/memory-db.spec-util';
import { DEMO_COMPANY } from '../data/seed-demo';
import { FakeTransport } from '../afip/fake-transport.spec-util';
import { DEBUG_RECORDER } from './debug-recorder-token';
import { KEY_STORE } from './key-store-token';
import { WorkspaceService } from './workspace';

describe('WorkspaceService', () => {
  let mem: MemoryDb;
  let storage: Map<string, string>;
  let keyStore: KeyStore;
  let seq = 0;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    storage = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    });
    keyStore = new KeyStore(`facturador-keys-ws-${++seq}`);
    TestBed.configureTestingModule({ providers: [{ provide: KEY_STORE, useValue: keyStore }] });
    const db = TestBed.inject(Database);
    const opened: string[] = [];
    vi.spyOn(db, 'open').mockImplementation(async (w) => {
      opened.push(w);
      db.openWith(mem.db);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('choose(demo) seeds the demo company, creates the identity and persists the choice', async () => {
    const ws = TestBed.inject(WorkspaceService);
    await ws.choose('demo');
    expect(ws.current()).toBe('demo');
    expect(ws.company()?.cuit).toBe(DEMO_COMPANY.cuit);
    expect(ws.company()?.cuit).toBe('30712345671');
    expect(storage.get('fac.workspace')).toBe('demo');
    expect((await keyStore.get('demo'))?.certificatePem).toContain('BEGIN CERTIFICATE');
  });

  it('choose(real) opens the real workspace with no company yet', async () => {
    const ws = TestBed.inject(WorkspaceService);
    await ws.choose('real');
    expect(ws.current()).toBe('real');
    expect(ws.company()).toBeNull();
    expect(storage.get('fac.workspace')).toBe('real');
    expect(await keyStore.get('demo')).toBeNull();
  });

  it('restore() reopens the stored workspace and becomes ready', async () => {
    storage.set('fac.workspace', 'demo');
    const ws = TestBed.inject(WorkspaceService);
    expect(ws.ready()).toBe(false);
    await ws.restore();
    expect(ws.ready()).toBe(true);
    expect(ws.current()).toBe('demo');
    expect(ws.company()?.razonSocial).toBe(DEMO_COMPANY.razonSocial);
  });

  it('restore() without a stored (or with an unknown) value leaves no workspace', async () => {
    storage.set('fac.workspace', 'bogus');
    const ws = TestBed.inject(WorkspaceService);
    await ws.restore();
    expect(ws.ready()).toBe(true);
    expect(ws.current()).toBeNull();
  });

  it('I2: switching workspaces clears the recorded AFIP exchanges (a real token and sign must not reach the demo)', async () => {
    const ws = TestBed.inject(WorkspaceService);
    await ws.choose('real');
    const recorder = TestBed.inject(DEBUG_RECORDER);
    const relay = recorder.wrap(new FakeTransport().reply('<loginCmsReturn>token y sign</loginCmsReturn>'), () => 'relay');
    await relay.send({ target: 'wsaa-homo', operation: 'loginCms', soapAction: '""', body: '<in0/>' });
    expect(recorder.exchanges()).toHaveLength(1);
    await ws.choose('demo');
    expect(recorder.exchanges()).toEqual([]);
  });

  it('resetDemo() restores the seed and regenerates the identity', async () => {
    const ws = TestBed.inject(WorkspaceService);
    await ws.choose('demo');
    const before = (await keyStore.get('demo'))?.certificatePem;
    await mem.db.exec(`update company set razon_social = 'Otra' where id = 1`);
    await ws.refreshCompany();
    expect(ws.company()?.razonSocial).toBe('Otra');
    await ws.resetDemo();
    expect(ws.company()?.razonSocial).toBe(DEMO_COMPANY.razonSocial);
    expect((await keyStore.get('demo'))?.certificatePem).not.toBe(before);
  });
});
