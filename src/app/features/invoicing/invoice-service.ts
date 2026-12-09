import { Service, Signal, inject, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { AfipContext } from '../../core/afip-context';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SaleRepo } from '../../data/repos/sale-repo';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { PV_PENDING_SETTING } from '../../data/repos/sync-settings';
import { DOC_TIPO } from '../../domain/afip-codes';
import type { SaleStore } from '../sale/sale-store';
import {
  type IssueDeps,
  type IssueOutcome,
  type IssueReceiver,
  type IssueStep,
  dismissReview,
  issueInvoice,
  retryInvoice,
} from './issue-invoice';
import type { Invoice } from '../../data/models';
import { ANONYMOUS_NAME } from '../sale/client-labels';

/** While a pairing's placeholder punto de venta waits for the cashier's choice, nothing is issued (no AFIP call). */
export const PUNTO_VENTA_PENDING = 'Elegí el punto de venta de esta caja antes de facturar.';

/** Receiver condition while the sale has no client: Consumidor Final. */
const CONSUMIDOR_FINAL = 5;

/** Issues invoices and credit notes for the active workspace (spec §5.6) and exposes the AFIP step in progress. */
@Service()
export class InvoiceService {
  private readonly afip = inject(AfipContext);
  private readonly workspace = inject(WorkspaceService);
  private readonly db = inject(Database);
  private readonly stepState = signal<IssueStep | null>(null);
  private busy = false;

  /** The AFIP step of the issue in progress, or null when idle. */
  readonly step: Signal<IssueStep | null> = this.stepState.asReadonly();

  /**
   * Invoices the sale on the counter. Idempotent per sale: if an earlier attempt's outcome is unknown it is
   * settled with FECompConsultar first, and an already invoiced sale returns its invoice.
   */
  issueForSale(
    store: SaleStore,
    opts: { paymentMethod: string; receiver?: { docTipo: number; docNro: string } },
  ): Promise<IssueOutcome> {
    return this.run(async (deps) => {
      await store.flush();
      const draftError = store.error();
      if (draftError) throw new Error(draftError);
      const sale = store.sale();
      if (!sale?.id || store.lines().length === 0) throw new Error(tr('La venta no tiene ítems.'));

      const client = store.client();
      const receiver: IssueReceiver = {
        docTipo: opts.receiver?.docTipo ?? client?.docTipo ?? DOC_TIPO.SIN_IDENTIFICAR,
        docNro: opts.receiver?.docNro ?? client?.docNro ?? '0',
        condicionIvaReceptorId: client?.condicionIvaReceptorId ?? CONSUMIDOR_FINAL,
        name: client?.razonSocial ?? ANONYMOUS_NAME,
      };
      await deps.sales.setPayment(sale.id, opts.paymentMethod);
      return issueInvoice(deps, { saleId: sale.id, kind: 'factura', letter: store.letter(), lines: store.lines(), receiver });
    });
  }

  /** "Anular con nota de crédito": a credit note for the full amount of an authorized invoice (once per invoice). */
  issueCreditNote(invoiceId: string): Promise<IssueOutcome> {
    return this.run(async (deps) => {
      const original = await deps.invoices.get(invoiceId);
      if (!original) throw new Error(tr('No se encontró la factura.'));
      const sale = original.saleId ? await deps.sales.get(original.saleId) : null;
      return issueInvoice(deps, {
        saleId: original.saleId,
        kind: 'nc',
        letter: original.letter,
        lines: sale?.lines ?? [],
        receiver: {
          docTipo: original.docTipo,
          docNro: original.docNro,
          condicionIvaReceptorId: original.condicionIvaReceptorId,
          name: original.receiverName,
        },
        associated: original,
      });
    });
  }

  /** "Reintentar" for a stored invoice: FECompConsultar first when its outcome is unknown. */
  retry(invoiceId: string): Promise<IssueOutcome> {
    return this.run((deps) => retryInvoice(deps, invoiceId));
  }

  /** "Revisado: no es esta venta": releases a needs_review invoice so its sale can be invoiced again (no AFIP call). */
  dismissReview(invoiceId: string): Promise<Invoice> {
    return dismissReview(new InvoiceRepo(this.db), invoiceId);
  }

  private async run<T>(fn: (deps: IssueDeps) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error(tr('Ya se está emitiendo un comprobante. Esperá a que termine.'));
    this.busy = true;
    try {
      return await fn(await this.deps());
    } finally {
      this.busy = false;
      this.stepState.set(null);
    }
  }

  private async deps(): Promise<IssueDeps> {
    const company = this.workspace.company();
    if (!company) throw new Error(tr('Completá los datos de la empresa en Configuración antes de facturar.'));
    // Demo data in the real workspace would send real AFIP requests stored as demo invoices (watermarked as such).
    if (this.workspace.current() === 'real' && company.environment === 'demo') {
      throw new Error(tr('Los datos de la empresa son de la demo: elegí Homologación o Producción en Configuración antes de facturar.'));
    }
    // The placeholder 1 would number the comprobante and name its issue lock: read now, not from a screen's state.
    if ((await new SettingsRepo(this.db).get<unknown>(PV_PENDING_SETTING)) !== null) throw new Error(tr(PUNTO_VENTA_PENDING));
    const identity = await this.afip.identity();
    if (!identity) throw new Error(tr('Falta el certificado de AFIP. Cargalo en Configuración antes de facturar.'));
    return {
      wsaa: this.afip.wsaa(),
      wsfe: this.afip.wsfe(),
      identity,
      env: this.afip.env(),
      company,
      invoices: new InvoiceRepo(this.db),
      sales: new SaleRepo(this.db),
      onStep: (s) => this.stepState.set(s),
    };
  }
}
