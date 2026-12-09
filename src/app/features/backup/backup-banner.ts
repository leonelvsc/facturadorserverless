import { Component, effect, inject, signal, untracked } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { BackupCancelledError, BackupService } from './backup-service';

/** Non-blocking nag in the shell: no backup in the last 24 hours. */
@Component({
  selector: 'app-backup-banner',
  template: `
    @if (backup.needsBackup()) {
      <aside class="banner" [attr.aria-label]="tr('Aviso de backup')">
        <p>{{ tr('No hiciste backup en las últimas 24 horas.') }}</p>
        <button type="button" class="btn" [disabled]="busy()" (click)="run()">{{ tr('Hacer backup') }}</button>
        <p class="status" role="status">{{ message() }}</p>
      </aside>
    }
  `,
  styles: `
    .banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 14px;
      padding: 8px 16px;
      border-block-end: 1px solid var(--signal-edge);
      background: var(--signal-wash);
      color: var(--ink);
    }
    p {
      margin: 0;
      font-weight: 600;
    }
    .status {
      font-weight: 400;
      color: var(--graphite);
    }
    .status:empty {
      display: none;
    }
  `,
})
export class BackupBanner {
  protected readonly tr = tr;
  protected readonly backup = inject(BackupService);
  private readonly workspace = inject(WorkspaceService);
  protected readonly busy = signal(false);
  protected readonly message = signal('');

  constructor() {
    // Load the last backup time whenever a workspace becomes active.
    effect(() => {
      if (this.workspace.current() === 'real') untracked(() => void this.backup.refresh());
    });
  }

  protected async run(): Promise<void> {
    this.busy.set(true);
    this.message.set('');
    try {
      const r = await this.backup.backupNow();
      this.message.set(tr('Listo: {0}', r.filename));
    } catch (e) {
      this.message.set(e instanceof BackupCancelledError ? e.message : tr('No se pudo hacer el backup. Probá de nuevo.'));
      if (!(e instanceof BackupCancelledError)) console.error('Backup falló', e);
    } finally {
      this.busy.set(false);
    }
  }
}
