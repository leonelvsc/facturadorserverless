import { Service, Signal, computed, inject, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { KEY_STORE } from '../../core/key-store-token';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { CertificateSetup } from '../setup/certificate-setup';
import { todayArgentina } from '../../domain/argentina-day';
import { exportDatabaseSql, restoreDatabaseSql } from './sql-export';

export type BackupMethod = 'folder' | 'share' | 'download';

const DAY_MS = 24 * 60 * 60 * 1000;
const HANDLE_KEY = 'backup-dir';
const SETTING_LAST = 'lastBackupAt';

/** The user closed the share sheet without saving: nothing was backed up. */
export class BackupCancelledError extends Error {
  constructor() {
    super(tr('Se canceló el backup.'));
    this.name = 'BackupCancelledError';
  }
}

/**
 * M11: the browser refused the share sheet because the click's activation expired while the file was prepared
 * (Safari on iOS). The file is kept in `pendingShare`; "Compartir backup" shares it on a fresh click.
 */
export class ShareNeedsTapError extends Error {
  constructor() {
    super(tr('El backup está listo. Tocá «Compartir backup» para guardarlo.'));
    this.name = 'ShareNeedsTapError';
  }
}

/** A prepared backup file waiting for a fresh click to open the share sheet. */
export interface PendingShare {
  file: File;
  createdAt: Date;
}

/** What a restore left behind, for the copy that follows it. */
export interface RestoreResult {
  /** The backup carries the passphrase-encrypted key (backup_secret). */
  keyInBackup: boolean;
  /** This device's signing identity still matches the restored data and stays in use. */
  identityKept: boolean;
}

type DirectoryPermission = { mode: 'readwrite' };
type PickerWindow = Window & {
  showDirectoryPicker?: (o: { mode: 'readwrite'; id: string }) => Promise<FileSystemDirectoryHandle>;
};
type PermissionedHandle = FileSystemDirectoryHandle & {
  queryPermission(d: DirectoryPermission): Promise<PermissionState>;
  requestPermission(d: DirectoryPermission): Promise<PermissionState>;
};

/** Writes real `.sql` backups: a chosen folder (Chromium), the share sheet, or a plain download. */
@Service()
export class BackupService {
  private readonly db = inject(Database);
  private readonly workspace = inject(WorkspaceService);
  private readonly keyStore = inject(KEY_STORE);
  private readonly certificates = inject(CertificateSetup);

  private readonly lastState = signal<Date | null>(null);
  private readonly loadedState = signal(false);
  private readonly folderState = signal<string | null>(null);
  private readonly pendingShareState = signal<PendingShare | null>(null);
  readonly lastBackupAt: Signal<Date | null> = this.lastState.asReadonly();
  /** A backup file prepared for the share sheet that the browser refused to open without a fresh click. */
  readonly pendingShare: Signal<PendingShare | null> = this.pendingShareState.asReadonly();
  readonly folderName: Signal<string | null> = this.folderState.asReadonly();
  /** A real workspace that never had a backup, or none in the last 24 hours. */
  readonly needsBackup: Signal<boolean> = computed(() => {
    if (this.workspace.current() !== 'real' || !this.loadedState()) return false;
    const last = this.lastState();
    return last === null || Date.now() - last.getTime() > DAY_MS;
  });
  /** Chromium only: the File System Access API. */
  readonly folderSupported = typeof window !== 'undefined' && 'showDirectoryPicker' in window;

  /** Reads the last backup time and the chosen folder; call once the workspace is open. */
  async refresh(): Promise<void> {
    const raw = await new SettingsRepo(this.db).get<string>(SETTING_LAST).catch(() => null);
    const date = raw ? new Date(raw) : null;
    this.lastState.set(date && !Number.isNaN(date.getTime()) ? date : null);
    this.loadedState.set(true);
    this.folderState.set((await this.keyStore.getHandle(HANDLE_KEY).catch(() => null))?.name ?? null);
  }

  async chooseFolder(): Promise<void> {
    const pick = (window as PickerWindow).showDirectoryPicker;
    if (!pick) throw new Error(tr('Este navegador no permite elegir una carpeta.'));
    const handle = await pick.call(window, { mode: 'readwrite', id: 'facturador-backups' });
    await this.keyStore.putHandle(HANDLE_KEY, handle);
    this.folderState.set(handle.name);
  }

  async backupNow(): Promise<{ filename: string; method: BackupMethod }> {
    const workspace = this.workspace.current() ?? 'real';
    // Permission prompts need the click's user activation, so ask before any await on the export.
    const folder = await this.writableFolder();
    const createdAt = new Date();
    const filename = `facturador-${workspace}-${todayArgentina(createdAt)}.sql`;
    const sql = await exportDatabaseSql(this.db, { workspace, createdAt });

    let method: BackupMethod;
    if (folder) {
      await writeFile(folder, filename, sql);
      await writeFile(folder, `facturador-${workspace}-latest.sql`, sql);
      method = 'folder';
    } else {
      const file = new File([sql], filename, { type: 'application/sql' });
      if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
        this.pendingShareState.set(null);
        try {
          await navigator.share({ files: [file], title: filename });
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') throw new BackupCancelledError();
          if (e instanceof DOMException && e.name === 'NotAllowedError') {
            this.pendingShareState.set({ file, createdAt });
            throw new ShareNeedsTapError();
          }
          throw e;
        }
        method = 'share';
      } else {
        download(file);
        method = 'download';
      }
    }
    await this.record(createdAt, method, filename, sql.length);
    return { filename, method };
  }

  /**
   * "Compartir backup": shares the prepared file. Call it straight from a click: navigator.share runs before any
   * await, so it gets that click's activation.
   */
  async sharePending(): Promise<{ filename: string; method: BackupMethod }> {
    const pending = this.pendingShareState();
    if (!pending) throw new Error(tr('No hay un backup listo para compartir.'));
    const { file, createdAt } = pending;
    try {
      await navigator.share({ files: [file], title: file.name });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw new BackupCancelledError();
      if (e instanceof DOMException && e.name === 'NotAllowedError') throw new ShareNeedsTapError();
      throw e;
    }
    this.pendingShareState.set(null);
    await this.record(createdAt, 'share', file.name, file.size);
    return { filename: file.name, method: 'share' };
  }

  /**
   * Replaces this workspace with a backup file, drops any pending identity (it belongs to the replaced data)
   * and an active identity that does not match the restored company or key copy (M4), and reloads the company.
   * A dropped key comes back with `CertificateSetup.restoreFromBackup` (the Certificado section offers it).
   */
  async restoreFromFile(file: File): Promise<RestoreResult> {
    const workspace = this.workspace.current();
    if (!workspace) throw new Error(tr('No hay un espacio de trabajo elegido.'));
    await restoreDatabaseSql(this.db, await file.text(), { workspace });
    await this.certificates.discardPending();
    const identityKept = !(await this.certificates.dropStaleIdentity());
    const keyInBackup = await this.certificates.hasBackupCopy();
    await this.workspace.refreshCompany();
    await this.refresh();
    return { keyInBackup, identityKept: identityKept && (await this.certificates.status()) === 'ready' };
  }

  private async writableFolder(): Promise<FileSystemDirectoryHandle | null> {
    const handle = (await this.keyStore.getHandle(HANDLE_KEY).catch(() => null)) as PermissionedHandle | null;
    if (!handle?.queryPermission) return null;
    const options: DirectoryPermission = { mode: 'readwrite' };
    try {
      let state = await handle.queryPermission(options);
      if (state === 'prompt') state = await handle.requestPermission(options);
      return state === 'granted' ? handle : null;
    } catch {
      return null; // the folder was removed or the browser refused: fall back to share/download
    }
  }

  private async record(at: Date, method: BackupMethod, filename: string, bytes: number): Promise<void> {
    await this.db.save((tx) =>
      tx.query('insert into backup_log (method, filename, bytes) values ($1, $2, $3)', [method, filename, bytes]),
    );
    await new SettingsRepo(this.db).set(SETTING_LAST, at.toISOString());
    this.lastState.set(at);
    this.loadedState.set(true);
  }
}

async function writeFile(dir: FileSystemDirectoryHandle, name: string, text: string): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
  } finally {
    await writable.close();
  }
}

function download(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
