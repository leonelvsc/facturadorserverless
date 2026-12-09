import { Component, ElementRef, Injector, afterNextRender, computed, inject, linkedSignal, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type Source, tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { CompanyEnvironment, Invoice, InvoiceStatus } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SaleRepo } from '../../data/repos/sale-repo';
import { type SyncRegister, SyncRepo } from '../../data/repos/sync-repo';
import { formatArs } from '../../domain/money';
import {
  type IssueProblem,
  formatInvoiceNumber,
  formatIsoDate,
  invoiceTitle,
  problemForError,
  problemForOutcome,
} from '../invoicing/invoice-format';
import { InvoiceService } from '../invoicing/invoice-service';
import { ENVIRONMENT_LABEL, IssueUnknownError } from '../invoicing/issue-invoice';
import { IssueProgress } from '../invoicing/issue-progress';
import { type DeliverAction, deliverPdf } from '../pdf/deliver';
import { type InvoicePdfData, type PdfFormat, invoicePdfData, pdfFileName, renderInvoicePdf } from '../pdf/invoice-pdf';
import { clientName, documentLabel } from '../sale/client-labels';
import { type HistoryActions, historyActions } from './history-actions';
import { registerLabel } from './register-label';

const STATUS_LABEL: Record<InvoiceStatus, Source> = {
  pending: 'Pendiente',
  authorized: 'Autorizada',
  rejected: 'Rechazada',
  unknown: 'Sin confirmar',
  needs_review: 'Para revisar',
};
const STATUS_TONE: Record<InvoiceStatus, string> = {
  pending: 'warn',
  authorized: 'ok',
  rejected: 'bad',
  unknown: 'warn',
  needs_review: 'warn',
};
const STATUSES = Object.keys(STATUS_LABEL) as InvoiceStatus[];
/** Environments a real workspace can filter by ('' is every environment). */
const REAL_ENVIRONMENTS: readonly CompanyEnvironment[] = ['homo', 'prod'];

/** What a needs_review row asks the person to check. */
export const REVIEW_HELP =
  'AFIP ya tenía este número con otros datos, así que esta venta no quedó facturada con él. Entrá a “Consulta de comprobantes” en AFIP y compará ese comprobante con esta venta. Si no es esta venta, tocá “Revisado: no es esta venta” y vas a poder volver a facturarla.';

type OpKind = 'nc' | 'retry';
type OpPhase = 'confirm' | 'issuing' | 'done' | 'problem';

/**
 * /comprobantes: invoices and credit notes with filters (the current AFIP environment by default), PDFs,
 * "Anular con nota de crédito", "Reintentar", "Volver a facturar la venta", "Revisado: no es esta venta" and details.
 * With sync on, a "Caja" column names the register of each invoice; other registers' invoices are read-only.
 */
@Component({
  selector: 'app-history-page',
  imports: [IssueProgress, RouterLink],
  templateUrl: './history-page.html',
  styleUrls: ['../admin/admin.css', './history-page.css'],
})
export class HistoryPage {
  protected readonly tr = tr;
  protected readonly clientName = clientName;
  private readonly db = inject(Database);
  private readonly invoicesRepo = new InvoiceRepo(this.db);
  private readonly salesRepo = new SaleRepo(this.db);
  private readonly syncRepo = new SyncRepo(this.db);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  protected readonly service = inject(InvoiceService);
  private readonly detailDialog = viewChild.required<ElementRef<HTMLDialogElement>>('detailDialog');
  private readonly opDialog = viewChild.required<ElementRef<HTMLDialogElement>>('opDialog');
  private readonly reviewDialog = viewChild.required<ElementRef<HTMLDialogElement>>('reviewDialog');

  protected readonly statuses = STATUSES;
  protected readonly statusLabel = STATUS_LABEL;
  protected readonly statusTone = STATUS_TONE;
  protected readonly environments = REAL_ENVIRONMENTS;
  protected readonly environmentLabel = ENVIRONMENT_LABEL;
  protected readonly reviewHelp = REVIEW_HELP;
  protected readonly formatArs = formatArs;
  protected readonly formatNumber = formatInvoiceNumber;
  protected readonly formatDate = formatIsoDate;
  protected readonly title = invoiceTitle;
  protected readonly documentLabel = documentLabel;

