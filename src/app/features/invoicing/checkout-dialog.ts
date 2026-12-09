import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { type FieldTree, FormField, form, required, submit, validate } from '@angular/forms/signals';
import { toCanvas } from 'qrcode';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import type { Invoice, SaleLine } from '../../data/models';
import { DOC_TIPO } from '../../domain/afip-codes';
import { isValidCuit, normalizeCuit } from '../../domain/cuit';
import { CONSUMIDOR_FINAL_ID_THRESHOLD, requiresReceiverId } from '../../domain/invoice-rules';
import { formatArs } from '../../domain/money';
import { type DeliverAction, deliverPdf } from '../pdf/deliver';
import { type PdfFormat, invoicePdfData, pdfFileName, renderInvoicePdf } from '../pdf/invoice-pdf';
import { clientName, documentLabel } from '../sale/client-labels';
import { SaleStore } from '../sale/sale-store';
import {
  type IssueProblem,
  PAYMENT_METHODS,
  type PaymentMethod,
  formatInvoiceNumber,
  formatIsoDate,
  invoiceTitle,
  problemForError,
  problemForOutcome,
} from './invoice-format';
import { InvoiceService } from './invoice-service';
import { IssueProgress } from './issue-progress';

const DNI = String(DOC_TIPO.DNI);
const CUIT = String(DOC_TIPO.CUIT);
/** Receiver condition while the sale has no client: Consumidor Final. */
const CONSUMIDOR_FINAL = 5;

interface CheckoutModel {
  payment: PaymentMethod;
  /** Select values are strings; they become numbers when the invoice is issued. */
  docTipo: string;
  docNro: string;
}

type Phase = 'form' | 'issuing' | 'done';

function blank(): CheckoutModel {
  return { payment: 'efectivo', docTipo: DNI, docNro: '' };
}

async function drawQr(canvas: HTMLCanvasElement, url: string): Promise<void> {
  try {
    await toCanvas(canvas, url, { width: 168, margin: 1, errorCorrectionLevel: 'M', color: { dark: '#101c2eff', light: '#ffffffff' } });
  } catch (e) {
    console.error('No se pudo dibujar el QR de AFIP', e);
  }
}

/**
 * F2: payment method, the receiver's document when the threshold requires it, then the AFIP steps and the result
 * (letter, number, CAE, CAE vto, QR). The protocol (spec §5.6) lives in issueInvoice; this only drives it.
 */
@Component({
  selector: 'app-checkout-dialog',
  imports: [FormField, IssueProgress],
  templateUrl: './checkout-dialog.html',
  styleUrl: './checkout-dialog.css',
})
export class CheckoutDialog {
  protected readonly tr = tr;
  /** The dialog closed after an invoice was authorized; the store already holds a new empty sale. */
  readonly finished = output<Invoice>();
  /** The dialog closed, whatever the outcome (an unresolved invoice may now lock the sale). */
  readonly closed = output<void>();

  protected readonly store = inject(SaleStore);
  protected readonly invoices = inject(InvoiceService);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly qrCanvas = viewChild<ElementRef<HTMLCanvasElement>>('qr');

  protected readonly methods = PAYMENT_METHODS;
  protected readonly dni = DNI;
  protected readonly cuit = CUIT;
  protected readonly threshold = formatArs(CONSUMIDOR_FINAL_ID_THRESHOLD);

  /** The lines of the invoice in the result, for its PDF. */
  private issuedLines: SaleLine[] = [];

  protected readonly phase = signal<Phase>('form');
  protected readonly problem = signal<IssueProblem | null>(null);
  protected readonly result = signal<Invoice | null>(null);
  protected readonly notice = signal('');

  protected readonly demo = computed(() => this.workspace.current() === 'demo');
  protected readonly total = computed(() => formatArs(this.store.totals().total));
  protected readonly clientName = computed(() => clientName(this.store.client()?.razonSocial));
  /** Spec §6: an anonymous consumidor final at or above the threshold must give a DNI or CUIT. */
  protected readonly needsId = computed(() => {
    const c = this.store.client();
    return (
      (c?.docTipo ?? DOC_TIPO.SIN_IDENTIFICAR) === DOC_TIPO.SIN_IDENTIFICAR &&
      requiresReceiverId(this.store.totals().total, c?.condicionIvaReceptorId ?? CONSUMIDOR_FINAL)
    );
  });
  protected readonly title = computed(() => {
    const r = this.result();
    if (this.phase() === 'done' && r) return tr('{0} autorizada', invoiceTitle(r));
    return this.phase() === 'issuing' ? tr('Facturando: factura {0}', this.store.letter()) : tr('Facturar: factura {0}', this.store.letter());
  });
  protected readonly view = computed(() => {
    const r = this.result();
    return r
      ? {
          title: invoiceTitle(r),
          letter: r.letter,
          number: formatInvoiceNumber(r.ptoVta, r.nro),
          cae: r.cae ?? '',
          caeVto: formatIsoDate(r.caeVto),
          total: formatArs(r.totals.total),
          receiver: [clientName(r.receiverName), documentLabel(r)].filter(Boolean).join(' · '),
        }
      : null;
  });

