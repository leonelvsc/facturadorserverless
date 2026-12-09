import { Component, ElementRef, Injector, afterNextRender, computed, inject, output, signal, viewChild } from '@angular/core';
import { FormField, form, readonly, submit, validate } from '@angular/forms/signals';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { Cierre } from '../../data/models';
import { CajaRepo, CajaYaCerradaError, type OpenCaja, RetiroError } from '../../data/repos/caja-repo';
import { maxRetiro } from '../../domain/caja';
import { type Cents, formatAmount, formatArs, parseArs } from '../../domain/money';
import { CajaFigures } from './caja-figures';

const INVALID_AMOUNT = 'Ingresá un importe válido, por ejemplo 15000,50.';
const FAILED = 'No se pudo cerrar la caja. Probá de nuevo.';

/** Blank is 0; anything else goes through `parseArs` (null: not an amount). */
function parseRetiro(text: string): Cents | null {
  return text.trim() === '' ? 0 : parseArs(text);
}

/**
 * "Cerrar caja": the open caja of the company's environment, the efectivo taken out of the till, and the cierre saved
 * by `CajaRepo.close`. While saving, the dialog cannot be dismissed and a second confirmation does nothing. A caja
 * closed since the dialog showed it (another tab) is never closed twice: the dialog says so and shows the caja open
 * now. The host shows the outcome (`closed`, see `cajaClosedMessage`).
 */
@Component({
  selector: 'app-close-caja-dialog',
  imports: [CajaFigures, FormField],
  template: `
    <dialog
      #dialog
      class="modal"
      aria-labelledby="close-caja-title"
      [attr.closedby]="busy() ? 'none' : 'closerequest'"
      (cancel)="refuseCloseWhileBusy($event)"
      (close)="returnFocus()"
    >
      <div class="head"><h2 id="close-caja-title">{{ tr('Cerrar caja') }}</h2></div>
      <form class="body" novalidate (submit)="confirm($event)">
        @if (caja(); as c) {
          <app-caja-figures [totals]="c.totals" [efectivo]="c.efectivo" />
          <div class="field">
            <label for="close-caja-retirado">{{ tr('Efectivo retirado') }}</label>
            @if (max() === 0) {
              <p id="close-caja-hint" class="hint">{{ tr('No hay efectivo para retirar.') }}</p>
            }
            <input
              id="close-caja-retirado"
              type="text"
              inputmode="decimal"
              autocomplete="off"
              [attr.aria-describedby]="describedBy()"
              [attr.aria-invalid]="error() ? 'true' : 'false'"
              [formField]="form.retirado"
            />
            <p id="close-caja-error" class="error">{{ error() }}</p>
          </div>
          <dl class="remaining">
            <dt>{{ tr('Queda para la próxima caja') }}</dt>
            @let left = remaining();
            <dd>{{ left === null ? '—' : ars(left) }}</dd>
          </dl>
        }
        @if (problem(); as message) {
          <div class="alert" role="alert"><p>{{ message }}</p></div>
        }
        <div class="actions">
          <button type="button" class="btn" autofocus [attr.aria-disabled]="busy() ? 'true' : null" (click)="cancel()">
            {{ tr('Cancelar') }}
          </button>
          @if (caja()) {
            <button type="submit" class="btn btn-primary" [attr.aria-disabled]="busy() ? 'true' : null">
              {{ busy() ? tr('Cerrando…') : tr('Cerrar caja') }}
            </button>
          }
        </div>
      </form>
    </dialog>
  `,
  styleUrls: ['../admin/admin.css'],
  styles: `
    .remaining {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 2px 16px;
      margin: 0;
      padding-block-start: 10px;
      border-block-start: 1px solid var(--rule);
    }
    .remaining dt {
      font-weight: 600;
    }
    .remaining dd {
      margin: 0 0 0 auto;
      font-size: 1.125rem;
      font-weight: 750;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    input[readonly] {
      background: var(--paper);
    }
    .btn[aria-disabled='true'] {
      opacity: 0.55;
      cursor: not-allowed;
    }
  `,
})
export class CloseCajaDialog {
  protected readonly tr = tr;
  readonly closed = output<{ cierre: Cierre; changed: boolean }>();

