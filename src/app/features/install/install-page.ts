import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { tr } from '../../core/i18n/tr';
import { InstallPrompt } from '../../core/install-prompt';
import { certificateSetupBlocked, detectPlatform, readPlatformEnv } from '../../core/platform';
import { StorageStatus } from '../../core/storage-status';
import { BackupService } from '../backup/backup-service';
import { StoragePanel } from '../backup/storage-panel';
import { GUIDES, GuideId, guideFor, isInstalled } from './install-guides';

/** /instalar: the per-platform install guide (detected one first), storage status and backup folder. */
@Component({
  selector: 'app-install-page',
  imports: [StoragePanel, RouterLink],
  templateUrl: './install-page.html',
  styleUrl: './install-page.css',
})
export class InstallPage {
  protected readonly tr = tr;
  private readonly installPrompt = inject(InstallPrompt);
  private readonly storage = inject(StorageStatus);
  protected readonly backup = inject(BackupService);

  private readonly platform = detectPlatform(readPlatformEnv());
  protected readonly installed = isInstalled(this.platform);
  protected readonly blocked = certificateSetupBlocked(this.platform);
  protected readonly installAvailable = this.installPrompt.available;
  protected readonly status = signal('');

  private readonly current: GuideId = guideFor(this.platform);
  protected readonly mine = GUIDES.find((g) => g.id === this.current)!;
  protected readonly others = GUIDES.filter((g) => g.id !== this.current);
  protected readonly isCurrent = (id: GuideId) => id === this.current;

  constructor() {
    void this.backup.refresh().catch(() => undefined); // the folder name lives outside the database
  }

  protected async install(): Promise<void> {
    const r = await this.installPrompt.prompt();
    this.status.set(
      { accepted: tr('Listo: Facturador se está instalando.'), dismissed: tr('Instalación cancelada.'), unavailable: '' }[r],
    );
  }

  protected async chooseFolder(): Promise<void> {
    try {
      await this.backup.chooseFolder();
      this.status.set(tr('Carpeta elegida. Los backups se guardan ahí.'));
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) this.status.set(tr('No se pudo elegir la carpeta.'));
    }
  }

  protected async persist(): Promise<void> {
    const granted = await this.storage.requestPersistence();
    this.status.set(granted ? tr('Listo: almacenamiento seguro activado.') : tr('Firefox no lo concedió. Probá de nuevo.'));
  }
}
