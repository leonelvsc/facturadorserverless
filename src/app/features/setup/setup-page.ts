import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { tr } from '../../core/i18n/tr';
import { certificateSetupBlocked, detectPlatform, readPlatformEnv } from '../../core/platform';
import { BackupPanel } from '../backup/backup-panel';
import { StoragePanel } from '../backup/storage-panel';
import { WorkspaceService } from '../../core/workspace';
import { SyncService } from '../../sync/sync-service';
import { CertificateWizard } from './certificate-wizard';
import type { ConnectionReport } from './certificate-setup';
import { CompanyForm } from './company-form';
import { DemoReset } from './demo-reset';
import { EnvironmentPicker } from './environment-picker';
import { JoinGroup } from './join-group';
import { PointOfSalePicker } from './point-of-sale-picker';

/**
 * /configuracion: company, environment (real), certificate, point of sale and demo reset (demo). In the real workspace
 * without a company, "Unirse a un grupo de cajas" comes first (JoinGroup); once a join succeeds, focus goes to the
 * certificate step.
 */
@Component({
  selector: 'app-setup-page',
  imports: [
    JoinGroup,
    CompanyForm,
    EnvironmentPicker,
    CertificateWizard,
    PointOfSalePicker,
    DemoReset,
    BackupPanel,
    StoragePanel,
    RouterLink,
  ],
  templateUrl: './setup-page.html',
  styleUrl: './setup-page.css',
})
export class SetupPage {
  protected readonly tr = tr;
  private readonly workspace = inject(WorkspaceService);
  private readonly sync = inject(SyncService);
  private readonly injector = inject(Injector);
  private readonly certificateTitle = viewChild<ElementRef<HTMLElement>>('certificateTitle');

  protected readonly demo = computed(() => this.workspace.current() === 'demo');
  /** A join began here: its card stays (with its outcome) though the join saves a company. */
  private readonly joinStarted = signal(false);
  protected readonly showJoin = computed(
    () => this.workspace.current() === 'real' && (this.workspace.company() === null || this.joinStarted()),
  );
  /** Safari tabs evict storage after 7 days, so a real certificate waits for the installed app (the demo is exempt). */
  protected readonly certificateBlocked = computed(
    () => !this.demo() && certificateSetupBlocked(detectPlatform(readPlatformEnv())),
  );
  /** The last connection test, shared by the certificate and point-of-sale sections. */
  protected readonly report = signal<ConnectionReport | null>(null);

  /** A certificate is active now: Cajas' waiting state follows at once (not at the next cycle). */
  protected onCertificateActivated(): void {
    void this.sync.refresh();
  }

  protected onJoinStarted(): void {
    this.joinStarted.set(true);
  }

  /** The group's data is here: the next step is this register's own certificate. */
  protected onJoined(): void {
    afterNextRender(() => this.certificateTitle()?.nativeElement.focus(), { injector: this.injector });
  }

  protected onDemoReset(wizard: CertificateWizard): void {
    this.report.set(null);
    void wizard.reload();
  }

  /** After a restore the identity may have been dropped (M4): the wizard then offers the key recovery. */
  protected onRestored(wizard: CertificateWizard): void {
    this.report.set(null);
    void wizard.reload();
  }
}
