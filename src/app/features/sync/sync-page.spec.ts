import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import axe from 'axe-core';
import { WorkspaceService } from '../../core/workspace';
import type { Company, Workspace } from '../../data/models';
import type { SyncRegister } from '../../data/repos/sync-repo';
import { CLOCK_OFF, LiveService } from '../../sync/live/live-service';
import { PairingService } from '../../sync/live/pairing-service';
import { PairingCodeError } from '../../sync/sync-crypto';
import { MissingGroupKeyError, SyncService, type SyncStatus } from '../../sync/sync-service';
import { HISTORY_EXPIRED } from '../../sync/transport-error';
import type { SyncConflict } from '../../sync/sync-types';
import { ivaLabel } from '../products/iva-options';
import { SyncPage, conflictText } from './sync-page';

const CODE = '000G4-0R40M-30E20-9185G-R38E1-W8124-GK2GA-HC5RR-34D1P-70X3R-FP638';
const FINGERPRINT = '4F2A-91C3';

const register = (p: Partial<SyncRegister>): SyncRegister => ({
  registerId: crypto.randomUUID(),
  name: 'Caja',
  puntoVenta: 3,
  updatedAt: '2026-12-06T12:00:00.000Z',
  lastSeenAt: null,
  self: false,
  ...p,
});

function stubSync() {
  const s = {
    status: signal<SyncStatus>('off'),
    lastSyncAt: signal<string | null>(null),
    pending: signal(0),
    lastError: signal<string | null>(null),
    conflicts: signal<SyncConflict[]>([]),
    registers: signal<SyncRegister[]>([]),
    undecryptable: signal(0),
    unsigned: signal(0),
    historyExpired: signal(false),
    waiting: signal<'certificate' | 'punto_venta' | null>(null),
    paused: signal(false),
    leader: signal(true),
    refresh: vi.fn(async () => undefined),
    syncNow: vi.fn(async () => undefined),
    pairingCode: vi.fn(async () => CODE),
    fingerprint: vi.fn(async () => FINGERPRINT),
    turnOn: vi.fn(async (name: string) => {
      s.status.set('idle');
      s.registers.set([register({ name, self: true })]);
    }),
    turnOff: vi.fn(async () => {
      s.status.set('off');
      s.registers.set([]);
      s.pending.set(0);
    }),
  };
  return s;
}

// jsdom has no modal dialogs: just enough of one for the confirmation.
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
const stubbedDialog = !('showModal' in HTMLDialogElement.prototype);