  protected readonly invoices = signal<Invoice[]>([]);
  protected readonly loaded = signal(false);
  protected readonly loadError = signal('');
  protected readonly notice = signal('');
  protected readonly status = signal<'' | InvoiceStatus>('');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly detail = signal<Invoice | null>(null);
  /** The company's AFIP environment; the list shows it unless the person picks another one (or all). */
  private readonly currentEnvironment = computed(() => this.workspace.company()?.environment ?? null);
  protected readonly environment = linkedSignal<'' | CompanyEnvironment>(() => this.currentEnvironment() ?? '');
  /** Only the real workspace has more than one environment to choose from. */
  protected readonly real = computed(() => this.workspace.current() === 'real');
  protected readonly emptyTitle = computed(() => {
    const env = this.environment();
    return this.real() && env ? tr('Todavía no emitiste comprobantes en {0}', tr(ENVIRONMENT_LABEL[env])) : tr('Todavía no emitiste comprobantes');
  });
  /** Ids of the sales that can still be invoiced from the counter. */
  private readonly openSales = signal<ReadonlySet<string>>(new Set());
  /** The registers of the sync group (empty while sync is off), to name the register of each invoice. */
  private readonly registers = signal<SyncRegister[]>([]);
  /** The "Caja" column, while sync is on or the list holds copies of other registers' invoices (sync turned off since). */
  protected readonly showRegister = computed(
    () => this.registers().length > 0 || this.invoices().some((i) => i.syncedFrom !== null),
  );

  protected readonly op = signal<{ kind: OpKind; invoice: Invoice } | null>(null);
  protected readonly phase = signal<OpPhase>('confirm');
  protected readonly problem = signal<IssueProblem | null>(null);
  protected readonly result = signal<Invoice | null>(null);
  /** After a failed attempt its stored invoice is what "Reintentar" retries, so no second credit note is created. */
  private retryId: string | null = null;

  protected readonly reviewTarget = signal<Invoice | null>(null);
  protected readonly reviewError = signal('');
  protected readonly reviewBusy = signal(false);

  /** Invoices that already have an authorized credit note. */
  private readonly cancelled = computed(
    () => new Set(this.invoices().filter((i) => i.kind === 'nc' && i.status === 'authorized' && i.associatedInvoiceId).map((i) => i.associatedInvoiceId)),
  );

  constructor() {
    void this.load();
  }

  protected register(i: Invoice): string {
    return registerLabel(i, this.registers());
  }

  protected actions(i: Invoice): HistoryActions {
    return historyActions(i, {
      environment: this.currentEnvironment(),
      cancelled: this.cancelled().has(i.id),
      saleOpen: i.saleId !== null && this.openSales().has(i.saleId),
    });
  }

  protected hasNc(i: Invoice): boolean {
    return i.kind === 'factura' && this.cancelled().has(i.id);
  }

  protected async load(): Promise<void> {
    try {
      const s = this.status();
      // A filtered range always needs the credit notes of the same days; filtering by status is the user's call.
      const [invoices, open, registers] = await Promise.all([
        this.invoicesRepo.list({
          status: s ? [s] : undefined,
          from: this.from() || undefined,
          to: this.to() || undefined,
          environment: this.environment() || undefined,
        }),
        this.salesRepo.list(['open', 'quote']),
        this.syncRepo.registers(),
      ]);
      this.invoices.set(invoices);
      this.openSales.set(new Set(open.map((o) => o.id)));
      this.registers.set(registers);
      this.loadError.set('');
    } catch (e) {
      console.error('No se pudieron leer los comprobantes', e);
      this.loadError.set(tr('No se pudieron leer los comprobantes. Recargá la página.'));
    } finally {
      this.loaded.set(true);
    }
  }

  protected setFilter(kind: 'status' | 'from' | 'to' | 'environment', e: Event): void {
    const v = (e.target as HTMLInputElement | HTMLSelectElement).value;
    if (kind === 'status') this.status.set(v as '' | InvoiceStatus);
    else if (kind === 'environment') this.environment.set(v as '' | CompanyEnvironment);
    else (kind === 'from' ? this.from : this.to).set(v);
    void this.load();
  }

  protected clearFilters(): void {
    this.status.set('');
    this.from.set('');
    this.to.set('');
    this.environment.set(this.currentEnvironment() ?? '');
    void this.load();
  }

  protected get filtered(): boolean {
    return this.status() !== '' || this.from() !== '' || this.to() !== '' || this.environment() !== (this.currentEnvironment() ?? '');
  }

  // ------------------------------------------------------------ PDF

  /** The lines of an invoice's PDF are its sale's (sales are immutable once invoiced). */
  private async pdfData(invoice: Invoice): Promise<InvoicePdfData | null> {
    const company = this.workspace.company();
    if (!company) return null;
    const sale = invoice.saleId ? await this.salesRepo.get(invoice.saleId) : null;
    const associated =
      invoice.kind === 'nc' && invoice.associatedInvoiceId ? ((await this.invoicesRepo.get(invoice.associatedInvoiceId)) ?? undefined) : undefined;
    return invoicePdfData(company, invoice, sale?.lines ?? [], associated);
  }

