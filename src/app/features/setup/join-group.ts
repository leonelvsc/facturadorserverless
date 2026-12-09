import { Component, DestroyRef, inject, output, signal } from '@angular/core';
import { type FieldTree, FormField, form, required, submit, validate } from '@angular/forms/signals';
import { type Source, tr } from '../../core/i18n/tr';
import { errorSummary } from '../../sync/error-summary';
import { type JoinPhase, PairingError, type PairingErrorCode } from '../../sync/live/pairing';
import { type JoinSummary, PairingService } from '../../sync/live/pairing-service';
import { PairingCodeError } from '../../sync/sync-crypto';
import { MAX_REGISTER_NAME } from '../../sync/sync-service';

const PHASE_TEXT: Record<JoinPhase, Source> = {
  connecting: 'Conectando con la otra caja…',
  waiting_consent: 'Esperando que la otra caja permita la unión…',
  receiving: 'Copiando los datos…',
};

const ERROR_TEXT: Record<PairingErrorCode, Source> = {
  connect_timeout:
    // Signals more than 2 minutes off this clock are refused by design (SIGNAL_MAX_AGE_MS).
    'No se pudo conectar con la otra caja. Probá con las dos en la misma red, o configurá esta caja a mano. Revisá también que la fecha y la hora de esta caja sean correctas.',
  no_room: 'No hay ninguna caja esperando con ese código. En la otra caja, abrí Cajas, tocá «Emparejar una caja nueva» y probá de nuevo.',
  rejected: 'La otra caja rechazó la unión.',
  cut: 'Se cortó la conexión antes de terminar de copiar. No se guardó nada en esta caja: probá de nuevo.',
  busy: 'La otra caja está ocupada con otro emparejamiento. Probá de nuevo en un minuto.',
  no_direct: 'Este navegador no pudo preparar una conexión directa con la otra caja. Probá unirte desde Chrome o Edge.',
  host_left: 'La otra caja cerró el emparejamiento antes de conectarse. Mirá qué dice en esa caja y probá de nuevo.',
};

const GENERIC = 'No se pudo unir esta caja al grupo. Probá de nuevo.';
const NAME_REQUIRED = 'Ingresá el nombre de esta caja.';

const count = (n: number, one: Source, many: Source): string => (n === 1 ? tr(one) : tr(many, n));

/** The success sentence, with "1 producto", "1 cliente", "1 comprobante" in the singular. */
export function joinedText(s: JoinSummary): string {
  return tr(
    'Listo: se copiaron la empresa, {0}, {1} y {2} de {3}. Ahora generá el certificado de esta caja.',
    count(s.products, '1 producto', '{0} productos'),
    count(s.clients, '1 cliente', '{0} clientes'),
    count(s.invoices, '1 comprobante', '{0} comprobantes'),
    s.fromName,
  );
}

/** A bad code's own message, each PairingError in its words; anything else is logged by name and said generically. */
function messageOf(err: unknown): string {
  if (err instanceof PairingCodeError) return err.message;
  if (err instanceof PairingError) return tr(ERROR_TEXT[err.code]);
  console.error('No se pudo unir esta caja al grupo', errorSummary(err));
  return tr(GENERIC);
}

/**
 * "Unirse a un grupo de cajas" (spec "Pairing a new register", on the new register B): the group's pairing code and
 * "Nombre de esta caja" (empty, checked like the name on Cajas: required, not only spaces, at most MAX_REGISTER_NAME),
 * then PairingService.join with that name trimmed, saying each phase in the status line. Success says what was copied
 * there and emits `joined` (the
 * page moves focus to the certificate step); a failure says why in an alert, with focus back on the code. `started`
 * tells the page a join began, so the card stays while the join saves the company. Leaving the page stops a join that
 * still waits for its transfer.
 */
