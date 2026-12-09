import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Company, Workspace } from '../../data/models';
import { CompanyRepo } from '../../data/repos/company-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { computeInvoiceTotals } from '../../domain/invoice-rules';
import { CompanyForm } from './company-form';

const COMPANY: Company = {
  cuit: '20111111112',
  razonSocial: 'Mi Negocio',
  condicionIva: 'RI',
  domicilio: 'Calle 1',
  inicioActividades: '2020-01-01',
  iibb: '20111111112',
  environment: 'homo',
  puntoVenta: 1,
};

describe('CompanyForm (M5)', () => {
  let mem: MemoryDb;
  const current = signal<Workspace | null>('real');
  const company = signal<Company | null>(COMPANY);

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    current.set('real');
    company.set(COMPANY);
    await new CompanyRepo(mem.db).save(COMPANY);
    TestBed.configureTestingModule({
      providers: [
        { provide: Database, useValue: mem.db },
        {
          provide: WorkspaceService,
          useValue: { current, company, refreshCompany: async () => company.set(await new CompanyRepo(mem.db).get()) },
        },
      ],
    });
  });

  async function addInvoice(): Promise<void> {
    await new InvoiceRepo(mem.db).insertPending({
      saleId: null, kind: 'factura', letter: 'B', cbteTipo: 6, ptoVta: 1, cbteFch: '2026-12-05', environment: 'homo',
      docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, receiverName: 'Consumidor final',
      totals: computeInvoiceTotals([], 'B'), associatedInvoiceId: null,
    });
  }

  async function render() {
    const fixture = TestBed.createComponent(CompanyForm);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el, cuit: el.querySelector<HTMLInputElement>('#co-cuit')!, hint: () => el.querySelector('#co-cuit-hint')!.textContent!.trim() };
  }

  it('the CUIT can be edited while the real workspace has no invoices', async () => {
    const f = await render();
    expect(f.cuit.readOnly).toBe(false);
    expect(f.hint()).toBe('11 dígitos, con o sin guiones.');
  });

  it('once an invoice exists the CUIT is read-only and the form says why', async () => {
    await addInvoice();
    const f = await render();
    expect(f.cuit.readOnly).toBe(true);
    expect(f.hint()).toMatch(/Ya hay comprobantes emitidos con este CUIT, así que no se puede cambiar/);
  });

  it('a save that changes the CUIT is refused when invoices exist (another tab may have issued one)', async () => {
    const f = await render();
    expect(f.cuit.readOnly).toBe(false);
    f.cuit.value = '20222222223';
    f.cuit.dispatchEvent(new Event('input'));
    await addInvoice();
    f.el.querySelector<HTMLFormElement>('form')!.requestSubmit();
    await vi.waitFor(() => {
      f.fixture.detectChanges();
      expect(f.el.querySelector('.problem')?.textContent).toMatch(/no se puede cambiar/);
    });
    expect((await new CompanyRepo(mem.db).get())!.cuit).toBe(COMPANY.cuit);
  });
});
