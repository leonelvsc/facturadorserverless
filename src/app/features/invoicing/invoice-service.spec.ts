import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AfipContext } from '../../core/afip-context';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Company } from '../../data/models';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { PV_PENDING_SETTING } from '../../data/repos/sync-repo';
import type { SaleStore } from '../sale/sale-store';
import { InvoiceService, PUNTO_VENTA_PENDING } from './invoice-service';

const COMPANY: Company = {
  cuit: '20111111112',
  razonSocial: 'Almacén Don José',
  condicionIva: 'RI',
  domicilio: 'Av. Siempre Viva 742',
  inicioActividades: '2020-03-01',
  iibb: '901-123456-7',
  environment: 'homo',
  // A pairing's placeholder: the company row needs one.
  puntoVenta: 1,
};

describe('InvoiceService', () => {
  let mem: MemoryDb;
  let afip: { identity: ReturnType<typeof vi.fn>; wsaa: ReturnType<typeof vi.fn>; wsfe: ReturnType<typeof vi.fn>; env: ReturnType<typeof vi.fn> };

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    afip = { identity: vi.fn(async () => null), wsaa: vi.fn(), wsfe: vi.fn(), env: vi.fn(() => 'homo') };
    TestBed.configureTestingModule({
      providers: [
        { provide: AfipContext, useValue: afip },
        { provide: WorkspaceService, useValue: { current: signal('real'), company: signal(COMPANY) } },
      ],
    });
    TestBed.inject(Database).openWith(mem.db);
  });

  it('while a pairing left the punto de venta to choose, nothing is issued and AFIP is never asked', async () => {
    expect(PUNTO_VENTA_PENDING).toBe('Elegí el punto de venta de esta caja antes de facturar.');
    await new SettingsRepo(mem.db).set(PV_PENDING_SETTING, true);
    const service = TestBed.inject(InvoiceService);
    // A sale, a credit note, a retry: the placeholder 1 would number them and name the issue lock.
    const attempts = [
      () => service.issueForSale({} as SaleStore, { paymentMethod: 'efectivo' }),
      () => service.issueCreditNote(crypto.randomUUID()),
      () => service.retry(crypto.randomUUID()),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow(PUNTO_VENTA_PENDING);
    expect(afip.identity).not.toHaveBeenCalled();
    expect(afip.wsaa).not.toHaveBeenCalled();
    expect(afip.wsfe).not.toHaveBeenCalled();

    // Once chosen (the mark gone), it goes on as before: here, to the missing certificate.
    await new SettingsRepo(mem.db).delete(PV_PENDING_SETTING);
    await expect(service.retry(crypto.randomUUID())).rejects.toThrow(/Falta el certificado/);
    expect(afip.identity).toHaveBeenCalledTimes(1);
  });
});
