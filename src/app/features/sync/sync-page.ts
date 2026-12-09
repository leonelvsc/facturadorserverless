import { DatePipe } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, computed, inject, resource, signal, viewChild } from '@angular/core';
import { type FieldTree, FormField, form, required, submit, validate } from '@angular/forms/signals';
import { RouterLink } from '@angular/router';
import { type Source, tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import type { SyncRegister } from '../../data/repos/sync-repo';
import { formatArs } from '../../domain/money';
import { errorSummary } from '../../sync/error-summary';
import { CLOCK_OFF, LiveService } from '../../sync/live/live-service';
import { PairingCodeError } from '../../sync/sync-crypto';
import {
  MAX_REGISTER_NAME,
  MissingGroupKeyError,
  SyncPausedError,
  SyncService,
  SyncSetupError,
  type SyncStatus,
  TURN_OFF_LABEL,
} from '../../sync/sync-service';
import type { PriceLoss, SyncConflict, SyncKind } from '../../sync/sync-types';
import { HISTORY_EXPIRED } from '../../sync/transport-error';
import { ivaLabel } from '../products/iva-options';
import { PairHost } from './pair-host';
import { WAITING_TEXT } from './waiting-text';

/** 3 → "0003", as AFIP and the rest of the app write a punto de venta. */
const formatPv = (n: number): string => String(n).padStart(4, '0');

const STATUS_LABEL: Record<SyncStatus, Source> = {
  off: 'Apagada',
  idle: 'Activa',
  syncing: 'Sincronizando…',
  error: 'Con problemas',
};

const KIND_LABEL: Record<SyncKind, Source> = {
  product: 'Producto',
  client: 'Cliente',
  invoice: 'Comprobante',
  register: 'Datos de la caja',
};

const GENERIC_CONFLICT = 'No se pudo copiar en esta caja.';

/** Spanish text for SyncRepo.applyRemote's conflict reasons; an unknown code gets the generic text. */
export function conflictText(reason: string): string {
  switch (reason) {
    case 'same_punto_venta':
      return tr('Llegó un comprobante con el punto de venta de esta caja, y cada caja factura con el suyo. No se copió: revisá los puntos de venta de las cajas.');
    case 'duplicate_key':
      return tr('Esta caja ya tiene otro registro con el mismo código o documento, así que no se copió.');
    case 'missing_reference':
      return tr('Falta un dato del que depende (por ejemplo, la factura que anula una nota de crédito), así que no se copió.');
    case 'invalid_row':
      return tr('Los datos no son válidos en esta caja, así que no se copió.');
    case 'invalid_event':
      return tr('Llegó con un formato que esta caja no reconoce, así que no se copió.');
    case 'not_owner':
      return tr('Es un comprobante que emitió otra caja, y solo esa caja lo puede cambiar. No se copió.');
    case 'bad_signature':
      return tr('No lo firmó esa caja, así que no se copió. Puede venir de otro dispositivo que tiene el código de este grupo.');
    case 'price_overwritten':
      return tr('Se editó el precio en dos cajas a la vez y quedó el cambio más reciente.');
    default:
      return tr(GENERIC_CONFLICT);
  }
}

/** A concurrent price edit (`price_overwritten`): the price and IVA the product kept and the ones it dropped. */
export function priceLossText(p: PriceLoss): string {
  return tr('Se editó el precio en dos cajas a la vez: quedó {0} ({1}) y se descartó {2} ({3}) en «{4}».', formatArs(p.kept.price), ivaLabel(p.kept.iva), formatArs(p.lost.price), ivaLabel(p.lost.iva), p.description);
}

/**
 * Only the app's own Spanish messages reach the page; anything else (a database or IndexedDB failure) gets `fallback`
 * and is logged by name only.
 */
function messageOf(err: unknown, fallback: string): string {
  if (
    err instanceof PairingCodeError ||
    err instanceof SyncSetupError ||
    err instanceof SyncPausedError ||
    err instanceof MissingGroupKeyError
  ) {
    return err.message;
  }
  console.error(fallback, err instanceof Error ? err.name : typeof err);
  return fallback;
}

/** "A", "A y B", "A, B y C". */
function joinNames(names: string[]): string {
  return names.length < 2 ? names.join('') : tr('{0} y {1}', names.slice(0, -1).join(', '), names[names.length - 1]);
}

interface TurnOnModel {
  name: string;
  /** Empty until the person chooses: joining by mistake with "create" would leave two groups. */
  mode: '' | 'create' | 'join';
  code: string;
}

const TURNED_OFF = 'La sincronización quedó desactivada en esta caja.';

/** The confirmation's line about own changes the other registers will not get, if any. */
function unsentText(n: number): string {
  if (n === 0) return '';
  return n === 1
    ? tr('Hay 1 cambio de esta caja que todavía no se envió: las otras cajas no lo van a recibir.')
    : tr('Hay {0} cambios de esta caja que todavía no se enviaron: las otras cajas no los van a recibir.', n);
}

/**
 * /cajas: the multi-register sync. Off: this register's name, then create a group or join one with a pairing code
 * (a choice the person makes; nothing is preselected). On: the state (last sync, pending changes, the group's
 * fingerprint, last error, HISTORY_EXPIRED while the mailbox's history ran out for this register, CLOCK_OFF while its
 * clock is off the server's (LiveService.clockOff), what it waits for while it has no certificate or punto de venta
 * yet), "Sincronizar ahora", the link to the live panel ("Ver cajas en
 * vivo"), the pairing code (shown only on request), "Emparejar una caja nueva"
 * (PairHost), the group's registers with a warning when two share
 * a punto de venta, what could not be applied, the prices a concurrent edit replaced, and "Desactivar sincronización
 * en esta caja" after a confirmation.
 */
@Component({
  selector: 'app-sync-page',
  imports: [DatePipe, FormField, RouterLink, PairHost],
  templateUrl: './sync-page.html',
  styleUrls: ['../admin/admin.css', '../setup/setup-form.css', './sync-page.css'],
})
export class SyncPage {
  protected readonly tr = tr;
  protected readonly sync = inject(SyncService);
  protected readonly live = inject(LiveService);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly stateTitle = viewChild<ElementRef<HTMLElement>>('stateTitle');
  private readonly onTitle = viewChild<ElementRef<HTMLElement>>('onTitle');
  private readonly offDialog = viewChild.required<ElementRef<HTMLDialogElement>>('offDialog');

  protected readonly demo = computed(() => this.workspace.current() === 'demo');
  protected readonly formatPv = formatPv;
  /** Shown while this register waits for a resync (the mailbox no longer holds every change it is missing). */
  protected readonly historyExpired = HISTORY_EXPIRED;
  /** Shown while this register's clock is surely more than 30 s off the server's, as measured (LiveService.clockOff). */
  protected readonly clockOffText = CLOCK_OFF;
  protected readonly statusLabel = computed(() => tr(STATUS_LABEL[this.sync.status()]));
  /**
   * "Huella del grupo" (SyncService.fingerprint), read when sync turns on in this workspace and again after it was off
   * (a new group key). Without a group key there is none to show; any other failure is logged by name, and the line
   * stays out too.
   */
  protected readonly fingerprint = resource({
    // A string, so going from idle to syncing and back does not read it again.
    params: () => (this.sync.status() === 'off' ? undefined : (this.workspace.current() ?? undefined)),
    loader: async () => {
      try {
        return await this.sync.fingerprint();
      } catch (err) {
        if (!(err instanceof MissingGroupKeyError)) console.error('No se pudo leer la huella del grupo', errorSummary(err));
        throw err;
      }
    },
  });
  /** What this register waits for before it syncs, in Cajas' words; null while it does not wait. */
  protected readonly waitingText = computed(() => {
    const w = this.sync.waiting();
    return w === null ? null : tr(WAITING_TEXT[w]);
  });

  // ------------------------------------------------------------ Turn on

  protected readonly model = signal<TurnOnModel>({ name: '', mode: '', code: '' });
  protected readonly joining = computed(() => this.model().mode === 'join');
  protected readonly form = form(this.model, (p) => {
    required(p.name, { message: () => tr('Ingresá el nombre de esta caja.') });
    required(p.mode, { message: () => tr('Elegí si esta caja crea un grupo nuevo o se une a uno.') });
    validate(p.name, ({ value }) => {
      const name = value().trim();
      // Only spaces is no name: required() alone would take it.
      if (name === '') return { kind: 'required', message: tr('Ingresá el nombre de esta caja.') };
      return name.length > MAX_REGISTER_NAME ? { kind: 'maxLength', message: tr('Usá hasta {0} caracteres.', MAX_REGISTER_NAME) } : undefined;
    });
    required(p.code, { when: () => this.joining(), message: () => tr('Ingresá el código de vinculación de la otra caja.') });
  });
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);
  /** Says what just happened (sync turned off), in the page's status line. */
  protected readonly notice = signal('');

  // ------------------------------------------------------------ Turn off

  protected readonly turnOffLabel = TURN_OFF_LABEL;
  protected readonly offBusy = signal(false);
  protected readonly offProblem = signal<string | null>(null);
  protected readonly unsent = computed(() => unsentText(this.sync.pending()));

  // ------------------------------------------------------------ Pairing code

  protected readonly code = signal<string | null>(null);
  protected readonly codeStatus = signal('');

  // ------------------------------------------------------------ Registers and conflicts

  /** Puntos de venta announced by more than one register of the group. */
  protected readonly duplicates = computed(() => {
    const byPv = new Map<number, string[]>();
    for (const r of this.sync.registers()) {
      if (r.puntoVenta !== null) byPv.set(r.puntoVenta, [...(byPv.get(r.puntoVenta) ?? []), r.name]);
    }
    return [...byPv].filter(([, names]) => names.length > 1).map(([pv, names]) => ({ pv, names: joinNames(names) }));
  });
  private readonly duplicatePvs = computed(() => new Set(this.duplicates().map((d) => d.pv)));

  /** Events that could not be applied here. */
  protected readonly refused = computed(() => this.sync.conflicts().filter((c) => c.reason !== 'price_overwritten'));
  /** Applied events that replaced (or lost to) a price another register changed at the same time. */
  protected readonly replacedPrices = computed(() =>
    this.sync.conflicts().filter((c) => c.reason === 'price_overwritten'),
  );

  constructor() {
    void this.sync.refresh();
  }

  protected errorOf<T>(field: FieldTree<T>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  protected repeated(r: SyncRegister): boolean {
    return r.puntoVenta !== null && this.duplicatePvs().has(r.puntoVenta);
  }

  protected conflictLine(c: SyncConflict): { kind: string; from: string; text: string } {
    const from = this.sync.registers().find((r) => r.registerId === c.registerId)?.name ?? tr('otra caja');
    const text = c.reason === 'price_overwritten' && c.price ? priceLossText(c.price) : conflictText(c.reason);
    // Not from that register: someone else used its name.
    if (c.reason === 'bad_signature') return { kind: tr('Cambio a nombre'), from, text };
    return { kind: tr(c.kind ? (KIND_LABEL[c.kind] ?? 'Cambio') : 'Cambio'), from, text };
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    this.problem.set(null);
    this.notice.set('');
    const ok = await submit(this.form, async () => {
      const { name, mode, code } = this.model();
      this.busy.set(true);
      try {
        await this.sync.turnOn(name.trim(), mode === 'join' ? code.trim() : undefined);
      } catch (err) {
        this.problem.set(messageOf(err, tr('No se pudo activar la sincronización. Probá de nuevo.')));
      } finally {
        this.busy.set(false);
      }
      return undefined;
    });
    if (!ok) {
      // The first invalid field, in the order of the form (for the choice, its first radio).
      const first = [this.form.name, this.form.mode, this.form.code].find((f) => f().invalid());
      first?.().focusBoundControl();
      return;
    }
    if (this.problem()) {
      if (this.joining()) this.form.code().focusBoundControl();
      return;
    }
    // The form is gone: move focus to what replaced it.
    afterNextRender(() => this.stateTitle()?.nativeElement.focus(), { injector: this.injector });
  }

  protected syncNow(): void {
    void this.sync.syncNow();
  }

  protected askTurnOff(): void {
    this.offProblem.set(null);
    const d = this.offDialog().nativeElement;
    if (!d.open) d.showModal();
  }

  protected closeOffDialog(): void {
    this.offDialog().nativeElement.close();
  }

  /**
   * While "Desactivando…" runs, the dialog stays open, so its outcome is seen: `closedby="none"` where supported, and
   * a refused `cancel` (Esc) elsewhere.
   */
  protected refuseCloseWhileBusy(e: Event): void {
    if (this.offBusy()) e.preventDefault();
  }

  /**
   * "Desactivar": turns sync off, then the page offers turning it on again (an empty choice, the name kept) with
   * focus on that form's heading. A failure stays in the dialog, which opens again if a browser closed it meanwhile
   * (a repeated Esc it does not let the page refuse).
   */
  protected async turnOff(): Promise<void> {
    if (this.offBusy()) return;
    this.offBusy.set(true);
    this.offProblem.set(null);
    try {
      await this.sync.turnOff();
    } catch (err) {
      this.offProblem.set(messageOf(err, tr('No se pudo desactivar la sincronización. Probá de nuevo.')));
      const d = this.offDialog().nativeElement;
      if (!d.open) d.showModal();
      return;
    } finally {
      this.offBusy.set(false);
    }
    this.closeOffDialog();
    this.code.set(null);
    this.codeStatus.set('');
    this.problem.set(null);
    this.form().reset({ ...this.model(), mode: '', code: '' });
    this.notice.set(tr(TURNED_OFF));
    afterNextRender(() => this.onTitle()?.nativeElement.focus(), { injector: this.injector });
  }

  /** The code is read only when asked for, and dropped when hidden or when the page closes. */
  protected async toggleCode(): Promise<void> {
    this.codeStatus.set('');
    if (this.code() !== null) {
      this.code.set(null);
      return;
    }
    try {
      this.code.set(await this.sync.pairingCode());
    } catch (err) {
      this.codeStatus.set(messageOf(err, tr('No se pudo leer el código. Recargá la página y probá de nuevo.')));
    }
  }

  protected async copyCode(): Promise<void> {
    const code = this.code();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      this.codeStatus.set(tr('Código copiado. Pegalo en la otra caja.'));
    } catch {
      this.codeStatus.set(tr('No se pudo copiar. Seleccioná el código y copialo a mano.'));
    }
  }
}
