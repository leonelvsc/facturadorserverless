import { Component, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { tr } from '../../core/i18n/tr';
import { PRIVATE_ACK_KEY, privateModeGate } from '../../core/private-gate';
import { StorageStatus } from '../../core/storage-status';
import { WorkspaceService } from '../../core/workspace';
import { LiveService } from '../../sync/live/live-service';
import { SyncService } from '../../sync/sync-service';
import { DebugDrawer } from '../debug/debug-drawer';
import { DebugUi } from '../debug/debug-ui';
import { BackupBanner } from '../backup/backup-banner';
import { TopBar } from './top-bar';

function readAck(): boolean {
  try {
    return sessionStorage.getItem(PRIVATE_ACK_KEY) === '1';
  } catch {
    return false;
  }
}

@Component({
  selector: 'app-shell',
  imports: [RouterOutlet, RouterLink, TopBar, DebugDrawer, BackupBanner],
  templateUrl: './shell.html',
  styleUrl: './shell.css',
})
export class Shell {
  protected readonly tr = tr;
  protected readonly debug = inject(DebugUi);
  private readonly router = inject(Router);
  private readonly workspace = inject(WorkspaceService);
  private readonly storage = inject(StorageStatus);

  private readonly acknowledged = signal(readAck());
  private readonly url = signal(this.router.url);
  private readonly gate = computed(() =>
    privateModeGate(this.workspace.current(), this.storage.privateMode(), this.acknowledged()),
  );
  /** The install guide stays reachable so the user can leave the private window. */
  protected readonly blocked = computed(() => this.gate() === 'block' && !this.url().startsWith('/instalar'));
  protected readonly demoPrivate = computed(() => this.gate() === 'banner');

  constructor() {
    // Every workspace page lives in the shell, so the register sync loop starts here (and stays out of the initial
    // bundle). It follows the workspace and only runs while sync is on, in the database leader tab.
    inject(SyncService);
    inject(LiveService);
    this.router.events.subscribe((e) => {
      if (e instanceof NavigationEnd) this.url.set(e.urlAfterRedirects);
    });
  }

  protected continueAnyway(): void {
    try {
      sessionStorage.setItem(PRIVATE_ACK_KEY, '1');
    } catch {
      // The choice then only lasts until the next reload.
    }
    this.acknowledged.set(true);
  }

  /** In-page skip link without touching the URL (the app has a <base href>). */
  protected skipToContent(e: Event, main: HTMLElement): void {
    e.preventDefault();
    main.focus();
  }
}
