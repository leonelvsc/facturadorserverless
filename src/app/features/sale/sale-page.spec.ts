import { NgTemplateOutlet } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { CajaRepo } from '../../data/repos/caja-repo';
import { ProductRepo } from '../../data/repos/product-repo';
import { DEMO_COMPANY, seedDemo } from '../../data/seed-demo';
import { authorizedInvoice, buttonIn, stubModalDialogs } from '../caja/caja.spec-util';
import { CloseCajaDialog } from '../caja/close-caja-dialog';
import { PageActions } from '../shell/page-actions';
import { SalePage } from './sale-page';
import { SaleStore } from './sale-store';

/** Renders the page and, like the shell, the buttons it puts in the top bar. */
@Component({
  imports: [SalePage, NgTemplateOutlet],
  template: `
    <div class="bar"><ng-container [ngTemplateOutlet]="actions.template()" /></div>
    <app-sale-page />
  `,
})
class Host {
  protected readonly actions = inject(PageActions);
}

describe('SalePage caja buttons', () => {
  let mem: MemoryDb;
  let restoreDialogs: () => void;
  const puntoVentaPending = signal(false);

  beforeAll(async () => {
    mem = await openMemoryDb();
    restoreDialogs = stubModalDialogs();
  });
  afterAll(() => {
    restoreDialogs();
    return mem.close();
  });

  beforeEach(async () => {
    sessionStorage.clear();
    await mem.reset();
    await seedDemo(mem.db);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: WorkspaceService, useValue: { current: signal('demo'), company: signal(DEMO_COMPANY), puntoVentaPending } },
      ],
    });
    puntoVentaPending.set(false);
    TestBed.inject(Database).openWith(mem.db);
  });
  afterEach(() => vi.restoreAllMocks());

  async function render() {
    const fixture = TestBed.createComponent(Host);
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.bar .pill-client')).not.toBeNull();
      expect(el.querySelectorAll('#product-grid tbody tr').length).toBeGreaterThan(0);
    });
    const store = fixture.debugElement.query(By.directive(SalePage)).injector.get(SaleStore);
    return { fixture, el, store };
  }

  it('while this register has no punto de venta yet, invoicing waits: it says so, links to the picker, and F2 opens nothing', async () => {
    puntoVentaPending.set(true);
    const { el, fixture, store } = await render();
    const [product] = await new ProductRepo(mem.db).search('');
    store.addProduct(product, 1000);
    fixture.detectChanges();
    const banner = [...el.querySelectorAll('.banner')].find((b) => b.textContent?.includes('punto de venta'))!;
    expect(banner.querySelector('p')?.textContent?.trim()).toBe('Elegí el punto de venta de esta caja antes de facturar.');
    expect(banner.getAttribute('role')).toBe('status');
    const link = banner.querySelector<HTMLAnchorElement>('a')!;
    expect(link.textContent?.trim()).toBe('Elegir el punto de venta');
    expect(link.getAttribute('href')).toBe('/configuracion');
    expect(store.canInvoice()).toBe(false);
    expect(buttonIn(el, 'F2 Facturar')!.disabled).toBe(true);
    // The preview shows no punto de venta either (never the placeholder).
    expect(el.querySelector('app-ticket-preview .pv .visually-hidden')?.textContent?.trim()).toBe('sin punto de venta');
    fixture.debugElement.query(By.directive(SalePage)).componentInstance.openCheckout();
    await fixture.whenStable();
    expect(el.querySelector<HTMLDialogElement>('#checkout')!.open).toBe(false);

    puntoVentaPending.set(false);
    fixture.detectChanges();
    expect([...el.querySelectorAll('.banner')].some((b) => b.textContent?.includes('punto de venta'))).toBe(false);
    expect(store.canInvoice()).toBe(true);
  });

  it('links "Caja abierta" to /cierre from the top bar', async () => {
    const { el } = await render();
    const link = [...el.querySelectorAll<HTMLAnchorElement>('.bar a.pill')].find((a) => a.textContent?.trim() === 'Caja abierta');
    expect(link?.getAttribute('href')).toBe('/cierre');
  });

  it('opens the closing dialog from "Cerrar caja"', async () => {
    const { el, fixture } = await render();
    const button = buttonIn(el.querySelector('.bar')!, 'Cerrar caja')!;
    button.click();
    await fixture.whenStable();
    const dialog = el.querySelector<HTMLDialogElement>('app-close-caja-dialog dialog')!;
    expect(dialog.open).toBe(true);
  });

  it('closes the caja, says so, and leaves the sale being built untouched', async () => {
    await authorizedInvoice(mem.db, { total: 5000_00, environment: 'demo', payment: 'efectivo' });
    const { el, fixture, store } = await render();
    const [product] = await new ProductRepo(mem.db).search('');
    store.addProduct(product, 2000);
    fixture.detectChanges();
    const lines = JSON.stringify(store.lines());
    const clientBefore = store.client();

    buttonIn(el.querySelector('.bar')!, 'Cerrar caja')!.click();
    await fixture.whenStable();
    const dialog = el.querySelector<HTMLDialogElement>('app-close-caja-dialog dialog')!;
    buttonIn(dialog, 'Cerrar caja')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('p.notice')?.textContent?.trim()).toBe('Caja cerrada: cierre nº 1.');
    });
    expect((await new CajaRepo(mem.db).cierres('demo')).length).toBe(1);
    expect(JSON.stringify(store.lines())).toBe(lines);
    expect(store.lines().length).toBe(1);
    expect(store.client()).toEqual(clientBefore);
  });

  it('keeps the closing notice 15 s when the totals changed, 6 s otherwise', async () => {
    const cierre = await new CajaRepo(mem.db).close('demo', 0, 1);
    const { el, fixture } = await render();
    const dialog = fixture.debugElement.query(By.directive(CloseCajaDialog)).componentInstance as CloseCajaDialog;
    const notice = () => {
      fixture.detectChanges();
      return el.querySelector('p.notice')?.textContent?.trim();
    };
    vi.useFakeTimers();
    try {
      dialog.closed.emit({ cierre, changed: true });
      expect(notice()).toMatch(/^Caja cerrada: cierre nº 1\. Los totales cambiaron mientras confirmabas/);
      vi.advanceTimersByTime(14_999);
      expect(notice()).toMatch(/Los totales cambiaron/);
      vi.advanceTimersByTime(1);
      expect(notice()).toBe('');

      dialog.closed.emit({ cierre, changed: false });
      expect(notice()).toBe('Caja cerrada: cierre nº 1.');
      vi.advanceTimersByTime(5_999);
      expect(notice()).toBe('Caja cerrada: cierre nº 1.');
      vi.advanceTimersByTime(1);
      expect(notice()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});
