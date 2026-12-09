import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { Cierre } from '../../data/models';
import { CajaRepo, type OpenCaja } from '../../data/repos/caja-repo';
import type { Efectivo } from '../../domain/caja';
import { formatArs } from '../../domain/money';
import { BackupCancelledError, BackupService, ShareNeedsTapError } from '../backup/backup-service';
import { ENVIRONMENT_LABEL } from '../invoicing/issue-invoice';
import { CajaFigures } from './caja-figures';
import { cajaClosedMessage, formatDateTimeAr } from './caja-labels';
import { CloseCajaDialog } from './close-caja-dialog';

/** /cierre: the open caja of the company's AFIP environment, closing it, the cierres before it and the backup. */
@Component({
  selector: 'app-caja-page',
  imports: [CajaFigures, CloseCajaDialog],
  template: `
    <div class="page">
      <header class="page-head">
        <div>
          <h1>{{ tr('Caja abierta') }}</h1>
          <p class="lead">{{ lead() }}</p>
        </div>
      </header>

      <div class="card open-caja">
        @if (error()) {
          <div class="alert" role="alert"><p>{{ error() }}</p></div>
        } @else if (caja(); as c) {
          <app-caja-figures [totals]="c.totals" [efectivo]="c.efectivo" />
          <div class="actions start">
            <button #closeButton type="button" class="btn btn-primary" (click)="closeDialog.open(closeButton)">
              {{ tr('Cerrar caja') }}
            </button>
          </div>
        } @else {
          <p class="lead">{{ tr('Calculando…') }}</p>
        }
        <p class="notice" role="status">{{ status() }}</p>
      </div>

      <!-- Not a landmark itself: the table's scrollable region below is the one labelled "Cierres anteriores". -->
      <section class="cierres">
        <h2 id="cierres-title">{{ tr('Cierres anteriores') }}</h2>
        @if (cierres().length === 0) {
          <p class="hint">{{ tr('Todavía no hay cierres.') }}</p>
        } @else {
          <div class="table-wrapper" role="region" aria-labelledby="cierres-title" tabindex="0">
            <table>
              <thead>
                <tr>
                  <th scope="col">{{ tr('Nº') }}</th>
                  <th scope="col">{{ tr('Fecha y hora') }}</th>
                  <th scope="col" class="num">{{ tr('Total') }}</th>
                  <th scope="col" class="num">{{ tr('Efectivo retirado') }}</th>
                  <th scope="col" class="num">{{ tr('Efectivo que quedó') }}</th>
                  <th scope="col"><span class="visually-hidden">{{ tr('Acciones') }}</span></th>
                </tr>
              </thead>
              <tbody>
                @for (c of cierres(); track c.id) {
                  <tr>
                    <th scope="row">{{ c.numero }}</th>
                    <td [attr.data-label]="tr('Fecha y hora')">{{ dateTime(c.closedAt) }}</td>
                    <td [attr.data-label]="tr('Total')" class="num">{{ ars(c.totals.total) }}</td>
                    <td [attr.data-label]="tr('Efectivo retirado')" class="num">{{ ars(c.efectivoRetirado) }}</td>
                    <td [attr.data-label]="tr('Efectivo que quedó')" class="num">{{ ars(c.efectivoFinal) }}</td>
                    <td class="row-actions">
                      <button
                        type="button"
                        class="btn btn-small"
                        [attr.aria-label]="tr('Ver cierre nº {0}', c.numero)"
                        (click)="openDetail(c)"
                      >
                        {{ tr('Ver') }}
                      </button>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </section>

      <section class="card" aria-labelledby="b-title">
        <h2 id="b-title">{{ tr('Backup') }}</h2>
        <p id="backup-hint" class="hint">
          {{ tr('Guarda un archivo .sql con todos tus datos. Hacelo al cerrar el día y guardalo fuera de este dispositivo.') }}
        </p>
        <div class="actions start">
          <button type="button" class="btn" [disabled]="backingUp()" aria-describedby="backup-hint" (click)="backupNow()">
            {{ tr('Hacer backup ahora') }}
          </button>
          @if (pendingShare()) {
            <button type="button" class="btn btn-primary" [disabled]="backingUp()" (click)="sharePending()">
              {{ tr('Compartir backup') }}
            </button>
          }
        </div>
        <p class="hint" role="status">{{ backupStatus() }}</p>
      </section>
    </div>

    <app-close-caja-dialog #closeDialog (closed)="onClosed($event)" />

    <dialog #detailDialog class="modal" aria-labelledby="cierre-title" closedby="closerequest">
      @if (detail(); as d) {
        <div class="head">
          <h2 id="cierre-title">{{ tr('Cierre nº {0}', d.cierre.numero) }}</h2>
          <p class="hint">{{ dateTime(d.cierre.closedAt) }}</p>
        </div>
        <div class="body">
          <app-caja-figures
            [totals]="d.cierre.totals"
            [efectivo]="d.efectivo"
            [retirado]="d.cierre.efectivoRetirado"
            [final]="d.cierre.efectivoFinal"
          />
          <div class="actions">
            <button type="button" class="btn btn-primary" (click)="closeDetail()">{{ tr('Cerrar') }}</button>
          </div>
        </div>
      }
    </dialog>
  `,
  styleUrls: ['../admin/admin.css'],
  styles: `
    .card {
      display: grid;
      gap: 12px;
      padding: 16px 18px;
      border: 1px solid var(--rule);
      border-radius: 12px;
      background: var(--sheet);
    }
    .open-caja app-caja-figures {
      max-inline-size: 34rem;
    }
    .cierres {
      display: grid;
      gap: 12px;
    }
  `,
})
export class CajaPage {
  protected readonly tr = tr;
  private readonly db = inject(Database);
  private readonly backup = inject(BackupService);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly detailDialog = viewChild.required<ElementRef<HTMLDialogElement>>('detailDialog');