  protected readonly model = signal<CheckoutModel>(blank());
  protected readonly form = form(this.model, (p) => {
    required(p.docNro, { when: () => this.needsId(), message: () => tr('Ingresá el DNI o el CUIT del cliente.') });
    validate(p.docNro, ({ value, valueOf }) => {
      const v = value().trim();
      if (!this.needsId() || !v) return undefined;
      if (valueOf(p.docTipo) === CUIT) {
        return isValidCuit(v) ? undefined : { kind: 'cuit', message: tr('El CUIT no es válido: revisá los 11 dígitos.') };
      }
      return /^\d{7,8}$/.test(v.replace(/\./g, '')) ? undefined : { kind: 'dni', message: tr('El DNI tiene 7 u 8 dígitos.') };
    });
  });

  constructor() {
    afterRenderEffect(() => {
      const canvas = this.qrCanvas()?.nativeElement;
      const url = this.result()?.qrUrl;
      if (canvas && url) void drawQr(canvas, url);
    });
  }

  /** F2 / Facturar. */
  open(): void {
    const d = this.dialog().nativeElement;
    if (d.open || this.phase() === 'issuing') return;
    this.phase.set('form');
    this.problem.set(null);
    this.result.set(null);
    this.notice.set('');
    this.form().reset(blank());
    // Render the fresh form first, so showModal() gives focus to its autofocus control.
    afterNextRender(() => d.open || d.showModal(), { injector: this.injector });
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  /** Esc must not close it while AFIP is answering. */
  protected onCancel(e: Event): void {
    if (this.phase() === 'issuing') e.preventDefault();
  }

  /** Closing the result (Nueva venta, Esc or ×) starts the next sale. */
  protected async onClose(): Promise<void> {
    const done = this.result();
    if (this.phase() !== 'done' || !done) {
      this.closed.emit();
      return;
    }
    this.phase.set('form');
    this.result.set(null);
    await this.store.reset();
    this.finished.emit(done);
    this.closed.emit();
  }

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.phase() !== 'form') return;
    const submitted = await submit(this.form, async () => {
      await this.issue();
      return undefined;
    });
    if (!submitted && this.form.docNro().invalid()) this.form.docNro().focusBoundControl();
  }

  protected downloadPdf(): Promise<void> {
    return this.deliver('a4', 'download');
  }

  protected downloadTicket(): Promise<void> {
    return this.deliver('ticket80', 'download');
  }

  protected share(): Promise<void> {
    return this.deliver('a4', 'share');
  }

  protected print(): Promise<void> {
    return this.deliver('a4', 'print');
  }

  /** Renders the PDF from the invoice and the lines it was issued with, then hands it over. */
  private async deliver(format: PdfFormat, action: DeliverAction): Promise<void> {
    const invoice = this.result();
    const company = this.workspace.company();
    if (!invoice || !company) return;
    this.notice.set('');
    try {
      const data = invoicePdfData(company, invoice, this.issuedLines);
      await deliverPdf(await renderInvoicePdf(data, format), pdfFileName(data, format), action);
    } catch (e) {
      console.error('No se pudo generar el PDF', e);
      this.notice.set(tr('No se pudo generar el PDF. Probá de nuevo.'));
    }
  }

  private async issue(): Promise<void> {
    const v = this.model();
    // The sale's lines as they are now: they cannot change while the dialog is open.
    this.issuedLines = [...this.store.lines()];
    this.problem.set(null);
    this.phase.set('issuing');
    afterNextRender(() => this.focus('#checkout-title'), { injector: this.injector });
    let problem: IssueProblem | null = null;
    try {
      const out = await this.invoices.issueForSale(this.store, {
        paymentMethod: v.payment,
        receiver: this.needsId() ? { docTipo: Number(v.docTipo), docNro: normalizeCuit(v.docNro) } : undefined,
      });
      if (out.status === 'authorized') {
        this.result.set(out.invoice);
        this.phase.set('done');
      } else {
        problem = problemForOutcome(out);
      }
    } catch (e) {
      console.error('No se pudo facturar', e);
      problem = problemForError(e);
    }
    if (problem) {
      this.problem.set(problem);
      this.phase.set('form');
    }
    // Esc pressed twice without user activation can still close it: show the outcome anyway.
    const d = this.dialog().nativeElement;
    if (!d.open) d.showModal();
    afterNextRender(() => this.focus(problem ? (problem.canRetry ? '#checkout-submit' : '#checkout-cancel') : '#checkout-new'), {
      injector: this.injector,
    });
  }

  private focus(selector: string): void {
    this.dialog().nativeElement.querySelector<HTMLElement>(selector)?.focus();
  }
}
