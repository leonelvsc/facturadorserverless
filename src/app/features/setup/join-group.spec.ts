import { Component, type Type, input, model, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { RouterLink, provideRouter } from '@angular/router';
import { WorkspaceService } from '../../core/workspace';
import type { Company, Workspace } from '../../data/models';
import { type JoinPhase, PairingError } from '../../sync/live/pairing';
import { type JoinSummary, PairingService } from '../../sync/live/pairing-service';
import { PairingCodeError } from '../../sync/sync-crypto';
import { SyncService } from '../../sync/sync-service';
import { axeViolations, buttonIn, typeInto } from '../caja/caja.spec-util';
import { JoinGroup, joinedText } from './join-group';
import { SetupPage } from './setup-page';

const CODE = '000G4-0R40M-30E20-9185G-R38E1-W8124-GK2GA-HC5RR-34D1P-70X3R-FP638';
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
const text = (n: Element | null | undefined) => n?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

// The other sections of /configuracion, reduced to their selectors and bindings: this spec is about the join card.
@Component({ selector: 'app-company-form', template: '' })
class CompanyFormStub {}
@Component({ selector: 'app-environment-picker', template: '' })
class EnvironmentPickerStub {}
@Component({ selector: 'app-certificate-wizard', template: '<ng-content />' })
class CertificateWizardStub {
  readonly report = model<unknown>(null);
  readonly blocked = input(false);
  readonly activated = output<void>();
  reload(): Promise<void> {
    return Promise.resolve();
  }
}
@Component({ selector: 'app-point-of-sale-picker', template: '' })
class PointOfSalePickerStub {
  readonly report = model<unknown>(null);
}
@Component({ selector: 'app-backup-panel', template: '' })
class BackupPanelStub {
  readonly restored = output<void>();
}
@Component({ selector: 'app-storage-panel', template: '' })
class StoragePanelStub {}
@Component({ selector: 'app-demo-reset', template: '' })
class DemoResetStub {
  readonly resetDone = output<void>();
}

describe('JoinGroup ("Unirse a un grupo de cajas")', () => {
  const current = signal<Workspace | null>('real');
  const company = signal<Company | null>(null);
  let join: ReturnType<typeof vi.fn<(code: string, name: string | null, onPhase: (p: JoinPhase) => void) => Promise<JoinSummary>>>;
  let onPhase: (p: JoinPhase) => void;
  let settle: { resolve: (s: JoinSummary) => void; reject: (e: unknown) => void };
  let sync: { refresh: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    current.set('real');
    company.set(null);
    join = vi.fn(
      (_code: string, _name: string | null, phase: (p: JoinPhase) => void) =>
        new Promise<JoinSummary>((resolve, reject) => {
          onPhase = phase;
          settle = { resolve, reject };
        }),
    );
    sync = { refresh: vi.fn(async () => undefined) };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: WorkspaceService, useValue: { current, company } },
        { provide: PairingService, useValue: { join, abortJoin: vi.fn() } },
        { provide: SyncService, useValue: sync },
      ],
    });
    TestBed.overrideComponent(SetupPage, {
      set: {
        imports: [
          JoinGroup,
          CompanyFormStub,
          EnvironmentPickerStub,
          CertificateWizardStub,
          PointOfSalePickerStub,
          BackupPanelStub,
          StoragePanelStub,
          DemoResetStub,
          RouterLink,
        ],
      },
    });
  });
  afterEach(() => vi.restoreAllMocks());

  async function render<T>(type: Type<T>) {
    const fixture = TestBed.createComponent(type);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const refresh = async () => {
      await new Promise((r) => setTimeout(r, 0));
      fixture.detectChanges();
      await fixture.whenStable();
    };
    return { fixture, el, refresh };
  }

  const labelled = (el: HTMLElement, name: string) => {
    const label = [...el.querySelectorAll('label')].find((l) => text(l) === name);
    return label ? el.querySelector<HTMLInputElement>(`#${label.htmlFor}`) : null;
  };
  const codeInput = (el: HTMLElement) => labelled(el, 'Código de vinculación');
  const nameInput = (el: HTMLElement) => labelled(el, 'Nombre de esta caja');

  async function submit(el: HTMLElement, refresh: () => Promise<void>) {
    typeInto(codeInput(el)!, CODE);
    typeInto(nameInput(el)!, 'Caja 2');
    await refresh();
    buttonIn(el, 'Unirse')!.click();
    await refresh();
  }

  it('shown on /configuracion only in the real workspace without a company', async () => {
    const { fixture, el } = await render(SetupPage);
    const cards = () => [...el.querySelectorAll('section.card > h2')].map(text);
    expect(cards()[0]).toBe('Unirse a un grupo de cajas');
    expect(cards()[1]).toBe('Empresa');
    const card = el.querySelector('section.card')!;
    expect(text(card.querySelector('.lead'))).toBe(
      '¿Ya usás Facturador en otra caja de este negocio? Unite a su grupo y se copian la empresa, los productos, los clientes y los comprobantes.',
    );
    const input = codeInput(el)!;
    expect(input).not.toBeNull();
    const hint = el.querySelector(`#${input.getAttribute('aria-describedby')!.split(' ')[0]}`);
    expect(text(hint)).toBe('Está en la otra caja, en Cajas, con «Mostrar código». En esa caja tocá también «Emparejar una caja nueva».');
    expect(buttonIn(el, 'Unirse')).not.toBeNull();
    // The certificate heading can take focus (the join's success moves it there).
    expect(el.querySelector('#certificado-title')?.getAttribute('tabindex')).toBe('-1');

    company.set(COMPANY);
    fixture.detectChanges();
    expect(cards()).not.toContain('Unirse a un grupo de cajas');
    company.set(null);
    current.set('demo');
    fixture.detectChanges();
    expect(cards()).not.toContain('Unirse a un grupo de cajas');
    current.set('real');
    fixture.detectChanges();
    expect(cards()[0]).toBe('Unirse a un grupo de cajas');
  });

  it('each phase shows its status', async () => {
    const { el, refresh } = await render(JoinGroup);
    const status = () => text(el.querySelector('[role="status"]'));
    expect(status()).toBe('');
    await submit(el, refresh);
    expect(join).toHaveBeenCalledWith(CODE, 'Caja 2', expect.any(Function));
    expect(buttonIn(el, 'Unirse')!.disabled).toBe(true);
    const phases: [JoinPhase, string][] = [
      ['connecting', 'Conectando con la otra caja…'],
      ['waiting_consent', 'Esperando que la otra caja permita la unión…'],
      ['receiving', 'Copiando los datos…'],
    ];
    for (const [phase, message] of phases) {
      onPhase(phase);
      await refresh();
      expect(status()).toBe(message);
    }
  });

  it('"Nombre de esta caja" starts empty; the name typed there is the one the join gets, trimmed', async () => {
    const { el, refresh } = await render(JoinGroup);
    const name = nameInput(el)!;
    expect(name).not.toBeNull();
    expect(name.value).toBe('');
    expect(name.getAttribute('autocomplete')).toBe('off');
    const hint = el.querySelector(`#${name.getAttribute('aria-describedby')!.split(' ')[0]}`);
    expect(text(hint)).toBe('Así la ven las otras cajas. Por ejemplo: Caja mostrador.');
    expect(await axeViolations(el)).toEqual([]);

    typeInto(codeInput(el)!, CODE);
    typeInto(name, '  Caja depósito ');
    await refresh();
    buttonIn(el, 'Unirse')!.click();
    await refresh();
    expect(join).toHaveBeenLastCalledWith(CODE, 'Caja depósito', expect.any(Function));
  });

  it('an empty name, one of only spaces, or one longer than 40 characters, is refused like on Cajas before anything starts', async () => {
    const { el, refresh } = await render(JoinGroup);
    typeInto(codeInput(el)!, CODE);
    for (const [value, message] of [
      ['', 'Ingresá el nombre de esta caja.'],
      ['   ', 'Ingresá el nombre de esta caja.'],
      ['x'.repeat(41), 'Usá hasta 40 caracteres.'],
    ]) {
      typeInto(nameInput(el)!, value);
      await refresh();
      buttonIn(el, 'Unirse')!.click();
      await refresh();
      expect(join).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(nameInput(el));
      expect(nameInput(el)!.getAttribute('aria-invalid')).toBe('true');
      const error = el.querySelector(`#${nameInput(el)!.getAttribute('aria-describedby')!.split(' ')[1]}`);
      expect(text(error)).toBe(message);
      expect(await axeViolations(el)).toEqual([]);
    }
  });

  it('an empty code is refused before anything starts', async () => {
    const { el, refresh } = await render(JoinGroup);
    buttonIn(el, 'Unirse')!.click();
    await refresh();
    expect(join).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(codeInput(el));
    expect(codeInput(el)!.getAttribute('aria-invalid')).toBe('true');
  });

  it('success shows the Listo text with singular and plural counts and focuses the certificate heading', async () => {
    expect(joinedText({ products: 12, clients: 3, invoices: 40, fromName: 'Caja 1' })).toBe(
      'Listo: se copiaron la empresa, 12 productos, 3 clientes y 40 comprobantes de Caja 1. Ahora generá el certificado de esta caja.',
    );
    expect(joinedText({ products: 1, clients: 1, invoices: 1, fromName: 'Caja mostrador' })).toBe(
      'Listo: se copiaron la empresa, 1 producto, 1 cliente y 1 comprobante de Caja mostrador. Ahora generá el certificado de esta caja.',
    );
    expect(joinedText({ products: 0, clients: 0, invoices: 0, fromName: 'Caja 1' })).toBe(
      'Listo: se copiaron la empresa, 0 productos, 0 clientes y 0 comprobantes de Caja 1. Ahora generá el certificado de esta caja.',
    );

    const { el, refresh } = await render(SetupPage);
    await submit(el, refresh);
    onPhase('receiving');
    await refresh();
    // The join saved the company: the workspace has one now.
    company.set(COMPANY);
    settle.resolve({ products: 2, clients: 1, invoices: 1, fromName: 'Caja 1' });
    await refresh();
    await refresh();
    const status = [...el.querySelectorAll('[role="status"]')].map(text).filter(Boolean);
    expect(status).toEqual(['Listo: se copiaron la empresa, 2 productos, 1 cliente y 1 comprobante de Caja 1. Ahora generá el certificado de esta caja.']);
    expect(document.activeElement?.id).toBe('certificado-title');
    // The form is done: no field, no button.
    expect(codeInput(el)).toBeNull();
    expect(buttonIn(el, 'Unirse')).toBeNull();
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('each PairingError code and a bad code show their exact message', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cases: [unknown, string][] = [
      [new PairingCodeError('El código de vinculación tiene un error de tipeo (no coincide la verificación). Revisalo y probá de nuevo.'), 'El código de vinculación tiene un error de tipeo (no coincide la verificación). Revisalo y probá de nuevo.'],
      [
        new PairingError('connect_timeout'),
        'No se pudo conectar con la otra caja. Probá con las dos en la misma red, o configurá esta caja a mano. Revisá también que la fecha y la hora de esta caja sean correctas.',
      ],
      [new PairingError('no_room'), 'No hay ninguna caja esperando con ese código. En la otra caja, abrí Cajas, tocá «Emparejar una caja nueva» y probá de nuevo.'],
      [new PairingError('rejected'), 'La otra caja rechazó la unión.'],
      [new PairingError('cut'), 'Se cortó la conexión antes de terminar de copiar. No se guardó nada en esta caja: probá de nuevo.'],
      [new PairingError('busy'), 'La otra caja está ocupada con otro emparejamiento. Probá de nuevo en un minuto.'],
      [new PairingError('no_direct'), 'Este navegador no pudo preparar una conexión directa con la otra caja. Probá unirte desde Chrome o Edge.'],
      [new PairingError('host_left'), 'La otra caja cerró el emparejamiento antes de conectarse. Mirá qué dice en esa caja y probá de nuevo.'],
      [new Error('internal detail 20111111112'), 'No se pudo unir esta caja al grupo. Probá de nuevo.'],
    ];
    const { el, refresh } = await render(JoinGroup);
    for (const [error, message] of cases) {
      await submit(el, refresh);
      onPhase('connecting');
      settle.reject(error);
      await refresh();
      await refresh();
      expect(text(el.querySelector('[role="alert"]'))).toBe(message);
      expect(text(el.querySelector('[role="status"]'))).toBe('');
      // Back to the code, ready to try again.
      expect(document.activeElement).toBe(codeInput(el));
      expect(buttonIn(el, 'Unirse')!.disabled).toBe(false);
    }
    // Only the unexpected failure is logged, by name, never its message.
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('internal detail');
    expect(JSON.stringify(errors.mock.calls)).not.toContain(CODE);
  });

  it('a certificate the wizard activates updates the sync state at once (the waiting note goes)', async () => {
    company.set(COMPANY);
    const { fixture } = await render(SetupPage);
    expect(sync.refresh).not.toHaveBeenCalled();
    fixture.debugElement.query(By.directive(CertificateWizardStub)).componentInstance.activated.emit();
    expect(sync.refresh).toHaveBeenCalledTimes(1);
  });

  it('axe clean', async () => {
    const { el, refresh } = await render(SetupPage);
    expect(await axeViolations(el)).toEqual([]);
    await submit(el, refresh);
    onPhase('waiting_consent');
    await refresh();
    expect(await axeViolations(el)).toEqual([]);
    settle.reject(new PairingError('rejected'));
    await refresh();
    await refresh();
    expect(await axeViolations(el)).toEqual([]);
  });
});
