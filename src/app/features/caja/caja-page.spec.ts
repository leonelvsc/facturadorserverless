import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { CompanyEnvironment, Workspace } from '../../data/models';
import { CajaRepo } from '../../data/repos/caja-repo';
import { BackupService } from '../backup/backup-service';
import { formatDateTimeAr } from './caja-labels';
import { authorizedInvoice, axeViolations, buttonIn, figureIn, labelsIn, stubModalDialogs } from './caja.spec-util';
import { CajaPage } from './caja-page';

describe('CajaPage (/cierre)', () => {
  let mem: MemoryDb;
  let restoreDialogs: () => void;
  const current = signal<Workspace | null>('real');
  const company = signal<{ environment: CompanyEnvironment } | null>({ environment: 'homo' });
  const backup = {
    pendingShare: signal(null),
    backupNow: vi.fn(async () => ({ filename: 'facturador.sql' })),
    sharePending: vi.fn(async () => ({ filename: 'facturador.sql' })),
  };

  beforeAll(async () => {
    mem = await openMemoryDb();
    restoreDialogs = stubModalDialogs();
  });
  afterAll(() => {
    restoreDialogs();
    return mem.close();
  });

  beforeEach(async () => {
    await mem.reset();
    current.set('real');
    company.set({ environment: 'homo' });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: Database, useValue: mem.db },
        { provide: WorkspaceService, useValue: { current, company } },
        { provide: BackupService, useValue: backup },
      ],
    });
  });
  afterEach(() => vi.restoreAllMocks());

  async function render() {
    const fixture = TestBed.createComponent(CajaPage);
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(async () => {
      await fixture.whenStable();
      if (!el.querySelector('app-caja-figures')) throw new Error('not loaded');
    });
    return { fixture, el };
  }

  const settle = (fixture: ComponentFixture<unknown>) => fixture.whenStable();
  const lead = (el: HTMLElement) => el.querySelector('.page-head .lead')?.textContent?.replace(/\s+/g, ' ').trim();
  /** The page's figures (not the closing dialog's). */
  const pageFigures = (el: HTMLElement) => el.querySelector<HTMLElement>('.open-caja app-caja-figures')!;
  const closeDialog = (el: HTMLElement) => el.querySelector<HTMLDialogElement>('app-close-caja-dialog dialog')!;
  const rows = (el: HTMLElement) =>
    [...el.querySelectorAll('tbody tr')].map((tr) =>
      [...tr.querySelectorAll('th, td')].map((c) => c.textContent?.replace(/\s+/g, ' ').trim()),
    );

  it('lead: no cierre and no invoices yet, with the environment note of the real workspace', async () => {
    const { el } = await render();
    expect(el.querySelector('h1')?.textContent?.trim()).toBe('Caja abierta');
    expect(lead(el)).toBe('Todavía no hay comprobantes en esta caja en Homologación.');
  });

  it('lead: since the first invoice, with its date and time; no environment note in the demo workspace', async () => {
    current.set('demo');
    company.set({ environment: 'demo' });
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'demo', payment: 'efectivo' });
    const { firstInvoiceAt } = await new CajaRepo(mem.db).open('demo');
    const { el } = await render();
    expect(lead(el)).toBe(`Desde el primer comprobante, del ${formatDateTimeAr(firstInvoiceAt!)}.`);
    expect(lead(el)).toMatch(/ \d{1,2}:\d{2}\.$/);
  });

  it('lead: since the first invoice, with the environment note of the real workspace', async () => {
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'homo', payment: 'efectivo' });
    const { firstInvoiceAt } = await new CajaRepo(mem.db).open('homo');
    const { el } = await render();
    expect(lead(el)).toBe(`Desde el primer comprobante, del ${formatDateTimeAr(firstInvoiceAt!)} en Homologación.`);
  });

  it('lead: since cierre 1, with its date and time', async () => {
    company.set({ environment: 'prod' });
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'prod', payment: 'efectivo' });
    const cierre = await new CajaRepo(mem.db).close('prod', 0, 1);
    const { el } = await render();
    expect(lead(el)).toBe(`Desde el cierre nº 1 del ${formatDateTimeAr(cierre.closedAt)} en Producción.`);
  });

  it('lead: since cierre 1 in the demo workspace, with a 24-hour time and no environment note', async () => {
    current.set('demo');
    company.set({ environment: 'demo' });
    const cierre = await new CajaRepo(mem.db).close('demo', 0, 1);
    const { el } = await render();
    expect(lead(el)).toBe(`Desde el cierre nº 1 del ${formatDateTimeAr(cierre.closedAt)}.`);
    expect(lead(el)).toMatch(/ \d{1,2}:\d{2}\.$/);
  });

  it('shows the open caja of the company environment only', async () => {
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'homo', payment: 'efectivo' });
    await authorizedInvoice(mem.db, { total: 999_00, environment: 'prod', payment: 'efectivo' });
    const { el } = await render();
    expect(figureIn(pageFigures(el), 'Total de la caja')).toBe('$ 100,00');
    expect(figureIn(pageFigures(el), 'Comprobantes')).toBe('1');
  });

  it('"Cierres anteriores": the empty state, then a table newest first', async () => {
    const first = await render();
    expect(first.el.querySelector('h2#cierres-title')?.textContent?.trim()).toBe('Cierres anteriores');
    expect(first.el.querySelector('table')).toBeNull();
    expect(first.el.textContent).toContain('Todavía no hay cierres.');
    first.fixture.destroy();

    const repo = new CajaRepo(mem.db);
    await authorizedInvoice(mem.db, { total: 1000_00, environment: 'homo', payment: 'efectivo' });
    const c1 = await repo.close('homo', 400_00, 1);
    await authorizedInvoice(mem.db, { total: 50_00, environment: 'homo', payment: 'debito' });
    const c2 = await repo.close('homo', 0, 2);
    const { el } = await render();
    expect([...el.querySelectorAll('thead th')].map((th) => th.textContent?.trim())).toEqual([
      'Nº', 'Fecha y hora', 'Total', 'Efectivo retirado', 'Efectivo que quedó', 'Acciones',
    ]);
    expect(rows(el)).toEqual([
      ['2', formatDateTimeAr(c2.closedAt), '$ 50,00', '$ 0,00', '$ 600,00', 'Ver'],
      ['1', formatDateTimeAr(c1.closedAt), '$ 1.000,00', '$ 400,00', '$ 600,00', 'Ver'],
    ]);
    expect([...el.querySelectorAll('tbody button')].map((b) => b.getAttribute('aria-label'))).toEqual([
      'Ver cierre nº 2',
      'Ver cierre nº 1',
    ]);
  });

  it('"Cierres anteriores": only the table\'s scroll region carries the name, not its section', async () => {
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'homo', payment: 'efectivo' });
    await new CajaRepo(mem.db).close('homo', 0, 1);
    const { el } = await render();
    const section = el.querySelector<HTMLElement>('section.cierres')!;
    expect(section.querySelector('h2')?.textContent?.trim()).toBe('Cierres anteriores');
    expect(section.hasAttribute('aria-labelledby')).toBe(false);
    expect(section.hasAttribute('aria-label')).toBe(false);
    const region = section.querySelector<HTMLElement>('[role="region"]')!;
    expect(region.getAttribute('aria-labelledby')).toBe('cierres-title');
    expect(el.querySelectorAll('[aria-labelledby="cierres-title"]')).toHaveLength(1);
  });

  it('"Ver cierre nº 1" opens its read-only detail with the withdrawal and what was left', async () => {
    await authorizedInvoice(mem.db, { total: 1000_00, environment: 'homo', payment: 'efectivo' });
    await authorizedInvoice(mem.db, { total: 250_00, environment: 'homo', payment: 'qr' });
    await authorizedInvoice(mem.db, { total: 50_00, environment: 'homo', payment: null });
    await new CajaRepo(mem.db).close('homo', 400_00, 1);
    const { fixture, el } = await render();
    el.querySelector<HTMLButtonElement>('button[aria-label="Ver cierre nº 1"]')!.click();
    await settle(fixture);
    const detail = [...el.querySelectorAll('dialog')].find((d) => d.open)!;
    expect(detail.querySelector(`#${detail.getAttribute('aria-labelledby')}`)?.textContent?.trim()).toBe('Cierre nº 1');
    const figures = detail.querySelector('app-caja-figures')!;
    expect(figureIn(figures, 'Efectivo en caja')).toBe('$ 1.000,00');
    expect(figureIn(figures, 'Efectivo retirado')).toBe('$ 400,00');
    expect(figureIn(figures, 'Quedó para la próxima caja')).toBe('$ 600,00');
    expect(figureIn(figures, 'QR')).toBe('$ 250,00');
    expect(figureIn(figures, 'Sin medio de pago')).toBe('$ 50,00');
    expect(figureIn(figures, 'Total de la caja')).toBe('$ 1.300,00');
    // The efectivo is in the efectivo block only, not again among the payment methods.
    expect(labelsIn(figures).filter((l) => l.startsWith('Efectivo'))).toEqual([
      'Efectivo del cierre anterior',
      'Efectivo de esta caja',
      'Efectivo en caja',
      'Efectivo retirado',
    ]);
    expect(detail.querySelector('input')).toBeNull();
    expect(await axeViolations(el)).toEqual([]);
    buttonIn(detail, 'Cerrar')!.click();
    await settle(fixture);
    expect(detail.open).toBe(false);
  });

  it('after closing: the status line, focus back on "Cerrar caja", an empty caja and the new cierre listed', async () => {
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'homo', payment: 'efectivo' });
    const { fixture, el } = await render();
    const status = el.querySelector('.open-caja [role="status"]')!;
    expect(status.textContent?.trim()).toBe('');
    const open = buttonIn(el.querySelector('.open-caja')!, 'Cerrar caja')!;
    open.focus();
    open.click();
    await vi.waitFor(() => expect(closeDialog(el).open).toBe(true));
    buttonIn(closeDialog(el), 'Cerrar caja')!.click();
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(status.textContent?.trim()).toBe('Caja cerrada: cierre nº 1.');
    });
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(figureIn(pageFigures(el), 'Comprobantes')).toBe('0');
    });
    expect(closeDialog(el).open).toBe(false);
    expect(document.activeElement).toBe(open);
    expect(figureIn(pageFigures(el), 'Efectivo del cierre anterior')).toBe('$ 100,00');
    expect(figureIn(pageFigures(el), 'Efectivo de esta caja')).toBe('$ 0,00');
    expect(figureIn(pageFigures(el), 'Total de la caja')).toBe('$ 0,00');
    expect(lead(el)).toMatch(/^Desde el cierre nº 1 del .+ en Homologación\.$/);
    expect(rows(el).map((r) => r[0])).toEqual(['1']);
  });

  it('keeps the backup card', async () => {
    const { fixture, el } = await render();
    const card = el.querySelector<HTMLElement>('section[aria-labelledby="b-title"]')!;
    expect(card.querySelector('h2')?.textContent?.trim()).toBe('Backup');
    buttonIn(card, 'Hacer backup ahora')!.click();
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(card.querySelector('[role="status"]')?.textContent?.trim()).toBe('Listo: facturador.sql.');
    });
    expect(backup.backupNow).toHaveBeenCalledTimes(1);
  });

  it('is axe clean, with cierres listed and the closing dialog open', async () => {
    await authorizedInvoice(mem.db, { total: 100_00, environment: 'homo', payment: 'efectivo' });
    await new CajaRepo(mem.db).close('homo', 0, 1);
    await authorizedInvoice(mem.db, { total: 80_00, environment: 'homo', payment: null });
    const { fixture, el } = await render();
    expect(await axeViolations(el)).toEqual([]);
    buttonIn(el.querySelector('.open-caja')!, 'Cerrar caja')!.click();
    await vi.waitFor(() => expect(closeDialog(el).open).toBe(true));
    await settle(fixture);
    expect(await axeViolations(el)).toEqual([]);
  });
});