@Component({
  selector: 'app-join-group',
  imports: [FormField],
  template: `
    <p class="lead">
      {{ tr('¿Ya usás Facturador en otra caja de este negocio? Unite a su grupo y se copian la empresa, los productos, los clientes y los comprobantes.') }}
    </p>
    @if (!done()) {
      <form novalidate aria-labelledby="join-title" (submit)="onSubmit($event)">
        <div class="field">
          <label for="join-code">{{ tr('Código de vinculación') }}</label>
          <p id="join-code-hint" class="hint">
            {{ tr('Está en la otra caja, en Cajas, con «Mostrar código». En esa caja tocá también «Emparejar una caja nueva».') }}
          </p>
          <input
            id="join-code"
            type="text"
            class="mono"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            [attr.aria-describedby]="errorOf(form.code) ? 'join-code-hint join-code-error' : 'join-code-hint'"
            [attr.aria-invalid]="errorOf(form.code) ? 'true' : 'false'"
            [formField]="form.code"
          />
          <p id="join-code-error" class="error">{{ errorOf(form.code) }}</p>
        </div>
        <div class="field">
          <label for="join-name">{{ tr('Nombre de esta caja') }}</label>
          <p id="join-name-hint" class="hint">{{ tr('Así la ven las otras cajas. Por ejemplo: Caja mostrador.') }}</p>
          <input
            id="join-name"
            type="text"
            autocomplete="off"
            [attr.aria-describedby]="errorOf(form.name) ? 'join-name-hint join-name-error' : 'join-name-hint'"
            [attr.aria-invalid]="errorOf(form.name) ? 'true' : 'false'"
            [formField]="form.name"
          />
          <p id="join-name-error" class="error">{{ errorOf(form.name) }}</p>
        </div>
        @if (problem(); as message) {
          <div class="problem" role="alert"><p>{{ message }}</p></div>
        }
        <div class="actions">
          <button type="submit" class="btn btn-primary" [disabled]="busy()">{{ tr('Unirse') }}</button>
        </div>
      </form>
    }
    <p class="status" role="status">{{ status() }}</p>
  `,
  styleUrl: './setup-form.css',
  styles: `
    :host {
      display: grid;
      gap: 16px;
    }
    .lead {
      margin: 0;
      max-inline-size: 40rem;
      color: var(--graphite);
    }
  `,
})
export class JoinGroup {
  protected readonly tr = tr;
  /** A join began: the page keeps this card while it runs (the join saves the company before it ends). */
  readonly started = output<void>();
  /** The join finished and everything is stored. */
  readonly joined = output<void>();

  private readonly pairing = inject(PairingService);

  protected readonly model = signal({ code: '', name: '' });
  protected readonly form = form(this.model, (p) => {
    required(p.code, { message: () => tr('Ingresá el código de vinculación de la otra caja.') });
    required(p.name, { message: () => tr(NAME_REQUIRED) });
    validate(p.name, ({ value }) => {
      const name = value().trim();
      if (name === '') return { kind: 'required', message: tr(NAME_REQUIRED) };
      return name.length > MAX_REGISTER_NAME ? { kind: 'maxLength', message: tr('Usá hasta {0} caracteres.', MAX_REGISTER_NAME) } : undefined;
    });
  });
  protected readonly busy = signal(false);
  protected readonly done = signal(false);
  protected readonly status = signal('');
  protected readonly problem = signal<string | null>(null);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      if (this.busy()) this.pairing.abortJoin();
    });
  }

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy() || this.done()) return;
    this.problem.set(null);
    this.status.set('');
    let failed = false;
    const ok = await submit(this.form, async () => {
      this.busy.set(true);
      this.started.emit();
      const name = this.model().name.trim();
      try {
        const summary = await this.pairing.join(this.model().code.trim(), name, (p) => this.status.set(tr(PHASE_TEXT[p])));
        this.status.set(joinedText(summary));
        this.done.set(true);
        this.joined.emit();
      } catch (err) {
        failed = true;
        this.status.set('');
        this.problem.set(messageOf(err));
      } finally {
        this.busy.set(false);
      }
      return undefined;
    });
    if (!ok) {
      // The first invalid field, in the order of the form.
      [this.form.code, this.form.name].find((f) => f().invalid())?.().focusBoundControl();
    } else if (failed) {
      this.form.code().focusBoundControl();
    }
  }
}
