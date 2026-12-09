import type { Invoice, InvoiceStatus } from '../../data/models';
import { type HistoryActions, historyActions } from './history-actions';

const row = (p: Partial<Invoice>): Invoice =>
  ({ id: 'i', saleId: 's', ptoVta: 3, kind: 'factura', status: 'authorized', nro: 1, environment: 'homo', syncedFrom: null, ...p }) as Invoice;

const OTHER_REGISTER = '6f1c1b8e-0000-4000-8000-000000000004';

const HERE = { environment: 'homo' as const, cancelled: false, saleOpen: true };
const NONE: HistoryActions = { pdf: false, cancel: false, retry: false, reinvoice: false, dismissReview: false };

describe('historyActions (Comprobantes action matrix)', () => {
  const cases: [string, Partial<Invoice>, Partial<HistoryActions>][] = [
    ['authorized factura', { status: 'authorized' }, { pdf: true, cancel: true }],
    ['unknown factura', { status: 'unknown' }, { retry: true }],
    ['pending factura holding a number (M15)', { status: 'pending', nro: 7 }, { retry: true }],
    ['pending factura without a number', { status: 'pending', nro: null }, {}],
    ['rejected factura (I4): back to the counter, never a stale retry', { status: 'rejected', nro: null }, { reinvoice: true }],
    ['needs_review factura (I1)', { status: 'needs_review' }, { dismissReview: true }],
    ['authorized credit note', { kind: 'nc', status: 'authorized' }, { pdf: true }],
    ['rejected credit note: its amounts come from the original', { kind: 'nc', status: 'rejected', nro: null }, { retry: true }],
    ['unknown credit note', { kind: 'nc', status: 'unknown' }, { retry: true }],
    ['pending credit note holding a number', { kind: 'nc', status: 'pending', nro: 3 }, { retry: true }],
    ['needs_review credit note', { kind: 'nc', status: 'needs_review' }, { dismissReview: true }],
  ];
  for (const [name, p, expected] of cases) {
    it(name, () => {
      expect(historyActions(row(p), HERE)).toEqual({ ...NONE, ...expected });
    });
  }

  it("copies synced from another register offer no action at all, not even a PDF (their lines stay there), whatever their punto de venta", () => {
    const statuses: InvoiceStatus[] = ['authorized', 'unknown', 'pending', 'rejected', 'needs_review'];
    for (const status of statuses) {
      for (const kind of ['factura', 'nc'] as const) {
        for (const ptoVta of [3, 4]) {
          const copy = row({ status, kind, ptoVta, nro: status === 'rejected' ? null : 4, syncedFrom: OTHER_REGISTER });
          expect(historyActions(copy, HERE)).toEqual(NONE);
        }
      }
    }
  });

  it('own invoices keep every action whatever their punto de venta (it may have changed since, with sync off)', () => {
    for (const ptoVta of [3, 5, 9]) {
      for (const [, p, expected] of cases) {
        expect(historyActions(row({ ...p, ptoVta }), HERE)).toEqual({ ...NONE, ...expected });
      }
    }
  });

  it('C1: no AFIP action on another environment, but a review can still be dismissed (it is local)', () => {
    const elsewhere = { ...HERE, environment: 'prod' as const };
    const statuses: InvoiceStatus[] = ['authorized', 'unknown', 'pending', 'rejected', 'needs_review'];
    for (const status of statuses) {
      for (const kind of ['factura', 'nc'] as const) {
        const a = historyActions(row({ status, kind, nro: status === 'rejected' ? null : 4 }), elsewhere);
        expect(a.cancel || a.retry).toBe(false);
        expect(a.dismissReview).toBe(status === 'needs_review');
        // The PDF is built locally, so an authorized invoice of this register has one in any environment.
        expect(a.pdf).toBe(status === 'authorized');
      }
    }
    expect(historyActions(row({ status: 'authorized' }), { ...HERE, environment: null }).cancel).toBe(false);
  });

  it('an invoice with an authorized credit note cannot be cancelled again', () => {
    expect(historyActions(row({ status: 'authorized' }), { ...HERE, cancelled: true }).cancel).toBe(false);
  });

  it('"Volver a facturar la venta" only while the sale is still open', () => {
    expect(historyActions(row({ status: 'rejected', nro: null }), { ...HERE, saleOpen: false }).reinvoice).toBe(false);
    expect(historyActions(row({ status: 'rejected', nro: null, saleId: null }), HERE).reinvoice).toBe(false);
  });
});
