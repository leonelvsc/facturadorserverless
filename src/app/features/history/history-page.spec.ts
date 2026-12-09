import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { PendingInvoice } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SyncRepo } from '../../data/repos/sync-repo';
import { InvoiceService } from '../invoicing/invoice-service';
import { HistoryPage } from './history-page';

const invoice = (ptoVta: number): PendingInvoice => ({
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta,
  cbteFch: '2026-12-06',
  environment: 'demo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: { total: 121000, neto: 100000, iva: 21000, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 100000, importe: 21000 }] },
  associatedInvoiceId: null,
});

const OTHER = '6f1c1b8e-0000-4000-8000-000000000004';
const otherHlc = `${'1'.padStart(15, '0')}.000000.${OTHER}`;

describe('HistoryPage "Caja" column', () => {
  let mem: MemoryDb;
  const company = signal({ puntoVenta: 3, environment: 'demo' });
  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    company.set({ puntoVenta: 3, environment: 'demo' });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: Database, useValue: mem.db },
        { provide: WorkspaceService, useValue: { current: signal('demo'), company } },
        { provide: InvoiceService, useValue: { step: signal(null) } },
      ],
    });
  });

  /** An authorized invoice; `copyOf` makes it a copy synced from that register. */
  async function authorized(ptoVta: number, nro: number, copyOf: string | null = null) {
    const invoices = new InvoiceRepo(mem.db);
    const inv = await invoices.insertPending(invoice(ptoVta));
    await invoices.setNumber(inv.id, nro);
    await invoices.markAuthorized(inv.id, { cae: '76123456789012', caeVto: '2026-12-16', observations: [], qrUrl: null });
    if (copyOf) await mem.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', [copyOf, inv.id]));
    return inv;
  }

  async function render() {
    const fixture = TestBed.createComponent(HistoryPage);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      if (!(fixture.nativeElement as HTMLElement).querySelector('tbody')) throw new Error('not loaded');
    });
    return fixture.nativeElement as HTMLElement;
  }

  const headers = (el: HTMLElement) => [...el.querySelectorAll('thead th')].map((th) => th.textContent?.trim());
  const cajaCells = (el: HTMLElement) =>
    [...el.querySelectorAll('tbody td[data-label="Caja"]')].map((td) => td.textContent?.trim());

  /** The visible label of each button in the row (without its visually hidden part). */
  const buttonsOf = (el: HTMLElement, number: string) => {
    const row = [...el.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('th')?.textContent?.includes(number))!;
    return [...row.querySelectorAll('button')].map((b) => {
      const copy = b.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('.visually-hidden').forEach((s) => s.remove());
      return copy.textContent?.replace(/\s+/g, ' ').trim();
    });
  };
  const cajaOf = (el: HTMLElement, number: string) =>
    [...el.querySelectorAll('tbody tr')]
      .find((tr) => tr.querySelector('th')?.textContent?.includes(number))!
      .querySelector('td[data-label="Caja"]')
      ?.textContent?.trim();

  it('names a copy by the register that wrote it, own invoices "Esta caja" whatever their punto de venta', async () => {
    const repo = new SyncRepo(mem.db);
    await repo.enable('Caja 1', 3, 'demo');
    // The other register announced punto de venta 6 after issuing its invoice under 4.
    await repo.applyRemote(
      OTHER,
      [{ seq: 1, hlc: otherHlc, kind: 'register', entityId: OTHER, payload: { name: 'Caja 2 (simulada)', puntoVenta: 6 } }],
      3,
    );
    await authorized(3, 1);
    await authorized(7, 1); // this register's, from before its punto de venta changed
    await authorized(4, 1, OTHER);
    await authorized(9, 1, '6f1c1b8e-0000-4000-8000-000000000009'); // a register this one never heard of

    const el = await render();
    expect(headers(el)).toContain('Caja');
    expect(cajaOf(el, '0003-00000001')).toBe('Esta caja');
    expect(cajaOf(el, '0007-00000001')).toBe('Esta caja');
    expect(cajaOf(el, '0004-00000001')).toBe('Caja 2 (simulada)');
    expect(cajaOf(el, '0009-00000001')).toBe('Punto de venta 0009');
  });

  it("offers PDF A4, Ticket and Anular only for this register's invoices; a copy gets only details, even under this punto de venta", async () => {
    await authorized(3, 1);
    await authorized(3, 2, OTHER);
    await authorized(4, 1, OTHER);
    const el = await render();
    expect(buttonsOf(el, '0003-00000001')).toEqual(['PDF A4', 'Ticket', 'Anular con nota de crédito', 'Ver detalle']);
    expect(buttonsOf(el, '0003-00000002')).toEqual(['Ver detalle']);
    expect(buttonsOf(el, '0004-00000001')).toEqual(['Ver detalle']);
  });

  it('with sync off after the punto de venta changed (3 → 5), invoices of 3 keep their actions and there is no "Caja" column', async () => {
    await authorized(3, 1);
    company.set({ puntoVenta: 5, environment: 'demo' });
    const el = await render();
    expect(headers(el)).not.toContain('Caja');
    expect(buttonsOf(el, '0003-00000001')).toEqual(['PDF A4', 'Ticket', 'Anular con nota de crédito', 'Ver detalle']);
  });

  it('keeps the total on one line', async () => {
    await new InvoiceRepo(mem.db).insertPending(invoice(3));
    await render();
    // jsdom does no layout: check the rule the rendered component brought into the document.
    const css = [...document.querySelectorAll('style')].map((s) => s.textContent ?? '').join('\n');
    expect(css).toMatch(/td\.num[^{]*\{[^}]*white-space:\s*nowrap/);
  });

  it('has no "Caja" column while sync is off and every invoice is this register\'s', async () => {
    await new InvoiceRepo(mem.db).insertPending(invoice(3));
    const el = await render();
    expect(headers(el)).not.toContain('Caja');
    expect(cajaCells(el)).toEqual([]);
  });
});
