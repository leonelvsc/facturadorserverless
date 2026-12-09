import { DatePipe } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, inject, output, signal, viewChild } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { BackupCancelledError, type BackupMethod, BackupService, type RestoreResult, ShareNeedsTapError } from './backup-service';

const MAX_BACKUP_BYTES = 200 * 1024 * 1024;

/**
 * Backups section of /configuracion: back up now (with a "Compartir backup" fallback when the share sheet needs a
 * fresh tap), choose the folder (Chromium) and restore a file after a confirmation.
 */
@Component({
  selector: 'app-backup-panel',
  imports: [DatePipe],
  styleUrls: ['../setup/setup-form.css', '../setup/demo-reset.css'],
  template: `
    <p class="hint">
      @if (backup.lastBackupAt(); as last) {
        {{ tr('Último backup: {0}.', (last | date: 'dd/MM/yyyy HH:mm')) }}
      } @else {
        {{ tr('Todavía no hiciste ningún backup.') }}
      }
      {{ tr('El archivo .sql incluye tus datos y la clave cifrada con tu frase de acceso; guardalo en un lugar seguro.') }}
    </p>

    @if (backup.folderSupported) {
      <p class="hint">
        @if (backup.folderName(); as name) {
          {{ tr('Carpeta de backups:') }} <strong>{{ name }}</strong>{{ tr('. Los backups se guardan solos, sin preguntar.') }}
        } @else {
          {{ tr('Elegí una carpeta y los backups se guardan solos, sin preguntar.') }}
        }
      </p>
    }

    <div class="actions">
      <button type="button" class="btn" [disabled]="busy()" (click)="backupNow()">{{ tr('Hacer backup ahora') }}</button>
      @if (backup.folderSupported) {
        <button type="button" class="btn" [disabled]="busy()" (click)="chooseFolder()">
          {{ backup.folderName() ? tr('Cambiar carpeta de backups') : tr('Elegir carpeta de backups') }}
        </button>
      }
    </div>
    <p class="hint" role="status">{{ status() }}</p>

    @if (backup.pendingShare()) {
      <div class="actions">
        <button type="button" class="btn btn-primary" [disabled]="busy()" (click)="sharePending()">{{ tr('Compartir backup') }}</button>
      </div>
    }

    @if (real()) {
      <div class="field">
        <label for="restore-file">{{ tr('Restaurar desde un backup') }}</label>
        <input id="restore-file" type="file" accept=".sql" [disabled]="busy()" (change)="pickRestore($event)" />
        <p class="hint">{{ tr('Reemplaza todos los datos de este dispositivo por los del archivo. Antes de restaurar te pedimos que confirmes.') }}</p>
      </div>
    }

    <dialog
      #restoreDialog
      class="confirm"
      aria-labelledby="restore-title"
      aria-describedby="restore-desc restore-warning"
      (close)="onRestoreClose()"
    >
      <h1 id="restore-title">{{ tr('¿Restaurar este backup?') }}</h1>
      <p id="restore-desc">
        {{ tr('Se reemplazan todos los datos de este dispositivo por los de') }}
        <strong>{{ restoreTarget()?.name }}</strong>{{ tr('. No se puede deshacer.') }}
      </p>
      <p id="restore-warning" class="warning-text">
        {{ tr('Si facturaste después de este backup, esos comprobantes no van a aparecer acá: revisalos en AFIP antes de volver a facturar ventas abiertas.') }}
      </p>
      <form method="dialog" class="actions end">
        <button type="submit" value="cancel" class="btn" autofocus>{{ tr('Cancelar') }}</button>
        <button type="submit" value="restore" class="btn btn-danger">{{ tr('Restaurar') }}</button>
      </form>
    </dialog>
  `,
  styles: `
    :host {
      display: grid;
      gap: 14px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .confirm .warning-text {
      color: var(--ink);
      font-weight: 600;
    }
  `,
})
export class BackupPanel {
  protected readonly tr = tr;
  /** A backup was restored: the Certificado section re-reads the identity (it may offer the key recovery). */
  readonly restored = output<RestoreResult>();

