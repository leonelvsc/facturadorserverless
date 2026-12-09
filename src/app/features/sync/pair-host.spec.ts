import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { WorkspaceService } from '../../core/workspace';
import type { Workspace } from '../../data/models';
import type { HostPhase } from '../../sync/live/pairing';
import { PairingService } from '../../sync/live/pairing-service';
import { SyncService, SyncSetupError, type SyncStatus } from '../../sync/sync-service';
import { axeViolations, buttonIn, stubModalDialogs } from '../caja/caja.spec-util';
import { PairHost } from './pair-host';

const text = (n: Element | null | undefined) => n?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const CONSENT_BODY =
  'Si la permitís, le vas a pasar los datos de la empresa, el entorno de AFIP y lo que sincroniza el grupo: productos, clientes y comprobantes.';

describe('PairHost (Cajas: "Emparejar una caja nueva")', () => {
  const current = signal<Workspace | null>('real');
  let sync: { status: ReturnType<typeof signal<SyncStatus>>; paused: ReturnType<typeof signal<boolean>>; waiting: ReturnType<typeof signal<'certificate' | 'punto_venta' | null>> };
  let onPhase: (p: HostPhase) => void;
  let host: {
    start: ReturnType<typeof vi.fn>;
    allow: ReturnType<typeof vi.fn>;
    reject: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    expiresAt: number | null;
  };
  let pairing: { host: ReturnType<typeof vi.fn> };
  let undoDialogs: () => void;

  beforeAll(() => {
    undoDialogs = stubModalDialogs();
  });
  afterAll(() => undoDialogs());

  beforeEach(() => {
    vi.useFakeTimers();
    current.set('real');
    sync = { status: signal<SyncStatus>('idle'), paused: signal(false), waiting: signal<'certificate' | 'punto_venta' | null>(null) };
    host = {
      start: vi.fn(async () => onPhase('waiting')),
      allow: vi.fn(async () => onPhase('sending')),
      reject: vi.fn(async () => onPhase('rejected')),
      cancel: vi.fn(async () => onPhase('cancelled')),
      expiresAt: null,
    };
    pairing = {
      host: vi.fn(async (phase: (p: HostPhase) => void) => {
        onPhase = phase;
        return host;
      }),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: SyncService, useValue: sync },
        { provide: PairingService, useValue: pairing },
        { provide: WorkspaceService, useValue: { current } },
      ],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function render() {
    const fixture = TestBed.createComponent(PairHost);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const refresh = async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((r) => setTimeout(r, 0));
      fixture.detectChanges();
      await fixture.whenStable();
    };
    return { fixture, el, refresh };
  }

  async function open(el: HTMLElement, refresh: () => Promise<void>) {
    buttonIn(el, 'Emparejar una caja nueva')!.click();
    await refresh();
  }

  it('"Emparejar una caja nueva" opens pairing mode with a 10:00 countdown and "Cancelar"', async () => {
    const { el, refresh } = await render();
    expect(text(el.querySelector('h2'))).toBe('Emparejar una caja nueva');
    expect(buttonIn(el, 'Cancelar')).toBeNull();
    await open(el, refresh);
    expect(pairing.host).toHaveBeenCalledTimes(1);
    expect(host.start).toHaveBeenCalledTimes(1);
    const timer = () => text(el.querySelector('[role="timer"]'));
    const spoken = () => text(el.querySelector('[role="status"]'));
    expect(timer()).toBe('Esperando una caja nueva: quedan 10:00.');
    expect(spoken()).toBe('Esperando una caja nueva: quedan 10:00.');
    expect(buttonIn(el, 'Emparejar una caja nueva')).toBeNull();

    // The countdown moves every second on screen; screen readers hear it once a minute, politely.
    await vi.advanceTimersByTimeAsync(1_000);
    await refresh();
    expect(timer()).toBe('Esperando una caja nueva: quedan 9:59.');
    expect(spoken()).toBe('Esperando una caja nueva: quedan 10:00.');
    expect(el.querySelector('[role="timer"]')?.getAttribute('aria-live')).toBeNull();
    await vi.advanceTimersByTimeAsync(59_000);
    await refresh();
    expect(timer()).toBe('Esperando una caja nueva: quedan 9:00.');
    expect(spoken()).toBe('Esperando una caja nueva: quedan 9:00.');
    await vi.advanceTimersByTimeAsync(8 * 60_000 + 50_000);
    await refresh();
    expect(timer()).toBe('Esperando una caja nueva: quedan 0:10.');

    buttonIn(el, 'Cancelar')!.click();
    await refresh();
    expect(host.cancel).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[role="timer"]')).toBeNull();
    expect(buttonIn(el, 'Emparejar una caja nueva')).not.toBeNull();
  });

  it('the countdown follows the room\'s expiry: a room kept from an earlier opening shows what is left of it', async () => {
    const { el, refresh } = await render();
    host.start.mockImplementation(async () => {
      host.expiresAt = Date.now() + 6 * 60_000;
      onPhase('waiting');
    });
    await open(el, refresh);
    expect(text(el.querySelector('[role="timer"]'))).toBe('Esperando una caja nueva: quedan 6:00.');
    expect(text(el.querySelector('[role="status"]'))).toBe('Esperando una caja nueva: quedan 6:00.');
    await vi.advanceTimersByTimeAsync(60_000);
    await refresh();
    expect(text(el.querySelector('[role="timer"]'))).toBe('Esperando una caja nueva: quedan 5:00.');
    expect(text(el.querySelector('[role="status"]'))).toBe('Esperando una caja nueva: quedan 5:00.');
  });

  it('focus goes to the card heading after starting, after Cancelar and when the pairing ends', async () => {
    const { el, refresh } = await render();
    const title = () => el.querySelector<HTMLElement>('#pair-title');
    const start = buttonIn(el, 'Emparejar una caja nueva')!;
    start.focus();
    await open(el, refresh);
    await refresh();
    expect(document.activeElement).toBe(title());

    const cancel = buttonIn(el, 'Cancelar')!;
    cancel.focus();
    cancel.click();
    await refresh();
    await refresh();
    expect(document.activeElement).toBe(title());

    for (const end of ['expired', 'failed', 'done', 'rejected'] as HostPhase[]) {
      buttonIn(el, 'Emparejar una caja nueva')!.focus();
      await open(el, refresh);
      buttonIn(el, 'Cancelar')!.focus();
      onPhase(end);
      await refresh();
      await refresh();
      expect(document.activeElement, end).toBe(title());
    }
  });

  it('a pairing that ends while focus is elsewhere on the page leaves it there', async () => {
    const outside = document.createElement('input');
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    const { el, refresh } = await render();
    await open(el, refresh);
    outside.focus();
    onPhase('expired');
    await refresh();
    await refresh();
    expect(document.activeElement).toBe(outside);
  });

  it('each phase shows its status, and a new pairing can start after the end', async () => {
    const { el, refresh } = await render();
    const spoken = () => text(el.querySelector('[role="status"]'));
    await open(el, refresh);
    const statuses: [HostPhase, string][] = [
      ['sending', 'Enviando los datos a la caja nueva…'],
      ['done', 'Listo: la caja nueva recibió los datos.'],
      ['rejected', 'Rechazaste la unión de la caja nueva.'],
      ['expired', 'El emparejamiento terminó sin que se uniera ninguna caja.'],
      ['failed', 'No se pudo emparejar. Probá de nuevo.'],
      ['no_direct', 'Este navegador no pudo preparar una conexión directa con la caja nueva. Probá emparejar desde Chrome o Edge.'],
      ['unreachable', 'No se pudo conectar con la caja nueva. Probá con las dos cajas en la misma red.'],
    ];
    for (const [phase, message] of statuses) {
      onPhase(phase);
      await refresh();
      expect(spoken()).toBe(message);
      expect(el.querySelector('[role="timer"]')).toBeNull();
    }
    expect(buttonIn(el, 'Emparejar una caja nueva')).not.toBeNull();
    await open(el, refresh);
    expect(pairing.host).toHaveBeenCalledTimes(2);
  });

  it('a refused start (this register needs a resync, say) shows the generic failure and logs the error by name only', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    pairing.host.mockRejectedValueOnce(new SyncSetupError('Para emparejar una caja nueva, esta caja tiene que estar sincronizando.'));
    const { el, refresh } = await render();
    await open(el, refresh);
    expect(text(el.querySelector('[role="status"]'))).toBe('No se pudo emparejar. Probá de nuevo.');
    expect(el.querySelector('[role="timer"]')).toBeNull();
    expect(buttonIn(el, 'Emparejar una caja nueva')).not.toBeNull();
    expect(JSON.stringify(errors.mock.calls)).not.toContain('sincronizando');
  });

  it('the consent dialog has the exact title, "Rechazar" autofocused and "Permitir"', async () => {
    const { el, refresh } = await render();
    await open(el, refresh);
    const dialog = el.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(false);
    onPhase('asking');
    await refresh();
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(text(dialog.querySelector('h2'))).toBe('Una caja nueva quiere unirse al grupo');
    expect(text(dialog.querySelector('p'))).toBe(CONSENT_BODY);
    expect(dialog.getAttribute('aria-labelledby')).toBe(dialog.querySelector('h2')!.id);
    expect(dialog.getAttribute('aria-describedby')).toBe(dialog.querySelector('p')!.id);
    const reject = buttonIn(dialog, 'Rechazar')!;
    expect(reject.hasAttribute('autofocus')).toBe(true);
    expect(document.activeElement).toBe(reject);
    expect(buttonIn(dialog, 'Permitir')).not.toBeNull();
    // The countdown is not shown under the question.
    expect(el.querySelector('[role="timer"]')).toBeNull();

    reject.click();
    await refresh();
    expect(host.reject).toHaveBeenCalledTimes(1);
    expect(host.allow).not.toHaveBeenCalled();
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(text(el.querySelector('[role="status"]'))).toBe('Rechazaste la unión de la caja nueva.');
  });

  it('Esc on the consent dialog rejects: nothing is sent without "Permitir"', async () => {
    const { el, refresh } = await render();
    await open(el, refresh);
    onPhase('asking');
    await refresh();
    const dialog = el.querySelector('dialog')!;
    const cancel = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancel);
    await refresh();
    expect(cancel.defaultPrevented).toBe(true);
    expect(host.reject).toHaveBeenCalledTimes(1);
    expect(host.allow).not.toHaveBeenCalled();
  });

  it('a double click on "Permitir" calls allow once', async () => {
    host.allow.mockImplementation(() => new Promise(() => undefined));
    const { el, refresh } = await render();
    await open(el, refresh);
    onPhase('asking');
    await refresh();
    const allow = buttonIn(el.querySelector('dialog')!, 'Permitir')!;
    allow.click();
    allow.click();
    await refresh();
    expect(host.allow).toHaveBeenCalledTimes(1);
    expect(el.querySelector('dialog')!.hasAttribute('open')).toBe(false);
  });

  it('hidden in the demo, while paused and while waiting', async () => {
    const { fixture, el } = await render();
    const shown = () => {
      fixture.detectChanges();
      return el.querySelector('h2') !== null;
    };
    expect(shown()).toBe(true);
    current.set('demo');
    expect(shown()).toBe(false);
    current.set('real');
    sync.paused.set(true);
    expect(shown()).toBe(false);
    sync.paused.set(false);
    sync.waiting.set('certificate');
    expect(shown()).toBe(false);
    sync.waiting.set('punto_venta');
    expect(shown()).toBe(false);
    sync.waiting.set(null);
    sync.status.set('off');
    expect(shown()).toBe(false);
    sync.status.set('error');
    expect(shown()).toBe(true);
  });

  it('leaving the page while pairing cancels it (the room closes)', async () => {
    const { fixture, el, refresh } = await render();
    await open(el, refresh);
    fixture.destroy();
    expect(host.cancel).toHaveBeenCalledTimes(1);
  });

  it('axe clean with the dialog open', async () => {
    vi.useRealTimers();
    const { el, refresh } = await render();
    expect(await axeViolations(el)).toEqual([]);
    buttonIn(el, 'Emparejar una caja nueva')!.click();
    await refresh();
    expect(await axeViolations(el)).toEqual([]);
    onPhase('asking');
    await refresh();
    expect(el.querySelector('dialog')!.hasAttribute('open')).toBe(true);
    expect(await axeViolations(el)).toEqual([]);
  });
});