  protected readonly ars = formatArs;
  protected readonly dateTime = formatDateTimeAr;

  protected readonly caja = signal<OpenCaja | null>(null);
  protected readonly cierres = signal<Cierre[]>([]);
  protected readonly error = signal('');
  /** The outcome of the last closing. */
  protected readonly status = signal('');
  protected readonly detail = signal<{ cierre: Cierre; efectivo: Efectivo } | null>(null);
  protected readonly backingUp = signal(false);
  protected readonly backupStatus = signal('');

  /** Only the company's current AFIP environment counts: test invoices never add to a real caja. */
  private readonly environment = computed(() => this.workspace.company()?.environment ?? 'demo');
  private readonly environmentNote = computed(() =>
    this.workspace.current() === 'real' ? tr(' en {0}', tr(ENVIRONMENT_LABEL[this.environment()])) : '',
  );
  protected readonly lead = computed(() => {
    const c = this.caja();
    if (!c) return '';
    const since = c.since
      ? tr('Desde el cierre nº {0} del {1}', c.numero - 1, formatDateTimeAr(c.since))
      : c.firstInvoiceAt
        ? tr('Desde el primer comprobante, del {0}', formatDateTimeAr(c.firstInvoiceAt))
        : tr('Todavía no hay comprobantes en esta caja');
    return `${since}${this.environmentNote()}.`;
  });

  /** M11: set when the share sheet needs a fresh tap ("Compartir backup"). */
  protected readonly pendingShare = this.backup.pendingShare;

  constructor() {
    void this.load();
  }

  protected onClosed(e: { cierre: Cierre; changed: boolean }): void {
    this.status.set(cajaClosedMessage(e));
    void this.load();
  }

  protected openDetail(cierre: Cierre): void {
    const inicial = cierre.efectivoInicial;
    this.detail.set({ cierre, efectivo: { inicial, caja: cierre.efectivoCaja, enCaja: inicial + cierre.efectivoCaja } });
    afterNextRender(() => this.detailDialog().nativeElement.showModal(), { injector: this.injector });
  }

  protected closeDetail(): void {
    this.detailDialog().nativeElement.close();
  }

  protected backupNow(): Promise<void> {
    return this.runBackup(tr('Haciendo el backup…'), () => this.backup.backupNow());
  }

  /** A fresh click, so the share sheet gets its own user activation. */
  protected sharePending(): Promise<void> {
    return this.runBackup('', () => this.backup.sharePending());
  }

  private async runBackup(working: string, task: () => Promise<{ filename: string }>): Promise<void> {
    this.backingUp.set(true);
    this.backupStatus.set(working);
    try {
      const r = await task();
      this.backupStatus.set(tr('Listo: {0}.', r.filename));
    } catch (e) {
      if (e instanceof BackupCancelledError || e instanceof ShareNeedsTapError) this.backupStatus.set(e.message);
      else {
        console.error('No se pudo hacer el backup', e);
        this.backupStatus.set(tr('No se pudo hacer el backup. Probá de nuevo.'));
      }
    } finally {
      this.backingUp.set(false);
    }
  }

  private async load(): Promise<void> {
    const environment = this.environment();
    try {
      const repo = new CajaRepo(this.db);
      const caja = await repo.open(environment);
      const cierres = await repo.cierres(environment);
      this.caja.set(caja);
      this.cierres.set(cierres);
      this.error.set('');
    } catch (e) {
      console.error('No se pudo leer la caja', e);
      this.error.set(tr('No se pudo leer la caja. Recargá la página.'));
    }
  }
}
