import type { CompanyEnvironment, Invoice } from '../../data/models';

/** What a row of Comprobantes offers. */
export interface HistoryActions {
  /** "PDF A4" and "Ticket": this register's authorized invoices (a copy's sale lines stay in its register). */
  pdf: boolean;
  /** "Anular con nota de crédito". */
  cancel: boolean;
  /** "Reintentar": settles the stored row (FECompConsultar first when its outcome may have reached AFIP). */
  retry: boolean;
  /** "Volver a facturar la venta": a rejected factura's sale, back on the counter (its lines may have changed). */
  reinvoice: boolean;
  /** "Revisado: no es esta venta": releases a needs_review row so its sale can be invoiced again. */
  dismissReview: boolean;
}

export interface HistoryContext {
  /** The company's current AFIP environment (null while there is no company). */
  environment: CompanyEnvironment | null;
  /** The invoice already has an authorized credit note. */
  cancelled: boolean;
  /** Its sale is still open (or a quote), so it can be invoiced again from the counter. */
  saleOpen: boolean;
}

/** The request may have reached AFIP: only a consult can settle it, never a new request with other data. */
function mayHaveReachedAfip(i: Invoice): boolean {
  return i.status === 'unknown' || (i.status === 'pending' && i.nro !== null);
}

/**
 * The action matrix of Comprobantes.
 * - AFIP calls (cancel, retry) only for rows of the current environment (C1).
 * - A factura is retried only while AFIP may hold it (unknown, or pending with a number, M15). A rejected
 *   factura goes back to the counter instead (I4): retrying it would resend its stored amounts and receiver
 *   even if the sale was edited since.
 * - A credit note's amounts come from the original and never go stale, so a rejected one can be retried.
 * - Dismissing a review is local (no AFIP call), so it is offered in any environment (I1).
 * - Copies synced from another register (syncedFrom set) have no action at all: that register owns them, and their
 *   sale lines stay there, so a PDF would have no items. This register's own invoices keep every action whatever
 *   their punto de venta (it may have changed since). "Ver detalle" is always offered.
 */
export function historyActions(i: Invoice, ctx: HistoryContext): HistoryActions {
  if (i.syncedFrom !== null) return { pdf: false, cancel: false, retry: false, reinvoice: false, dismissReview: false };
  const here = ctx.environment !== null && i.environment === ctx.environment;
  const factura = i.kind === 'factura';
  return {
    pdf: i.status === 'authorized',
    cancel: here && factura && i.status === 'authorized' && !ctx.cancelled,
    retry: here && (mayHaveReachedAfip(i) || (!factura && i.status === 'rejected')),
    reinvoice: factura && i.status === 'rejected' && i.saleId !== null && ctx.saleOpen,
    dismissReview: i.status === 'needs_review',
  };
}