  protected readonly backup = inject(BackupService);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly restoreDialog = viewChild.required<ElementRef<HTMLDialogElement>>('restoreDialog');

  protected readonly busy = signal(false);
  protected readonly status = signal('');
  protected readonly restoreTarget = signal<File | null>(null);
  protected readonly real = () => this.workspace.current() === 'real';

  constructor() {
    void this.backup.refresh();
  }

  protected async backupNow(): Promise<void> {
    await this.run(tr('Haciendo el backup…'), async () => describeBackup(await this.backup.backupNow()));
  }

  /** M11: a fresh click, so the share sheet gets its own user activation. */
  protected async sharePending(): Promise<void> {
    await this.run('', async () => describeBackup(await this.backup.sharePending()));
  }

  protected async chooseFolder(): Promise<void> {
    await this.run('', async () => {
      await this.backup.chooseFolder();
      return tr('Carpeta elegida. El próximo backup se guarda ahí.');
    });
  }

  /** The file is only picked here; nothing is replaced until the dialog is confirmed. */
  protected pickRestore(e: Event): void {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > MAX_BACKUP_BYTES) {
      this.status.set(tr('Ese archivo es demasiado grande para ser un backup de Facturador.'));
      return;
    }
    this.status.set('');
    this.restoreTarget.set(file);
    afterNextRender(
      () => {
        const d = this.restoreDialog().nativeElement;
        d.returnValue = '';
        if (!d.open) d.showModal();
      },
      { injector: this.injector },
    );
  }

  /** M3: restores only after the confirmation, which warns about invoices issued after the backup. */
  protected async onRestoreClose(): Promise<void> {
    const d = this.restoreDialog().nativeElement;
    const choice = d.returnValue;
    // Esc sets no value, and browsers differ on clearing the previous one.
    d.returnValue = '';
    const file = this.restoreTarget();
    this.restoreTarget.set(null);
    if (choice !== 'restore' || !file) return;
    await this.run(tr('Restaurando los datos…'), async () => {
      const result = await this.backup.restoreFromFile(file);
      this.restored.emit(result);
      return restoredMessage(result);
    });
  }

  private async run(working: string, task: () => Promise<string>): Promise<void> {
    this.busy.set(true);
    this.status.set(working);
    try {
      this.status.set(await task());
    } catch (e) {
      if (e instanceof BackupCancelledError || e instanceof ShareNeedsTapError) this.status.set(e.message);
      else if (e instanceof DOMException && e.name === 'AbortError') this.status.set('');
      else {
        console.error('Backup o restauración falló', e);
        this.status.set(e instanceof Error && e.message ? e.message : tr('No se pudo completar la operación.'));
      }
    } finally {
      this.busy.set(false);
    }
  }
}

function describeBackup(r: { filename: string; method: BackupMethod }): string {
  if (r.method === 'folder') return tr('Listo: {0} se guardó en tu carpeta de backups.', r.filename);
  if (r.method === 'share') return tr('Listo: {0} se guardó con el menú de compartir.', r.filename);
  return tr('Listo: {0} se guardó en Descargas.', r.filename);
}

/** Ruling 9: AFIP may refuse a new access for up to 12 h after the last login elsewhere; a new certificate avoids the wait. */
export const RESTORE_ACCESS_NOTE =
  'Si AFIP no da un acceso nuevo (puede pasar durante hasta 12 h si este certificado se usó en otro dispositivo), la salida rápida es generar un certificado nuevo con otro alias.';

export function restoredMessage(r: RestoreResult): string {
  if (r.identityKept) return tr('Datos restaurados. La clave de firma de este dispositivo sigue en uso. {0}', tr(RESTORE_ACCESS_NOTE));
  if (r.keyInBackup) {
    return tr('Datos restaurados. Recuperá la clave de firma en la sección Certificado con la contraseña (frase de acceso) del backup. {0}', tr(RESTORE_ACCESS_NOTE));
  }
  return tr('Datos restaurados. El backup no trae la clave de firma: configurá el certificado en la sección Certificado.');
}