  protected async pdf(invoice: Invoice, format: PdfFormat, action: DeliverAction = 'download'): Promise<void> {
    this.notice.set('');
    try {
      const data = await this.pdfData(invoice);
      if (!data) throw new Error(tr('Sin datos de la empresa'));
      await deliverPdf(await renderInvoicePdf(data, format), pdfFileName(data, format), action);
    } catch (e) {
      console.error('No se pudo generar el PDF', e);
      this.notice.set(tr('No se pudo generar el PDF. Probá de nuevo.'));
    }
  }

  // ------------------------------------------------------------ Detail

  protected openDetail(i: Invoice): void {
    this.detail.set(i);
    afterNextRender(() => this.detailDialog().nativeElement.showModal(), { injector: this.injector });
  }

  protected closeDetail(): void {
    this.detailDialog().nativeElement.close();
  }

  // ------------------------------------------------------------ Review (I1)

  protected askDismissReview(i: Invoice): void {
    this.reviewTarget.set(i);
    this.reviewError.set('');
    afterNextRender(() => this.reviewDialog().nativeElement.showModal(), { injector: this.injector });
  }

  /** Esc must not close it while the change is being saved. */
  protected onReviewCancel(e: Event): void {
    if (this.reviewBusy()) e.preventDefault();
  }

  protected closeReview(): void {
    if (!this.reviewBusy()) this.reviewDialog().nativeElement.close();
  }

  /** "Revisado: no es esta venta": releases the row (its number stays in a local note) and unlocks the sale. */
  protected async dismissReview(): Promise<void> {
    const target = this.reviewTarget();
    if (!target || this.reviewBusy()) return;
    this.reviewBusy.set(true);
    try {
      await this.service.dismissReview(target.id);
      this.reviewBusy.set(false);
      this.reviewDialog().nativeElement.close();
      this.notice.set(
        tr('{0} {1} quedó revisada. Ya podés volver a facturar la venta.', invoiceTitle(target), formatInvoiceNumber(target.ptoVta, target.nro)),
      );
      await this.load();
    } catch (e) {
      console.error('No se pudo marcar como revisado', e);
      this.reviewError.set(e instanceof Error && e.message ? e.message : tr('No se pudo marcar como revisado. Probá de nuevo.'));
    } finally {
      this.reviewBusy.set(false);
    }
  }

  // ------------------------------------------------------------ Credit note / retry

  protected startOp(kind: OpKind, invoice: Invoice): void {
    this.op.set({ kind, invoice });
    this.problem.set(null);
    this.result.set(null);
    this.retryId = kind === 'retry' ? invoice.id : null;
    this.phase.set('confirm');
    afterNextRender(() => {
      this.opDialog().nativeElement.showModal();
      if (kind === 'retry') void this.runOp();
    }, { injector: this.injector });
  }

  protected closeOp(): void {
    if (this.phase() === 'issuing') return;
    this.opDialog().nativeElement.close();
  }

  /** Esc must not close it while AFIP is answering. */
  protected onCancel(e: Event): void {
    if (this.phase() === 'issuing') e.preventDefault();
  }

  protected async onOpClosed(): Promise<void> {
    this.op.set(null);
    await this.load();
  }

  protected async runOp(): Promise<void> {
    const op = this.op();
    if (!op || this.phase() === 'issuing') return;
    this.phase.set('issuing');
    this.problem.set(null);
    try {
      const out = this.retryId
        ? await this.service.retry(this.retryId)
        : await this.service.issueCreditNote(op.invoice.id);
      if (out.status === 'authorized') {
        this.result.set(out.invoice);
        this.phase.set('done');
      } else {
        if (out.status === 'rejected') this.retryId = out.invoice.id;
        this.problem.set(problemForOutcome(out));
        this.phase.set('problem');
      }
    } catch (e) {
      console.error('No se pudo emitir', e);
      if (e instanceof IssueUnknownError) this.retryId = e.invoice.id;
      this.problem.set(problemForError(e));
      this.phase.set('problem');
    }
    const d = this.opDialog().nativeElement;
    if (!d.open) d.showModal();
    afterNextRender(() => d.querySelector<HTMLElement>('#op-title')?.focus(), { injector: this.injector });
  }

  protected opTitle(): string {
    const op = this.op();
    if (!op) return '';
    const r = this.result();
    if (this.phase() === 'done' && r) return tr('{0} {1} autorizada', invoiceTitle(r), formatInvoiceNumber(r.ptoVta, r.nro));
    if (op.kind === 'nc') return this.phase() === 'issuing' ? tr('Emitiendo la nota de crédito') : tr('Anular con nota de crédito');
    return this.phase() === 'issuing' ? tr('Reintentando') : tr('Reintentar comprobante');
  }
}