describe('SyncPage (Cajas)', () => {
  let sync: ReturnType<typeof stubSync>;
  let clockOff: ReturnType<typeof signal<boolean>>;
  const current = signal<Workspace | null>('real');

  beforeAll(() => {
    if (stubbedDialog) {
      dialogProto['showModal'] = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
      };
      dialogProto['close'] = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
      };
    }
  });
  afterAll(() => {
    if (stubbedDialog) {
      delete dialogProto['showModal'];
      delete dialogProto['close'];
    }
  });

  beforeEach(() => {
    sync = stubSync();
    clockOff = signal(false);
    current.set('real');
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: SyncService, useValue: sync },
        { provide: LiveService, useValue: { clockOff: clockOff.asReadonly() } },
        { provide: PairingService, useValue: { host: vi.fn() } },
        { provide: WorkspaceService, useValue: { current, company: signal({ puntoVenta: 3, environment: 'homo' } as Company) } },
      ],
    });
  });

  async function render() {
    const fixture = TestBed.createComponent(SyncPage);
    fixture.detectChanges();
    await fixture.whenStable();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  const labelled = (el: HTMLElement, text: string): HTMLInputElement | null => {
    const label = [...el.querySelectorAll('label')].find((l) => l.textContent?.replace(/\s+/g, ' ').trim().startsWith(text));
    return label ? el.querySelector<HTMLInputElement>(`#${label.htmlFor}`) : null;
  };
  const button = (el: HTMLElement, text: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s+/g, ' ').trim() === text) ?? null;
  const type = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  };

  /** jsdom has no layout or canvas, so color contrast is left to the browser audit (npm run audit:axe, light and dark). */
  async function expectAxeClean(el: HTMLElement) {
    const result = await axe.run(el, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  }

  it('turn-on form: a labelled name field and a create / join choice; join asks for the pairing code', async () => {
    const { fixture, el } = await render();
    expect(el.querySelector('h1')?.textContent?.trim()).toBe('Cajas');
    const name = labelled(el, 'Nombre de esta caja');
    expect(name).not.toBeNull();
    const create = labelled(el, 'Crear un grupo nuevo')!;
    const join = labelled(el, 'Unirse a un grupo')!;
    expect([create.type, join.type]).toEqual(['radio', 'radio']);
    // Nothing is preselected: joining by mistake with "create" would leave two groups.
    expect([create.checked, join.checked]).toEqual([false, false]);
    expect(el.querySelector('fieldset legend')?.textContent?.trim()).toBeTruthy();
    expect(labelled(el, 'Código de vinculación')).toBeNull();

    // An empty name is refused before anything is turned on.
    button(el, 'Activar sincronización')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(sync.turnOn).not.toHaveBeenCalled();
    expect(el.querySelector('#sync-name-error')?.textContent).toMatch(/nombre/);

    join.click();
    fixture.detectChanges();
    const code = labelled(el, 'Código de vinculación')!;
    expect(code).not.toBeNull();
    type(name!, 'Caja depósito');
    type(code, CODE);
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await vi.waitFor(() => expect(sync.turnOn).toHaveBeenCalledWith('Caja depósito', CODE));
    await expectAxeClean(el);
  });

  it('asks to choose between creating a group and joining one before turning anything on', async () => {
    const { fixture, el } = await render();
    type(labelled(el, 'Nombre de esta caja')!, 'Caja 1');
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(sync.turnOn).not.toHaveBeenCalled();
    expect(el.querySelector('#sync-mode-error')?.textContent).toMatch(/^Elegí/);
    const create = labelled(el, 'Crear un grupo nuevo')!;
    expect(document.activeElement).toBe(create);
    expect(create.getAttribute('aria-describedby')).toContain('sync-mode-error');
    await expectAxeClean(el);

    create.click();
    fixture.detectChanges();
    expect(el.querySelector('#sync-mode-error')?.textContent).toBe('');
    button(el, 'Activar sincronización')!.click();
    await vi.waitFor(() => expect(sync.turnOn).toHaveBeenCalledWith('Caja 1', undefined));
  });

  it('refuses a name longer than 40 characters before turning anything on', async () => {
    const { fixture, el } = await render();
    type(labelled(el, 'Nombre de esta caja')!, 'x'.repeat(41));
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(sync.turnOn).not.toHaveBeenCalled();
    expect(el.querySelector('#sync-name-error')?.textContent).toContain('40 caracteres');
  });

  it('refuses a name of only spaces before turning anything on', async () => {
    const { fixture, el } = await render();
    type(labelled(el, 'Nombre de esta caja')!, '   ');
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(sync.turnOn).not.toHaveBeenCalled();
    expect(el.querySelector('#sync-name-error')?.textContent?.trim()).toBe('Ingresá el nombre de esta caja.');
  });

  it('creating a group calls turnOn without a code and shows the state', async () => {
    const { fixture, el } = await render();
    type(labelled(el, 'Nombre de esta caja')!, 'Caja mostrador');
    labelled(el, 'Crear un grupo nuevo')!.click();
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await vi.waitFor(() => expect(sync.turnOn).toHaveBeenCalledWith('Caja mostrador', undefined));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('Caja mostrador');
  });

  it('a refused pairing code is shown next to the form and focus goes back to the code', async () => {
    sync.turnOn.mockRejectedValueOnce(new PairingCodeError('El código de vinculación no es válido.'));
    const { fixture, el } = await render();
    type(labelled(el, 'Nombre de esta caja')!, 'Caja 2');
    labelled(el, 'Unirse a un grupo')!.click();
    fixture.detectChanges();
    type(labelled(el, 'Código de vinculación')!, 'XXXXX');
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('El código de vinculación no es válido.');
    });
    expect(document.activeElement?.id).toBe('sync-code');
  });

  it('an unexpected failure shows a generic Spanish message, never the raw error', async () => {
    sync.turnOn.mockRejectedValueOnce(new Error('relation "sync_state" does not exist'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fixture, el } = await render();
    type(labelled(el, 'Nombre de esta caja')!, 'Caja 1');
    labelled(el, 'Crear un grupo nuevo')!.click();
    fixture.detectChanges();
    button(el, 'Activar sincronización')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('No se pudo activar la sincronización.');
    });
    expect(el.textContent).not.toContain('sync_state');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('sync_state');
    errors.mockRestore();
  });

  describe('with sync on', () => {
    beforeEach(() => {
      sync.status.set('idle');
      sync.lastSyncAt.set('2026-12-06T12:00:00.000Z');
      sync.pending.set(2);
    });

    it('shows the state and "Sincronizar ahora" runs a cycle', async () => {
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { el } = await render();
      expect(el.textContent).toContain('Cambios sin enviar');
      expect(el.querySelector('dl')?.textContent).toContain('2');
      button(el, 'Sincronizar ahora')!.click();
      expect(sync.syncNow).toHaveBeenCalled();
    });

    it('shows "Huella del grupo" with SyncService.fingerprint() and links to /cajas/en-vivo', async () => {
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      const state = el.querySelector('section[aria-labelledby="state-title"]')!;
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(state.querySelector('dl')?.textContent).toContain(FINGERPRINT);
      });
      expect(sync.fingerprint).toHaveBeenCalledTimes(1);
      const facts = [...state.querySelectorAll('dt')].map((dt) => [dt.textContent?.trim(), dt.nextElementSibling?.textContent?.trim()]);
      expect(facts).toContainEqual(['Huella del grupo', FINGERPRINT]);
      const live = [...el.querySelectorAll('a')].filter((a) => a.textContent?.trim() === 'Ver cajas en vivo');
      expect(live.map((a) => a.getAttribute('href'))).toEqual(['/cajas/en-vivo']);
      expect(state.contains(live[0])).toBe(true);
      await expectAxeClean(el);

      // Sync off: neither the fingerprint nor the link; on again (a new group key), the fingerprint is read again.
      sync.status.set('off');
      fixture.detectChanges();
      expect(el.textContent).not.toContain('Huella del grupo');
      expect(el.textContent).not.toContain('Ver cajas en vivo');
      sync.fingerprint.mockResolvedValue('0B1C-2D3E');
      sync.status.set('idle');
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(el.querySelector('section[aria-labelledby="state-title"] dl')?.textContent).toContain('0B1C-2D3E');
      });
    });

    it('without a group key there is no fingerprint line, and nothing else breaks', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      sync.fingerprint.mockRejectedValue(new MissingGroupKeyError());
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      await vi.waitFor(() => expect(sync.fingerprint).toHaveBeenCalled());
      await fixture.whenStable();
      fixture.detectChanges();
      expect(el.textContent).not.toContain('Huella del grupo');
      expect(el.textContent).toContain('Cambios sin enviar');
      // A missing key is a state Cajas already explains elsewhere, not a failure.
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    });

    it('a fingerprint that cannot be read for another reason is logged by name only, and the line stays out', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      sync.fingerprint.mockRejectedValue(Object.assign(new TypeError('clave 0x01 0x02'), { code: 7 }));
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      await vi.waitFor(() => expect(error).toHaveBeenCalled());
      await fixture.whenStable();
      fixture.detectChanges();
      expect(el.textContent).not.toContain('Huella del grupo');
      expect(error.mock.calls).toEqual([['No se pudo leer la huella del grupo', { name: 'TypeError', code: 7 }]]);
      expect(JSON.stringify(error.mock.calls)).not.toContain('0x01');
      error.mockRestore();
    });

    it('the pairing code stays hidden until "Mostrar código", then can be copied', async () => {
      const writeText = vi.fn(async (_text: string) => undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      onTestFinished(() => {
        delete (navigator as { clipboard?: unknown }).clipboard;
      });
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      expect(el.textContent).not.toContain(CODE);
      expect(sync.pairingCode).not.toHaveBeenCalled();
      expect(button(el, 'Copiar código')).toBeNull();

      const show = button(el, 'Mostrar código')!;
      expect(show.getAttribute('aria-expanded')).toBe('false');
      show.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(el.textContent).toContain(CODE);
      });
      expect(show.getAttribute('aria-expanded')).toBe('true');
      expect(show.textContent?.trim()).toBe('Ocultar código');

      button(el, 'Copiar código')!.click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(CODE));
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(el.textContent).toContain('Código copiado');
      });
      await expectAxeClean(el);

      show.click();
      fixture.detectChanges();
      expect(el.textContent).not.toContain(CODE);
    });

    it("lists the group's registers and warns when two share a punto de venta", async () => {
      sync.registers.set([
        register({ name: 'Caja 1', puntoVenta: 3, self: true }),
        register({ name: 'Caja 2', puntoVenta: 3 }),
        register({ name: 'Caja 3', puntoVenta: 5 }),
      ]);
      const { el } = await render();
      const rows = [...el.querySelectorAll('tbody tr')].map((tr) => tr.textContent?.replace(/\s+/g, ' ').trim());
      expect(rows.length).toBe(3);
      expect(rows[0]).toContain('Caja 1');
      expect(rows[0]).toContain('Esta caja');
      expect(rows[0]).toContain('0003');
      expect(rows[2]).toContain('0005');
      const warning = el.querySelector('.note.warning')?.textContent?.replace(/\s+/g, ' ') ?? '';
      expect(warning).toContain('Caja 1 y Caja 2 usan el punto de venta 0003');
      // One landmark for the registers: the scrollable table region, not the section around it too.
      expect(el.querySelectorAll('[aria-labelledby="regs-title"]').length).toBe(1);
      await expectAxeClean(el);
    });

    it('shows the last error, conflicts in Spanish and the bundles that did not decrypt', async () => {
      const other = register({ name: 'Caja 2', puntoVenta: 4 });
      sync.registers.set([register({ name: 'Caja 1', self: true }), other]);
      sync.status.set('error');
      sync.lastError.set('No se pudo conectar con el servidor de sincronización.');
      sync.conflicts.set([{ registerId: other.registerId, seq: 7, kind: 'invoice', entityId: crypto.randomUUID(), reason: 'same_punto_venta' }]);
      sync.undecryptable.set(1);
      const { el } = await render();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('No se pudo conectar con el servidor de sincronización.');
      const conflicts = el.querySelector('#sync-conflicts')?.closest('section')?.textContent?.replace(/\s+/g, ' ') ?? '';
      expect(conflicts).toContain('Caja 2');
      expect(conflicts).toContain(conflictText('same_punto_venta'));
      expect(el.textContent).toMatch(/1 paquete .*no se pudo descifrar/);
      await expectAxeClean(el);
    });

    it("a change another device sent in a register's name is listed as such, never as that register's", async () => {
      const other = register({ name: 'Caja 2', puntoVenta: 4 });
      sync.registers.set([register({ name: 'Caja 1', self: true }), other]);
      sync.conflicts.set([{ registerId: other.registerId, seq: 7, kind: null, entityId: null, reason: 'bad_signature' }]);
      const { el } = await render();
      const items = [...el.querySelectorAll('.conflicts li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim());
      expect(items).toEqual([`Cambio a nombre de Caja 2: ${conflictText('bad_signature')}`]);
      await expectAxeClean(el);
    });

    it('says when a register still uses the version before signatures, and stops once none does', async () => {
      sync.unsigned.set(2);
      const { fixture, el } = await render();
      expect(el.textContent?.replace(/\s+/g, ' ')).toContain('Una caja de este grupo todavía usa la versión anterior de Facturador');
      await expectAxeClean(el);
      sync.unsigned.set(0);
      await fixture.whenStable();
      expect(el.textContent).not.toContain('versión anterior');
    });

    it('with history expired, Cajas shows "Faltan cambios de más de 180 días: abrí otra caja del grupo para completar la sincronización."', async () => {
      const text = 'Faltan cambios de más de 180 días: abrí otra caja del grupo para completar la sincronización.';
      expect(HISTORY_EXPIRED).toBe(text);
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      expect(el.textContent).not.toContain('180 días');

      sync.historyExpired.set(true);
      fixture.detectChanges();
      const notes = [...el.querySelectorAll('.note.warning')].filter((n) => n.textContent?.includes('180 días'));
      expect(notes.length).toBe(1);
      expect(notes[0].textContent?.replace(/\s+/g, ' ').trim()).toBe(text);
      // Announced when it appears (WCAG 4.1.3), without moving focus.
      expect(notes[0].getAttribute('role')).toBe('status');
      await expectAxeClean(el);

      sync.historyExpired.set(false);
      fixture.detectChanges();
      expect(el.textContent).not.toContain('180 días');
    });

    it('a clock surely more than 30 s off the server\'s: Cajas says "El reloj de esta caja parece desfasado: revisá la fecha y la hora." once', async () => {
      const text = 'El reloj de esta caja parece desfasado: revisá la fecha y la hora.';
      expect(CLOCK_OFF).toBe(text);
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      expect(el.textContent).not.toContain('reloj');

      clockOff.set(true);
      fixture.detectChanges();
      const notes = [...el.querySelectorAll('[role="status"]')].filter((n) => n.textContent?.includes(text));
      expect(notes.length).toBe(1);
      expect(notes[0].textContent?.replace(/\s+/g, ' ').trim()).toBe(text);
      await expectAxeClean(el);

      clockOff.set(false);
      fixture.detectChanges();
      expect(el.textContent).not.toContain('reloj');
    });

    it('the waiting messages; a register without punto de venta shows "Sin punto de venta"', async () => {
      const certificate = 'Esta caja espera su certificado para sincronizar.';
      const puntoVenta = 'Esta caja espera su punto de venta para sincronizar.';
      sync.registers.set([register({ name: 'Caja 3', puntoVenta: null, self: true }), register({ name: 'Caja 1', puntoVenta: 3 })]);
      const { fixture, el } = await render();
      const notes = () => [...el.querySelectorAll('.note')].map((n) => n.textContent?.replace(/\s+/g, ' ').trim());
      expect(notes()).not.toContain(certificate);
      const rows = [...el.querySelectorAll('tbody tr')].map((tr) => tr.textContent?.replace(/\s+/g, ' ').trim());
      expect(rows[0]).toBe('Caja 3 Esta caja Sin punto de venta');

      sync.waiting.set('certificate');
      fixture.detectChanges();
      expect(notes()).toContain(certificate);
      expect(notes()).not.toContain(puntoVenta);
      // Announced when it appears, without moving focus, and never as an error.
      const note = [...el.querySelectorAll('.note')].find((n) => n.textContent?.includes(certificate))!;
      expect(note.getAttribute('role')).toBe('status');
      expect(el.querySelector('[role="alert"]')).toBeNull();
      await expectAxeClean(el);

      sync.waiting.set('punto_venta');
      fixture.detectChanges();
      expect(notes()).toContain(puntoVenta);
      expect(notes()).not.toContain(certificate);

      sync.waiting.set(null);
      fixture.detectChanges();
      expect(notes()).not.toContain(puntoVenta);
    });

    it('lists every conflict, also several that say nothing of themselves (no seq, kind or entity)', async () => {
      const other = register({ name: 'Caja 2', puntoVenta: 4 });
      sync.registers.set([register({ name: 'Caja 1', self: true }), other]);
      const blank: SyncConflict = { registerId: other.registerId, seq: null, kind: null, entityId: null, reason: 'invalid_event' };
      const invoice = (): SyncConflict => ({
        registerId: other.registerId, seq: 7, kind: 'invoice', entityId: crypto.randomUUID(), reason: 'same_punto_venta',
      });
      const first = [blank, { ...blank }, invoice(), invoice()];
      sync.conflicts.set(first);
      const warnings = vi.spyOn(console, 'warn');
      const { fixture, el } = await render();
      // Angular checks the track keys when it updates a list it already shows: another cycle adds one.
      sync.conflicts.set([...first, invoice()]);
      fixture.detectChanges();
      const items = [...el.querySelectorAll('ul.conflicts li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim());
      expect(items).toHaveLength(5);
      expect(items[0]).toBe(`Cambio de Caja 2: ${conflictText('invalid_event')}`);
      expect(items[2]).toContain('Comprobante de Caja 2');
      expect(JSON.stringify(warnings.mock.calls)).not.toContain('NG0955');
      warnings.mockRestore();
    });

    it('lists replaced prices on their own, saying which price stayed and which was dropped, apart from what was not copied', async () => {
      const other = register({ name: 'Caja 2', puntoVenta: 4 });
      sync.registers.set([register({ name: 'Caja 1', self: true }), other]);
      const kept = { price: 189000, iva: { kind: 'gravado', ivaId: 4 } } as const;
      const lost = { price: 175000, iva: { kind: 'gravado', ivaId: 5 } } as const;
      const replaced: SyncConflict = {
        registerId: other.registerId, seq: 9, kind: 'product', entityId: crypto.randomUUID(), reason: 'price_overwritten',
        price: { code: 'TE-1', description: 'Té en saquitos', lost, kept },
      };
      const refused: SyncConflict = {
        registerId: other.registerId, seq: 7, kind: 'invoice', entityId: crypto.randomUUID(), reason: 'same_punto_venta',
      };
      sync.conflicts.set([replaced, refused]);
      const { fixture, el } = await render();
      const section = (id: string) => el.querySelector(`#${id}`)?.closest('section') ?? null;
      const items = (s: Element | null) => [...(s?.querySelectorAll('li') ?? [])].map((li) => li.textContent?.replace(/\s+/g, ' ').trim());

      const prices = section('sync-prices');
      expect(prices?.querySelector('h2')?.textContent?.trim()).toBe('Precios que se reemplazaron');
      expect(prices?.textContent?.replace(/\s+/g, ' ')).toContain(
        'Dos cajas cambiaron el mismo precio casi a la vez; quedó el cambio más reciente.',
      );
      expect(items(prices)).toEqual([
        `Producto de Caja 2: Se editó el precio en dos cajas a la vez: quedó $ 1.890,00 (${ivaLabel(kept.iva)}) y se descartó $ 1.750,00 (${ivaLabel(lost.iva)}) en «Té en saquitos».`,
      ]);
      expect(items(prices)[0]).toContain('(IVA 10,5 %)');
      expect(items(section('sync-conflicts'))).toEqual([`Comprobante de Caja 2: ${conflictText('same_punto_venta')}`]);
      await expectAxeClean(el);

      // Only replaced prices: nothing is listed as not copied.
      sync.conflicts.set([replaced]);
      fixture.detectChanges();
      expect(section('sync-conflicts')).toBeNull();
      expect(items(section('sync-prices'))).toHaveLength(1);
    });

    const norm = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();

    it('"Desactivar sincronización en esta caja" asks first, saying what happens; "Cancelar" changes nothing', async () => {
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      const dialog = el.querySelector<HTMLDialogElement>('dialog[aria-labelledby="off-dialog-title"]')!;
      expect(dialog.open).toBe(false);
      button(el, 'Desactivar sincronización en esta caja')!.click();
      fixture.detectChanges();
      expect(dialog.open).toBe(true);
      expect(dialog.getAttribute('aria-labelledby')).toBe('off-dialog-title');
      expect(norm(el.querySelector('#off-dialog-title')?.textContent)).toBe('¿Desactivar la sincronización en esta caja?');
      const text = norm(el.querySelector(`#${dialog.getAttribute('aria-describedby')}`)?.textContent);
      expect(text).toContain('deja de enviar y de recibir cambios');
      expect(text).toContain('se quedan en esta caja');
      expect(text).toContain('Hay 2 cambios de esta caja que todavía no se enviaron');
      expect(text).toContain('se borra de este dispositivo la clave del grupo');
      expect(text).toContain('código de vinculación');
      await expectAxeClean(el);

      button(el, 'Cancelar')!.click();
      fixture.detectChanges();
      expect(dialog.open).toBe(false);
      expect(sync.turnOff).not.toHaveBeenCalled();
    });

    it('confirming turns sync off, then offers turning it on again with focus on that form', async () => {
      sync.registers.set([register({ name: 'Caja 1', self: true })]);
      const { fixture, el } = await render();
      button(el, 'Desactivar sincronización en esta caja')!.click();
      fixture.detectChanges();
      button(el, 'Desactivar')!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(document.activeElement?.id).toBe('on-title');
      });
      expect(sync.turnOff).toHaveBeenCalledTimes(1);
      expect(el.querySelector<HTMLDialogElement>('dialog[aria-labelledby="off-dialog-title"]')!.open).toBe(false);
      expect(norm(el.querySelector('[role="status"]')?.textContent)).toBe('La sincronización quedó desactivada en esta caja.');
      expect(labelled(el, 'Crear un grupo nuevo')!.checked).toBe(false);
      expect(labelled(el, 'Unirse a un grupo')!.checked).toBe(false);
      await expectAxeClean(el);
    });

    it('a failure to turn off stays in the dialog, in Spanish, never the raw error', async () => {
      sync.turnOff.mockRejectedValueOnce(new Error('IndexedDB exploded'));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { fixture, el } = await render();
      button(el, 'Desactivar sincronización en esta caja')!.click();
      fixture.detectChanges();
      button(el, 'Desactivar')!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(el.querySelector('dialog [role="alert"]')?.textContent).toContain('No se pudo desactivar la sincronización.');
      });
      expect(el.querySelector<HTMLDialogElement>('dialog[aria-labelledby="off-dialog-title"]')!.open).toBe(true);
      expect(el.textContent).not.toContain('IndexedDB exploded');
      expect(JSON.stringify(errors.mock.calls)).not.toContain('IndexedDB exploded');
      errors.mockRestore();
    });

    it('while turning off, Esc does not close the dialog, and a failure is still shown in it', async () => {
      let fail!: (e: unknown) => void;
      sync.turnOff.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { fixture, el } = await render();
      button(el, 'Desactivar sincronización en esta caja')!.click();
      fixture.detectChanges();
      const dialog = el.querySelector<HTMLDialogElement>('dialog[aria-labelledby="off-dialog-title"]')!;
      expect(dialog.getAttribute('closedby')).toBe('closerequest');

      button(el, 'Desactivar')!.click();
      fixture.detectChanges();
      expect(norm(el.querySelector('dialog [role="status"]')?.textContent)).toBe('Desactivando la sincronización…');
      expect(dialog.getAttribute('closedby')).toBe('none');
      // Where closedby is not supported, Esc fires `cancel`: it is refused while the dialog is busy.
      const esc = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(true);

      // A browser may still close it (a repeated Esc it does not let the page refuse): the failure opens it again.
      dialog.close();
      fail(new Error('IndexedDB exploded'));
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(el.querySelector('dialog [role="alert"]')?.textContent).toContain('No se pudo desactivar la sincronización.');
      });
      expect(dialog.open).toBe(true);
      expect(dialog.getAttribute('closedby')).toBe('closerequest');
      const later = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(later);
      expect(later.defaultPrevented).toBe(false);
      await expectAxeClean(el);
      errors.mockRestore();
    });

    it('in another tab it says the leader tab syncs, and "Sincronizar ahora" still asks for a cycle', async () => {
      sync.leader.set(false);
      const { el } = await render();
      expect(el.textContent).toContain('Otra pestaña de Facturador');
      expect(el.textContent).toContain('le pide que sincronice');
      button(el, 'Sincronizar ahora')!.click();
      expect(sync.syncNow).toHaveBeenCalled();
    });
  });

  it('maps every conflict reason to Spanish, with a generic text for unknown ones', () => {
    const reasons = [
      'same_punto_venta', 'duplicate_key', 'missing_reference', 'invalid_row', 'invalid_event', 'apply_failed', 'price_overwritten',
      'not_owner', 'bad_signature',
    ];
    const texts = reasons.map(conflictText);
    expect(new Set(texts).size).toBe(reasons.length);
    for (const t of texts) {
      expect(t).toMatch(/^[A-ZÁÉÍÓÚÑ]/);
      expect(t).not.toMatch(/_/);
    }
    expect(conflictText('something_new')).toBe(conflictText('apply_failed'));
  });
});
