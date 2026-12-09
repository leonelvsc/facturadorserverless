import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { Company } from '../../data/models';
import type { SyncRegister } from '../../data/repos/sync-repo';
import { SyncService } from '../../sync/sync-service';
import { axeViolations } from '../caja/caja.spec-util';
import { CertificateSetup, type ConnectionReport } from './certificate-setup';
import { PointOfSalePicker } from './point-of-sale-picker';

const COMPANY: Company = {
  cuit: '20111111112',
  razonSocial: 'Almacén Don José',
  condicionIva: 'RI',
  domicilio: 'Av. Siempre Viva 742',
  inicioActividades: '2020-03-01',
  iibb: '901-123456-7',
  environment: 'homo',
  puntoVenta: 1,
};
const REPORT: ConnectionReport = {
  dummy: 'ok',
  login: 'ok',
  puntosDeVenta: [
    { nro: 3, bloqueado: false },
    { nro: 4, bloqueado: false },
    { nro: 5, bloqueado: true },
  ],
  message: null,
};
const register = (p: Partial<SyncRegister>): SyncRegister => ({
  registerId: crypto.randomUUID(),
  name: 'Caja',
  puntoVenta: null,
  updatedAt: '2026-12-07T12:00:00.000Z',
  lastSeenAt: null,
  self: false,
  ...p,
});
const text = (n: Element | null | undefined) => n?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

/** The section around the picker, as /configuracion has it (its form is labelled by the section's heading). */
@Component({
  imports: [PointOfSalePicker],
  template: `
    <section aria-labelledby="pv-title">
      <h2 id="pv-title">Punto de venta</h2>
      <app-point-of-sale-picker [(report)]="report" />
    </section>
  `,
})
class Host {
  readonly report = signal<ConnectionReport | null>(null);
}

describe('PointOfSalePicker', () => {
  const company = signal<Company | null>(COMPANY);
  const puntoVentaPending = signal(false);
  const registers = signal<SyncRegister[]>([]);

  beforeEach(() => {
    company.set(COMPANY);
    puntoVentaPending.set(false);
    registers.set([]);
    TestBed.configureTestingModule({
      providers: [
        { provide: WorkspaceService, useValue: { company, puntoVentaPending, refreshCompany: vi.fn(async () => undefined) } },
        { provide: Database, useValue: { save: vi.fn() } },
        { provide: CertificateSetup, useValue: { testConnection: vi.fn(async () => REPORT) } },
        { provide: SyncService, useValue: { registers } },
      ],
    });
  });

  async function render(report: ConnectionReport | null = null) {
    const fixture = TestBed.createComponent(Host);
    fixture.componentInstance.report.set(report);
    fixture.detectChanges();
    await fixture.whenStable();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  /** A listed option's label: its number, then its detail line. */
  const labelOf = (el: HTMLElement, id: string) => {
    const label = el.querySelector(`label[for="${id}"]`);
    return `${text(label?.querySelector('.mono'))} ${text(label?.querySelector('.detail'))}`;
  };

  it('says which punto de venta it invoices with', async () => {
    company.set({ ...COMPANY, puntoVenta: 3 });
    const { el } = await render(REPORT);
    expect(text(el.querySelector('.hint'))).toBe('Ahora se factura con el punto de venta 0003.');
    expect(el.querySelector<HTMLInputElement>('#pv-3')!.checked).toBe(true);
  });

  it('while a pairing left it to choose: "Esta caja todavía no tiene punto de venta.", and the placeholder 1 is not offered as chosen', async () => {
    puntoVentaPending.set(true);
    const { el } = await render(REPORT);
    expect(text(el.querySelector('.hint'))).toBe('Esta caja todavía no tiene punto de venta.');
    expect(el.textContent).not.toContain('Ahora se factura');
    expect(el.textContent).not.toContain('0001');
    // No listed punto de venta is chosen for the cashier; the number to type is empty.
    expect(el.querySelector<HTMLInputElement>('#pv-3')!.checked).toBe(false);
    expect(el.querySelector<HTMLInputElement>('#pv-4')!.checked).toBe(false);
    expect(el.querySelector<HTMLInputElement>('#pv-nro')!.value).toBe('');
  });

  it('marks the puntos de venta another register of the group already uses, which stay selectable', async () => {
    registers.set([
      register({ name: 'Caja 3', self: true, puntoVenta: null }),
      register({ name: 'Caja 1', puntoVenta: 3 }),
      register({ name: 'Caja depósito', puntoVenta: 4 }),
      register({ name: 'Caja 2', puntoVenta: 4 }),
    ]);
    puntoVentaPending.set(true);
    const { fixture, el } = await render(REPORT);
    expect(labelOf(el, 'pv-3')).toBe('0003 Habilitado en AFIP, ya lo usa Caja 1');
    expect(labelOf(el, 'pv-4')).toBe('0004 Habilitado en AFIP, ya lo usan Caja depósito y Caja 2');
    // A blocked one is not offered at all, as before.
    expect(el.querySelector('#pv-5')).toBeNull();
    const pv3 = el.querySelector<HTMLInputElement>('#pv-3')!;
    expect(pv3.disabled).toBe(false);
    pv3.click();
    fixture.detectChanges();
    expect(pv3.checked).toBe(true);

    // This register's own punto de venta is not "used by another".
    registers.set([register({ name: 'Caja 1', self: true, puntoVenta: 3 })]);
    fixture.detectChanges();
    expect(labelOf(el, 'pv-3')).toBe('0003 Habilitado en AFIP');
    expect(await axeViolations(el)).toEqual([]);
  });
});
