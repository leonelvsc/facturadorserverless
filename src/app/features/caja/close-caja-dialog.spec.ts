import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Cierre } from '../../data/models';
import { CajaRepo } from '../../data/repos/caja-repo';
import { cajaClosedMessage } from './caja-labels';
import {
  authorizedInvoice,
  axeViolations,
  buttonIn,
  figureIn,
  labelsIn,
  stubModalDialogs,
  typeInto,
} from './caja.spec-util';
import { CloseCajaDialog } from './close-caja-dialog';

describe('CloseCajaDialog', () => {
  let mem: MemoryDb;
  let restoreDialogs: () => void;
  let opener: HTMLButtonElement;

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
    opener = document.createElement('button');
    opener.textContent = 'Abrir';
    document.body.append(opener);
    opener.focus();
    TestBed.configureTestingModule({
      providers: [
        { provide: Database, useValue: mem.db },
        { provide: WorkspaceService, useValue: { current: signal('demo'), company: signal({ environment: 'demo' }) } },
      ],
    });
  });
  afterEach(() => {
    opener.remove();
    vi.restoreAllMocks();
  });

  /** The sketch of the spec: $ 10.000,00 left by cierre 1, then efectivo, débito and transferencia. */
  async function sketchCaja(): Promise<void> {
    await authorizedInvoice(mem.db, { total: 10000_00, environment: 'demo', payment: 'efectivo' });
    await new CajaRepo(mem.db).close('demo', 0, 1);
    await authorizedInvoice(mem.db, { total: 35300_00, environment: 'demo', payment: 'efectivo' });
    await authorizedInvoice(mem.db, { total: 12000_00, environment: 'demo', payment: 'debito' });
    await authorizedInvoice(mem.db, { total: 8500_00, environment: 'demo', payment: 'transferencia' });
  }

  async function openDialog() {
    const fixture = TestBed.createComponent(CloseCajaDialog);
    const closed: { cierre: Cierre; changed: boolean }[] = [];
    fixture.componentInstance.closed.subscribe((e) => closed.push(e));
    await fixture.whenStable();
    await fixture.componentInstance.open(opener);
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const dialog = host.querySelector('dialog')!;
    const input = dialog.querySelector<HTMLInputElement>(`#${dialog.querySelector('label')!.htmlFor}`)!;
    return { fixture, host, dialog, input, closed };
  }

  const settle = (fixture: ComponentFixture<unknown>) => fixture.whenStable();
  const confirm = (dialog: HTMLDialogElement) => buttonIn(dialog, 'Cerrar caja')!.click();
  /** The error texts the field points to with aria-describedby. */
  const errorOf = (dialog: HTMLDialogElement, input: HTMLInputElement) =>
    (input.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .map((id) => (id ? dialog.querySelector(`#${id}`) : null))
      .filter((e) => e?.classList.contains('error'))
      .map((e) => e!.textContent!.trim());

  it("shows the open caja's figures with the exact labels, and a labelled decimal field", async () => {
    await sketchCaja();
    const { dialog, input } = await openDialog();
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector(`#${dialog.getAttribute('aria-labelledby')}`)?.textContent?.trim()).toBe('Cerrar caja');
    const figures = dialog.querySelector('app-caja-figures')!;
    expect(labelsIn(figures)).toEqual([
      'Efectivo del cierre anterior',
      'Efectivo de esta caja',
      'Efectivo en caja',
      'Débito',
      'Transferencia',
      'Total de la caja',
      'Comprobantes',
      'Notas de crédito',
      'Factura A',
      'Factura B',
      'Factura C',
    ]);
    expect(figureIn(figures, 'Efectivo del cierre anterior')).toBe('$ 10.000,00');
    expect(figureIn(figures, 'Efectivo de esta caja')).toBe('$ 35.300,00');
    expect(figureIn(figures, 'Efectivo en caja')).toBe('$ 45.300,00');
    expect(figureIn(figures, 'Débito')).toBe('$ 12.000,00');
    expect(figureIn(figures, 'Total de la caja')).toBe('$ 55.800,00');
    expect(figureIn(figures, 'Comprobantes')).toBe('3');
    expect(dialog.querySelector(`label[for="${input.id}"]`)?.textContent?.trim()).toBe('Efectivo retirado');
    expect(input.type).toBe('text');
    expect(input.getAttribute('inputmode')).toBe('decimal');
    expect(input.readOnly).toBe(false);
    expect(figureIn(dialog, 'Queda para la próxima caja')).toBe('$ 45.300,00');
  });

  it('typing 40.000,50 updates "Queda para la próxima caja" to efectivo en caja minus the withdrawal', async () => {
    await sketchCaja();
    const { fixture, dialog, input } = await openDialog();
    typeInto(input, '40.000,50');
    await settle(fixture);
    expect(figureIn(dialog, 'Queda para la próxima caja')).toBe('$ 5.299,50'); // 4530000 − 4000050
  });

  it('a blank withdrawal saves retirado 0', async () => {
    await sketchCaja();
    const close = vi.spyOn(CajaRepo.prototype, 'close');
    const { fixture, dialog, closed } = await openDialog();
    confirm(dialog);
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    await settle(fixture);
    expect(close).toHaveBeenCalledWith('demo', 0, 2);
    expect(closed[0].cierre).toMatchObject({ numero: 2, efectivoRetirado: 0, efectivoFinal: 45300_00 });
  });

  it('refuses text that is not an amount, with a Spanish message on the field, and never calls close', async () => {
    await sketchCaja();
    const close = vi.spyOn(CajaRepo.prototype, 'close');
    const { fixture, dialog, input } = await openDialog();
    typeInto(input, 'abc');
    confirm(dialog);
    await settle(fixture);
    expect(errorOf(dialog, input)).toEqual(['Ingresá un importe válido, por ejemplo 15000,50.']);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(close).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
  });

  it('refuses more than the efectivo en caja with the RetiroError message', async () => {
    await sketchCaja();
    const close = vi.spyOn(CajaRepo.prototype, 'close');
    const { fixture, dialog, input } = await openDialog();
    typeInto(input, '45.300,01');
    confirm(dialog);
    await settle(fixture);
    expect(errorOf(dialog, input)).toEqual(['El efectivo retirado tiene que estar entre $ 0,00 y $ 45.300,00.']);
    expect(close).not.toHaveBeenCalled();
  });

  it('shows the RetiroError of the save when the till shrank after the dialog opened, and saves nothing', async () => {
    await sketchCaja();
    const { fixture, dialog, input, closed } = await openDialog();
    await authorizedInvoice(mem.db, { total: 300_00, environment: 'demo', payment: 'efectivo', kind: 'nc' });
    typeInto(input, '45.300,00');
    confirm(dialog);
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(errorOf(dialog, input)).toEqual(['El efectivo retirado tiene que estar entre $ 0,00 y $ 45.000,00.']);
    });
    expect(figureIn(dialog.querySelector('app-caja-figures')!, 'Efectivo en caja')).toBe('$ 45.000,00');
    expect(closed).toEqual([]);
    expect(await new CajaRepo(mem.db).cierres('demo')).toHaveLength(1);
    expect(dialog.open).toBe(true);
  });

  it('with no efectivo to withdraw, the field is read-only at 0 with a hint', async () => {
    await authorizedInvoice(mem.db, { total: 500_00, environment: 'demo', payment: 'debito' });
    const close = vi.spyOn(CajaRepo.prototype, 'close');
    const { fixture, dialog, input, closed } = await openDialog();
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe('0,00');
    const hint = [...dialog.querySelectorAll('.hint')].find((p) => p.textContent?.trim() === 'No hay efectivo para retirar.');
    expect(hint).toBeTruthy();
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(hint!.id);
    confirm(dialog);
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    await settle(fixture);
    expect(close).toHaveBeenCalledWith('demo', 0, 1);
  });

  it('"Cancelar" is autofocused and closes without saving; focus returns to the opener', async () => {
    await sketchCaja();
    const close = vi.spyOn(CajaRepo.prototype, 'close');
    const { fixture, dialog, closed } = await openDialog();
    const cancel = buttonIn(dialog, 'Cancelar')!;
    expect(cancel.hasAttribute('autofocus')).toBe(true);
    expect(document.activeElement).toBe(cancel);
    cancel.click();
    await settle(fixture);
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(close).not.toHaveBeenCalled();
    expect(closed).toEqual([]);
    expect(await new CajaRepo(mem.db).cierres('demo')).toHaveLength(1);
  });

  it('a double click on "Cerrar caja" saves one cierre', async () => {
    await sketchCaja();
    const close = vi.spyOn(CajaRepo.prototype, 'close');
    const { fixture, dialog, closed } = await openDialog();
    const button = buttonIn(dialog, 'Cerrar caja')!;
    button.click();
    button.click();
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    await settle(fixture);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await new CajaRepo(mem.db).cierres('demo')).toHaveLength(2);
  });

  it('while saving, the dialog cannot be dismissed and a second "Cerrar caja" does nothing', async () => {
    await sketchCaja();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const real = CajaRepo.prototype.close;
    const close = vi
      .spyOn(CajaRepo.prototype, 'close')
      .mockImplementation(async function (this: CajaRepo, env, retirado, expectedNumero) {
        await gate;
        return real.call(this, env, retirado, expectedNumero);
      });
    const { fixture, dialog, closed } = await openDialog();
    const idle = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(idle);
    expect(idle.defaultPrevented).toBe(false);
    expect(dialog.getAttribute('closedby')).toBe('closerequest');

    confirm(dialog);
    await settle(fixture);
    expect(dialog.getAttribute('closedby')).toBe('none');
    const busy = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(busy);
    expect(busy.defaultPrevented).toBe(true);
    const saving = buttonIn(dialog, 'Cerrando…')!;
    expect(saving).toBeTruthy();
    expect(saving.getAttribute('aria-disabled')).toBe('true');
    saving.click();
    buttonIn(dialog, 'Cancelar')!.click();
    await settle(fixture);
    expect(dialog.open).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);

    finish();
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    await settle(fixture);
    expect(dialog.open).toBe(false);
  });

  it('on success closes, returns focus to the opener and emits closed with changed: false', async () => {
    await sketchCaja();
    const { fixture, dialog, input, closed } = await openDialog();
    typeInto(input, '40.000,50');
    confirm(dialog);
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    await settle(fixture);
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(closed[0].changed).toBe(false);
    expect(closed[0].cierre).toMatchObject({ numero: 2, efectivoRetirado: 4000050, efectivoFinal: 529950 });
    expect(cajaClosedMessage(closed[0])).toBe('Caja cerrada: cierre nº 2.');
  });

  it('emits changed: true when an invoice is authorized between opening and confirming', async () => {
    await sketchCaja();
    const { dialog, closed } = await openDialog();
    await authorizedInvoice(mem.db, { total: 700_00, environment: 'demo', payment: 'efectivo' });
    confirm(dialog);
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    expect(closed[0].changed).toBe(true);
    expect(closed[0].cierre.totals).toMatchObject({ count: 4, total: 56500_00 });
    expect(cajaClosedMessage(closed[0])).toBe(
      'Caja cerrada: cierre nº 2. Los totales cambiaron mientras confirmabas: se guardó un total de $ 56.500,00 y ' +
        'quedaron $ 46.000,00 de efectivo.',
    );
  });

  it('a failing save shows the generic alert inside the dialog and logs only the fixed message', async () => {
    await sketchCaja();
    const failure = new Error('disk full');
    vi.spyOn(CajaRepo.prototype, 'close').mockRejectedValue(failure);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fixture, dialog, closed } = await openDialog();
    confirm(dialog);
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe('No se pudo cerrar la caja. Probá de nuevo.');
    });
    expect(dialog.textContent).not.toContain('disk full');
    expect(log).toHaveBeenCalledExactlyOnceWith('No se pudo cerrar la caja', failure);
    expect(dialog.open).toBe(true);
    expect(buttonIn(dialog, 'Cerrar caja')).toBeTruthy();
    expect(closed).toEqual([]);
  });

  it('a stale confirmation (the caja was closed since) says so, shows the caja open now, and a new confirmation closes it', async () => {
    await sketchCaja();
    const { fixture, dialog, closed } = await openDialog();
    // Another tab closes cierre nº 2, then an invoice is authorized in the caja that opens after it.
    await new CajaRepo(mem.db).close('demo', 0, 2);
    await authorizedInvoice(mem.db, { total: 700_00, environment: 'demo', payment: 'efectivo' });
    const close = vi.spyOn(CajaRepo.prototype, 'close');

    confirm(dialog);
    await vi.waitFor(async () => {
      await settle(fixture);
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Esta caja ya se cerró (cierre nº 2), quizás en otra pestaña. Revisá los totales y confirmá de nuevo.',
      );
    });
    expect(close).toHaveBeenCalledExactlyOnceWith('demo', 0, 2);
    const figures = dialog.querySelector('app-caja-figures')!;
    expect(figureIn(figures, 'Efectivo del cierre anterior')).toBe('$ 45.300,00');
    expect(figureIn(figures, 'Efectivo de esta caja')).toBe('$ 700,00');
    expect(figureIn(figures, 'Comprobantes')).toBe('1');
    expect(closed).toEqual([]);
    expect(await new CajaRepo(mem.db).cierres('demo')).toHaveLength(2);
    expect(dialog.open).toBe(true);

    confirm(dialog);
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    await settle(fixture);
    expect(close).toHaveBeenLastCalledWith('demo', 0, 3);
    expect(closed[0].changed).toBe(false);
    expect(closed[0].cierre).toMatchObject({ numero: 3, efectivoInicial: 45300_00, efectivoCaja: 700_00 });
    expect(await new CajaRepo(mem.db).cierres('demo')).toHaveLength(3);
    expect(dialog.open).toBe(false);
  });

  it('a failing read shows the generic alert and logs "No se pudo leer la caja"', async () => {
    const failure = new Error('io');
    vi.spyOn(CajaRepo.prototype, 'open').mockRejectedValue(failure);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = TestBed.createComponent(CloseCajaDialog);
    await fixture.whenStable();
    await fixture.componentInstance.open(opener);
    await fixture.whenStable();
    const dialog = (fixture.nativeElement as HTMLElement).querySelector('dialog')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe('No se pudo cerrar la caja. Probá de nuevo.');
    expect(log).toHaveBeenCalledExactlyOnceWith('No se pudo leer la caja', failure);
    expect(buttonIn(dialog, 'Cerrar caja')).toBeNull();
  });

  it('is axe clean with the dialog open, also while it shows an error', async () => {
    await sketchCaja();
    const { fixture, host, dialog, input } = await openDialog();
    expect(await axeViolations(host)).toEqual([]);
    typeInto(input, 'abc');
    confirm(dialog);
    await settle(fixture);
    expect(await axeViolations(host)).toEqual([]);
  });
});
