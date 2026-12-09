import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { SaleLine } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SaleRepo } from '../../data/repos/sale-repo';
import { computeInvoiceTotals } from '../../domain/invoice-rules';
import { OpenSalesPage } from './open-sales-page';

const LINE: SaleLine = {
  productId: null, code: 'X', description: 'Yerba', qtyMilli: 1000, unitPrice: 485000, iva: { kind: 'gravado', ivaId: 5 },
};

describe('OpenSalesPage (M2)', () => {
  let mem: MemoryDb;
  let sales: SaleRepo;
  let invoices: InvoiceRepo;

  // jsdom has no modal dialogs: just enough of one for the confirm step.
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  const stubbed = !('showModal' in HTMLDialogElement.prototype);

  beforeAll(async () => {
    mem = await openMemoryDb();
    if (stubbed) {
      proto['showModal'] = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
      };
      proto['close'] = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
      };
    }
  });
  afterAll(() => {
    if (stubbed) {
      delete proto['showModal'];
      delete proto['close'];
    }
    return mem.close();
  });

  beforeEach(async () => {
    await mem.reset();
    sales = new SaleRepo(mem.db);
    invoices = new InvoiceRepo(mem.db);
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: Database, useValue: mem.db }] });
  });

  async function openSale(): Promise<string> {
    const s = await sales.create();
    await sales.saveDraft({ ...s, lines: [LINE] });
    return s.id;
  }

  async function invoiceFor(saleId: string, nro: number | null, ptoVta = 3) {
    const inv = await invoices.insertPending({
      saleId, kind: 'factura', letter: 'B', cbteTipo: 6, ptoVta, cbteFch: '2026-12-05', environment: 'demo',
      docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, receiverName: 'Consumidor final',
      totals: computeInvoiceTotals([], 'B'), associatedInvoiceId: null,
    });
    if (nro !== null) await invoices.setNumber(inv.id, nro);
    return inv;
  }

  async function render() {
    const fixture = TestBed.createComponent(OpenSalesPage);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      if (!(fixture.nativeElement as HTMLElement).querySelector('tbody')) throw new Error('not loaded');
    });
    return fixture;
  }

  const rowsOf = (el: HTMLElement) =>
    [...el.querySelectorAll('tbody tr')].map((tr) => ({
      discard: !!tr.querySelector('button.btn-danger'),
      hint: tr.querySelector('.hint')?.textContent?.trim() ?? '',
    }));

  it('hides "Descartar" while the sale has an unresolved invoice holding a number, and says what to do', async () => {
    const free = await openSale();
    const unknown = await openSale();
    const review = await openSale();
    const unnumbered = await openSale();
    await invoices.markUnknown((await invoiceFor(unknown, 1)).id);
    await invoices.markNeedsReview((await invoiceFor(review, 2)).id, 'otros datos');
    await invoiceFor(unnumbered, null);

    const fixture = await render();
    const el = fixture.nativeElement as HTMLElement;
    const page = fixture.componentInstance as unknown as { sales: () => { id: string }[] };
    const byId = new Map(page.sales().map((s, i) => [s.id, rowsOf(el)[i]]));
    expect(byId.get(free)).toEqual({ discard: true, hint: '' });
    expect(byId.get(unnumbered)).toEqual({ discard: true, hint: '' });
    expect(byId.get(unknown)).toEqual({ discard: false, hint: 'Reintentá el comprobante primero.' });
    expect(byId.get(review)).toEqual({ discard: false, hint: 'Revisá el comprobante en Comprobantes primero.' });
  });

  it('an unresolved invoice issued under an earlier punto de venta still blocks discarding (sync off, 7 → 3)', async () => {
    const id = await openSale();
    await invoices.markUnknown((await invoiceFor(id, 1, 7)).id);
    const fixture = await render();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector<HTMLButtonElement>('tbody button.btn-danger')).toBeNull();
    expect(rowsOf(el)).toEqual([{ discard: false, hint: 'Reintentá el comprobante primero.' }]);
  });

  it('refuses to discard a sale whose invoice became unresolved after the list was read', async () => {
    const id = await openSale();
    const fixture = await render();
    const el = fixture.nativeElement as HTMLElement;
    el.querySelector<HTMLButtonElement>('tbody button.btn-danger')!.click();
    fixture.detectChanges();
    await invoiceFor(id, 5); // another tab started invoicing it

    const confirm = [...el.querySelectorAll<HTMLButtonElement>('dialog .btn-danger')].at(-1)!;
    confirm.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.notice')?.textContent).toContain('No se puede descartar');
    });
    expect((await sales.get(id))!.status).toBe('open');
  });
});
