import 'fake-indexeddb/auto';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { KeyStore } from '../../crypto/key-store';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { CertificateSetup } from '../setup/certificate-setup';
import { BackupService, ShareNeedsTapError } from './backup-service';
import { exportDatabaseSql } from './sql-export';

describe('BackupService', () => {
  let mem: MemoryDb;
  let seq = 0;
  const discardPending = vi.fn(async () => undefined);
  const dropStaleIdentity = vi.fn(async () => true);
  const hasBackupCopy = vi.fn(async () => true);
  const status = vi.fn(async () => 'none');

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    discardPending.mockClear();
    dropStaleIdentity.mockClear();
    TestBed.configureTestingModule({
      providers: [
        { provide: Database, useValue: mem.db },
        { provide: KEY_STORE, useValue: new KeyStore(`facturador-keys-backup-${++seq}`) },
        { provide: WorkspaceService, useValue: { current: signal('real'), refreshCompany: async () => undefined } },
        { provide: CertificateSetup, useValue: { discardPending, dropStaleIdentity, hasBackupCopy, status } },
      ],
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('falls back to a download, records lastBackupAt and clears needsBackup', async () => {
    const clicked: { href: string; download: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download });
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });

    const svc = TestBed.inject(BackupService);
    await svc.refresh();
    expect(svc.needsBackup()).toBe(true);

    const r = await svc.backupNow();
    expect(r.method).toBe('download');
    expect(r.filename).toMatch(/^facturador-real-\d{4}-\d{2}-\d{2}\.sql$/);
    expect(clicked).toEqual([{ href: 'blob:x', download: r.filename }]);
    expect(svc.needsBackup()).toBe(false);
    expect(svc.lastBackupAt()).toBeInstanceOf(Date);
    expect(await new SettingsRepo(mem.db).get<string>('lastBackupAt')).toBeTruthy();
  });

  it('shares the file when the share sheet accepts files', async () => {
    const share = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    const r = await TestBed.inject(BackupService).backupNow();
    expect(r.method).toBe('share');
    expect(share).toHaveBeenCalledOnce();
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
  });

  it('writes the dated file and latest.sql to a folder whose permission is granted', async () => {
    const written = new Map<string, string>();
    const dir = {
      name: 'Backups',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async (name: string) => ({
        createWritable: async () => ({
          write: async (t: string) => void written.set(name, t),
          close: async () => undefined,
        }),
      }),
    };
    const keyStore = TestBed.inject(KEY_STORE);
    vi.spyOn(keyStore, 'getHandle').mockResolvedValue(dir as unknown as FileSystemDirectoryHandle);
    const share = vi.fn();
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });

    const r = await TestBed.inject(BackupService).backupNow();
    expect(r.method).toBe('folder');
    expect([...written.keys()].sort()).toEqual([r.filename, 'facturador-real-latest.sql'].sort());
    expect(written.get(r.filename)!.startsWith('-- Facturador backup v1\n')).toBe(true);
    expect(share).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
  });

  it('restoreFromFile replaces the data, discards the pending identity, drops a stale one (M4) and says what is left', async () => {
    const svc = TestBed.inject(BackupService);
    const file = new File([await exportDatabaseSql(mem.db, { workspace: 'real', createdAt: new Date() })], 'b.sql');
    expect(await svc.restoreFromFile(file)).toEqual({ keyInBackup: true, identityKept: false });
    expect(discardPending).toHaveBeenCalledOnce();
    expect(dropStaleIdentity).toHaveBeenCalledOnce();
    await expect(svc.restoreFromFile(new File(['select 1'], 'x.sql'))).rejects.toThrow();
  });

  it('restoreFromFile refuses a demo backup in the real workspace (I3)', async () => {
    const svc = TestBed.inject(BackupService);
    const file = new File([await exportDatabaseSql(mem.db, { workspace: 'demo', createdAt: new Date() })], 'b.sql');
    await expect(svc.restoreFromFile(file)).rejects.toThrow(/Ese backup es de la demo/);
    expect(discardPending).not.toHaveBeenCalled();
  });

  it('M11: when the share sheet needs a fresh tap, the file is kept and "Compartir backup" finishes it', async () => {
    const share = vi.fn(async (_data: ShareData): Promise<void> => {
      throw new DOMException('activation expired', 'NotAllowedError');
    });
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    const svc = TestBed.inject(BackupService);
    await svc.refresh();

    await expect(svc.backupNow()).rejects.toBeInstanceOf(ShareNeedsTapError);
    const pending = svc.pendingShare();
    expect(pending?.file.name).toMatch(/^facturador-real-\d{4}-\d{2}-\d{2}\.sql$/);
    expect(await pending!.file.text()).toMatch(/^-- Facturador backup v1\n/);
    expect(svc.lastBackupAt()).toBeNull();

    // Still refused (no fresh activation): the file stays ready.
    await expect(svc.sharePending()).rejects.toBeInstanceOf(ShareNeedsTapError);
    expect(svc.pendingShare()).toBe(pending);

    share.mockImplementation(async () => undefined);
    const r = await svc.sharePending();
    expect(r).toEqual({ filename: pending!.file.name, method: 'share' });
    expect(share).toHaveBeenLastCalledWith({ files: [pending!.file], title: pending!.file.name });
    expect(svc.pendingShare()).toBeNull();
    expect(svc.lastBackupAt()).toEqual(pending!.createdAt);
    expect(svc.needsBackup()).toBe(false);
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
  });
});