  private readonly db = inject(Database);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  protected readonly ars = formatArs;
  /** What the dialog shows, and what `changed` is measured against. */
  protected readonly caja = signal<OpenCaja | null>(null);
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);
  protected readonly max = computed(() => maxRetiro(this.caja()?.efectivo.enCaja ?? 0));

  protected readonly model = signal({ retirado: '' });
  protected readonly form = form(this.model, (p) => {
    readonly(p.retirado, { when: () => this.max() === 0 });
    validate(p.retirado, ({ value }) => {
      const cents = parseRetiro(value());
      if (cents === null) return { kind: 'amount', message: tr(INVALID_AMOUNT) };
      const max = this.max();
      return cents > max ? { kind: 'retiro', message: new RetiroError(max).message } : undefined;
    });
  });
  /** Shown once the field was left or a confirmation was tried. */
  protected readonly error = computed(() => {
    const f = this.form.retirado();
    return f.touched() && f.invalid() ? (f.errors()[0]?.message ?? '') : '';
  });
  /** The efectivo that would stay in the till, as typed; null while the amount is not valid. */
  protected readonly remaining = computed(() => {
    const caja = this.caja();
    const cents = parseRetiro(this.model().retirado);
    if (!caja || cents === null || cents > this.max()) return null;
    return caja.efectivo.enCaja - cents;
  });
  protected readonly describedBy = computed(
    () => [this.max() === 0 ? 'close-caja-hint' : '', this.error() ? 'close-caja-error' : ''].filter(Boolean).join(' ') || null,
  );

  private opener: HTMLElement | null = null;
  private opening = false;

  private readonly environment = computed(() => this.workspace.company()?.environment ?? 'demo');

  /** Reads the open caja, then shows the dialog; focus goes back to `opener` when it closes. */
  async open(opener: HTMLElement | null): Promise<void> {
    const d = this.dialog().nativeElement;
    if (d.open || this.opening || this.busy()) return;
    this.opening = true;
    this.opener = opener;
    this.problem.set(null);
    try {
      try {
        this.show(await new CajaRepo(this.db).open(this.environment()));
      } catch (e) {
        console.error('No se pudo leer la caja', e);
        this.caja.set(null);
        this.problem.set(tr(FAILED));
      }
      this.form().reset({ retirado: this.max() === 0 ? formatAmount(0) : '' });
      await new Promise<void>((resolve) =>
        afterNextRender(
          () => {
            if (!d.open) d.showModal();
            resolve();
          },
          { injector: this.injector },
        ),
      );
    } finally {
      this.opening = false;
    }
  }

  protected cancel(): void {
    if (!this.busy()) this.dialog().nativeElement.close();
  }

  /** `closedby="none"` where supported, and a refused `cancel` (Esc) elsewhere. */
  protected refuseCloseWhileBusy(e: Event): void {
    if (this.busy()) e.preventDefault();
  }

  protected returnFocus(): void {
    if (this.opener?.isConnected) this.opener.focus();
  }

  protected async confirm(e: Event): Promise<void> {
    e.preventDefault();
    const shown = this.caja();
    if (this.busy() || !shown) return;
    const field = this.form.retirado;
    await submit(this.form, {
      action: async () => {
        const retirado = parseRetiro(this.model().retirado) ?? 0;
        this.busy.set(true);
        this.problem.set(null);
        try {
          const cierre = await new CajaRepo(this.db).close(shown.environment, retirado, shown.numero);
          const changed =
            cierre.totals.count !== shown.totals.count ||
            cierre.totals.total !== shown.totals.total ||
            cierre.efectivoCaja !== shown.efectivo.caja;
          this.busy.set(false);
          this.dialog().nativeElement.close();
          this.closed.emit({ cierre, changed });
          return undefined;
        } catch (err) {
          // A browser that let a repeated Esc through closed it: the outcome must still be seen.
          const d = this.dialog().nativeElement;
          if (!d.open) d.showModal();
          if (err instanceof RetiroError) {
            // The till changed since the dialog opened: show what it holds now.
            await this.reload(shown);
            return { kind: 'retiro', message: err.message, fieldTree: field };
          }
          if (err instanceof CajaYaCerradaError) {
            // Closed since (another tab): show the caja open now, to be reviewed and confirmed again.
            this.problem.set(err.message);
            await this.reload(shown);
            return undefined;
          }
          console.error('No se pudo cerrar la caja', err);
          this.problem.set(tr(FAILED));
          return undefined;
        } finally {
          this.busy.set(false);
        }
      },
    });
    // Refused before or by the save: the field's error is read when focus reaches it.
    if (field().invalid()) field().focusBoundControl();
  }

  /** With nothing to take out, the field stays at 0. */
  private show(caja: OpenCaja): void {
    this.caja.set(caja);
    if (this.max() === 0) this.model.set({ retirado: formatAmount(0) });
  }

  private async reload(previous: OpenCaja): Promise<void> {
    try {
      this.show(await new CajaRepo(this.db).open(previous.environment));
    } catch (e) {
      // Keep the figures already shown; the message on screen still says why nothing was saved.
      console.error('No se pudo leer la caja', e);
    }
  }
}
