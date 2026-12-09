import { Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { type Source, tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { errorSummary } from '../../sync/error-summary';
import { type HostPhase, PAIRING_MS, type PairingHost } from '../../sync/live/pairing';
import { PairingService } from '../../sync/live/pairing-service';
import { SyncService } from '../../sync/sync-service';

/** What the status line says after each phase ('waiting' says the countdown instead). */
const STATUS: Partial<Record<HostPhase, Source>> = {
  sending: 'Enviando los datos a la caja nueva…',
  done: 'Listo: la caja nueva recibió los datos.',
  rejected: 'Rechazaste la unión de la caja nueva.',
  expired: 'El emparejamiento terminó sin que se uniera ninguna caja.',
  failed: 'No se pudo emparejar. Probá de nuevo.',
  // This browser gathered no ICE candidate (Firefox on Linux without an IPv6 default route, say): another browser helps.
  no_direct: 'Este navegador no pudo preparar una conexión directa con la caja nueva. Probá emparejar desde Chrome o Edge.',
  unreachable: 'No se pudo conectar con la caja nueva. Probá con las dos cajas en la misma red.',
};

function saidAfter(phase: HostPhase): string {
  const text = STATUS[phase];
  return text === undefined ? '' : tr(text);
}

/** The phases with a pairing still going: "Cancelar" ends it. */
const ACTIVE: ReadonlySet<HostPhase> = new Set<HostPhase>(['waiting', 'asking', 'sending']);

/** 600 000 → "10:00", 9 000 → "0:09" (seconds rounded up, so the start reads 10:00). */
function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const waitingText = (ms: number): string => tr('Esperando una caja nueva: quedan {0}.', clock(ms));

/**
 * Cajas' "Emparejar una caja nueva" card (spec "Pairing a new register", on the online register A): shown only in the
 * real workspace while sync is on, not paused and not waiting. The button opens a pairing room (PairingService.host,
 * then start) with a countdown to the room's expiry (PairingHost.expiresAt: 10 minutes, or what is left of a room kept
 * from an earlier opening) and "Cancelar"; when the new register's link opens, a modal asks
 * for consent ("Rechazar", focused first, or "Permitir"; Esc rejects), and each decision is taken once. The countdown
 * changes every second on screen (`role="timer"`, hidden from assistive technology) while a polite status line says it
 * once a minute; the other phases say what happened there. The buttons swap as it goes, so after starting, after
 * "Cancelar", after a decision and when it ends, focus moves to the card's heading (unless it is somewhere else on the
 * page). Leaving the page, the page hiding for good, or the card hiding (sync paused, say) cancels the pairing, which
 * closes the room.
 */
@Component({
  selector: 'app-pair-host',
  template: `
    @if (shown()) {
      <section class="card" aria-labelledby="pair-title">
        <h2 id="pair-title" tabindex="-1" #title>{{ tr('Emparejar una caja nueva') }}</h2>
        @if (phase() === 'waiting') {
          <p class="countdown" role="timer" aria-hidden="true">{{ countdown() }}</p>
        }
        <p [class]="phase() === 'waiting' ? 'visually-hidden' : 'status'" role="status">{{ spoken() }}</p>
        <div class="actions">
          @if (active()) {
            <button type="button" class="btn" (click)="cancel()">{{ tr('Cancelar') }}</button>
          } @else {
            <button type="button" class="btn btn-primary" [disabled]="starting()" (click)="start()">{{ tr('Emparejar una caja nueva') }}</button>
          }
        </div>
      </section>

      <dialog #consent class="modal" aria-labelledby="pair-consent-title" aria-describedby="pair-consent-desc" (cancel)="onEscape($event)">
        <div class="head"><h2 id="pair-consent-title">{{ tr('Una caja nueva quiere unirse al grupo') }}</h2></div>
        <div class="body">
          <p id="pair-consent-desc">
            {{ tr('Si la permitís, le vas a pasar los datos de la empresa, el entorno de AFIP y lo que sincroniza el grupo: productos, clientes y comprobantes.') }}
          </p>
          <div class="actions">
            <button type="button" class="btn" autofocus (click)="reject()">{{ tr('Rechazar') }}</button>
            <button type="button" class="btn btn-primary" (click)="allow()">{{ tr('Permitir') }}</button>
          </div>
        </div>
      </dialog>
    }
  `,
  styleUrls: ['../admin/admin.css', '../setup/setup-form.css', './sync-page.css'],
  styles: `
    .countdown {
      margin: 0;
      font-size: 1rem;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .body p {
      margin: 0;
    }
  `,
})
export class PairHost {
  protected readonly tr = tr;
  private readonly sync = inject(SyncService);
  private readonly workspace = inject(WorkspaceService);
  private readonly pairing = inject(PairingService);
  private readonly injector = inject(Injector);
  private readonly title = viewChild<ElementRef<HTMLElement>>('title');
  private readonly consent = viewChild<ElementRef<HTMLDialogElement>>('consent');

  protected readonly shown = computed(
    () => this.workspace.current() === 'real' && this.sync.status() !== 'off' && !this.sync.paused() && this.sync.waiting() === null,
  );
  protected readonly phase = signal<HostPhase | null>(null);
  protected readonly starting = signal(false);
  protected readonly active = computed(() => {
    const p = this.phase();
    return this.starting() || (p !== null && ACTIVE.has(p));
  });
  /** What the status line says: the countdown once a minute while waiting, else the phase's sentence. */
  protected readonly spoken = signal('');
  private readonly deadline = signal(0);
  private readonly now = signal(0);
  protected readonly countdown = computed(() => waitingText(this.deadline() - this.now()));

  /** Each start gets a number; phases of an older pairing are ignored. */
  private run = 0;
  private current: PairingHost | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** The minute the status line last said (the remaining minutes, rounded up). */
  private spokenMinute = 0;
  /** "Permitir" or "Rechazar" was pressed for this request. */
  private decided = false;

  constructor() {
    const onPageHide = (e: PageTransitionEvent) => {
      if (!e.persisted) this.stop();
    };
    window.addEventListener('pagehide', onPageHide);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('pagehide', onPageHide);
      this.stop();
    });
    // The card hides (sync paused, turned off, waiting): a pairing still going ends with it.
    effect(() => {
      if (!this.shown()) untracked(() => this.stop());
    });
  }

  protected async start(): Promise<void> {
    if (this.starting() || this.active()) return;
    const run = ++this.run;
    this.starting.set(true);
    this.phase.set(null);
    this.spoken.set('');
    try {
      const host = await this.pairing.host((p) => {
        if (run === this.run) this.onPhase(p);
      });
      if (run !== this.run) {
        void host.cancel();
        return;
      }
      this.current = host;
      await host.start();
    } catch (e) {
      if (run !== this.run) return;
      console.error('No se pudo emparejar', errorSummary(e));
      this.onPhase('failed');
    } finally {
      if (run === this.run) this.starting.set(false);
    }
  }

  protected cancel(): void {
    const host = this.current;
    if (host === null) {
      // Still starting: that start cancels what it opens.
      this.run++;
      this.starting.set(false);
      this.phase.set(null);
      this.spoken.set('');
      this.focusTitle();
      return;
    }
    void host.cancel();
  }

  protected allow(): void {
    if (this.decided || this.current === null) return;
    this.decided = true;
    this.closeConsent();
    void this.current.allow();
  }

  protected reject(): void {
    if (this.decided || this.current === null) return;
    this.decided = true;
    this.closeConsent();
    void this.current.reject();
  }

  /** Esc on the consent dialog is a refusal: nothing is sent without "Permitir". */
  protected onEscape(e: Event): void {
    e.preventDefault();
    this.reject();
  }

  private onPhase(p: HostPhase): void {
    this.phase.set(p);
    if (p === 'waiting') {
      const now = Date.now();
      const deadline = this.current?.expiresAt ?? now + PAIRING_MS;
      this.deadline.set(deadline);
      this.now.set(now);
      this.spokenMinute = Math.ceil(Math.max(0, deadline - now) / 60_000);
      this.spoken.set(waitingText(deadline - now));
      this.tick();
    } else {
      this.stopTicking();
      this.spoken.set(saidAfter(p));
    }
    if (p === 'asking') {
      this.decided = false;
      const dialog = this.consent()?.nativeElement;
      if (dialog && !dialog.open) dialog.showModal();
    } else {
      this.closeConsent();
    }
    if (!ACTIVE.has(p)) {
      this.current = null;
      this.starting.set(false);
    }
    // The button that had focus is replaced (start by "Cancelar", "Cancelar" by start again).
    if (p !== 'asking' && p !== 'sending') this.focusTitle();
  }

  /** After the next render: focus on the card's heading, when it was in the card (or lost with a removed button). */
  private focusTitle(): void {
    afterNextRender(
      () => {
        const title = this.title()?.nativeElement;
        if (!title) return;
        const active = document.activeElement;
        const lost = active === null || active === document.body || active === document.documentElement;
        if (lost || title.closest('section')?.contains(active) || this.consent()?.nativeElement.contains(active)) title.focus();
      },
      { injector: this.injector },
    );
  }

  /** Every second while waiting: the countdown on screen, and the status line when a minute went by. */
  private tick(): void {
    if (this.ticker !== null) return;
    this.ticker = setInterval(() => {
      const now = Date.now();
      this.now.set(now);
      const left = this.deadline() - now;
      const minute = Math.ceil(Math.max(0, left) / 60_000);
      if (minute !== this.spokenMinute) {
        this.spokenMinute = minute;
        this.spoken.set(waitingText(left));
      }
    }, 1_000);
  }

  private stopTicking(): void {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
  }

  private closeConsent(): void {
    const dialog = this.consent()?.nativeElement;
    if (!dialog?.open) return;
    dialog.close();
    // The button that opened the pairing is gone: focus goes to the card's heading, next to the status line.
    this.title()?.nativeElement.focus();
  }

  /** Ends whatever is going (the page closes, the card hides): the room closes, and the card starts over. */
  private stop(): void {
    this.run++;
    this.stopTicking();
    this.closeConsent();
    const host = this.current;
    this.current = null;
    this.starting.set(false);
    this.phase.set(null);
    this.spoken.set('');
    if (host !== null) void host.cancel();
  }
}
