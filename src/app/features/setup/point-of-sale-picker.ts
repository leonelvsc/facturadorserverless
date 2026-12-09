import { Component, computed, inject, linkedSignal, model, signal } from '@angular/core';
import {
  type FieldTree,
  FormField,
  form,
  required,
  submit,
  validate,
} from '@angular/forms/signals';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database, type DatabaseLike, inTransaction } from '../../data/database';
import type { Company } from '../../data/models';
import { CompanyRepo } from '../../data/repos/company-repo';
import { SettingsRepo } from '../../data/repos/settings-repo';
import { PV_PENDING_SETTING } from '../../data/repos/sync-settings';
import { SyncService } from '../../sync/sync-service';
import { CertificateSetup, ConnectionReport } from './certificate-setup';

const OTHER = 'otro';

interface PvModel {
  /** A point of sale number from AFIP's list, or "otro". */
  choice: string;
  /** The number typed when choice is "otro". */
  nro: string;
}

export function formatPv(n: number): string {
  return String(n).padStart(4, '0');
}

/** "A", "A y B", "A, B y C". */
function joinNames(names: string[]): string {
  return names.length < 2 ? names.join('') : tr('{0} y {1}', names.slice(0, -1).join(', '), names[names.length - 1]);
}

/**
 * Saves the company with `puntoVenta` and, in the same transaction, deletes the mark a pairing left
 * (PV_PENDING_SETTING): a register that joined a group stops waiting for its punto de venta exactly when it has one.
 */
export async function savePuntoVenta(db: DatabaseLike, company: Company, puntoVenta: number): Promise<void> {
  await db.save(async (tx) => {
    const t = inTransaction(tx);
    await new CompanyRepo(t).save({ ...company, puntoVenta });
    await new SettingsRepo(t).delete(PV_PENDING_SETTING);
  });
}

/**
 * Punto de venta: one AFIP listed as usable (not blocked), or a number typed by hand. Each listed one another register
 * of the group already announced says so ("ya lo usa …"), and stays selectable. While a pairing left it to choose
 * (WorkspaceService.puntoVentaPending), the company's placeholder 1 is neither shown nor preselected; saving deletes the
 * mark in the same transaction (savePuntoVenta).
 */
@Component({
  selector: 'app-point-of-sale-picker',
  imports: [FormField],
  template: `
    @if (currentPv(); as current) {
      <form novalidate aria-labelledby="pv-title" (submit)="onSubmit($event)">
        @if (pending()) {
          <p class="hint">{{ tr('Esta caja todavía no tiene punto de venta.') }}</p>
        } @else {
          <p class="hint">
            {{ tr('Ahora se factura con el punto de venta') }} <strong class="mono">{{ current }}</strong>.
          </p>
        }

        <fieldset>
          <legend>{{ tr('Punto de venta para facturar') }}</legend>
          @if (available().length) {
            <div class="choices inline">
              @for (pv of available(); track pv.nro) {
                <div class="choice">
                  <input
                    type="radio"
                    [id]="'pv-' + pv.nro"
                    [value]="'' + pv.nro"
                    [formField]="form.choice"
                  />
                  <label [for]="'pv-' + pv.nro">
                    <span class="mono">{{ format(pv.nro) }}</span>
                    <span class="detail">{{ detailOf(pv.nro) }}</span>
                  </label>
                </div>
              }
              <div class="choice">
                <input type="radio" id="pv-otro" [value]="other" [formField]="form.choice" />
                <label for="pv-otro">{{ tr('Otro número') }}</label>
              </div>
            </div>
          }
          @if (typing()) {
            <div class="field pv-number">
              <label for="pv-nro">{{ tr('Número de punto de venta') }}</label>
              <p id="pv-nro-hint" class="hint">{{ tr('Entre 1 y 99999, como figura en AFIP.') }}</p>
              <input
                id="pv-nro"
                type="text"
                inputmode="numeric"
                autocomplete="off"
                [attr.aria-describedby]="
                  errorOf(form.nro) ? 'pv-nro-hint pv-nro-error' : 'pv-nro-hint'
                "
                [attr.aria-invalid]="errorOf(form.nro) ? 'true' : 'false'"
                [formField]="form.nro"
              />
              <p id="pv-nro-error" class="error">{{ errorOf(form.nro) }}</p>
            </div>
          }
        </fieldset>

        @if (report(); as r) {
          @if (r.login === 'ok' && !available().length) {
            <div class="note">
              <p>
                {{ tr('AFIP no devolvió puntos de venta habilitados para web services. En homologación podés usar cualquier número, por ejemplo 1. En producción, dalo de alta en «Administración de puntos de venta y domicilios» con el sistema «RECE para aplicativo y web services» (o «Factura electrónica – Monotributo – Web services»).') }}
              </p>
            </div>
          } @else if (r.login !== 'ok' && r.message) {
            <div class="problem">
              <p>{{ r.message }}</p>
            </div>
          }
        }
        @if (problem(); as message) {
          <div class="problem" role="alert">
            <p>{{ message }}</p>
          </div>
        }

        <div class="actions">
          <button type="button" class="btn" [disabled]="consulting()" (click)="consult()">
            {{ tr('Consultar en AFIP') }}
          </button>
          <button type="submit" class="btn btn-primary" [disabled]="busy()">
            {{ tr('Guardar punto de venta') }}
          </button>
          <p class="status" role="status">{{ status() }}</p>
        </div>
      </form>
    } @else {
      <p class="hint">{{ tr('Guardá primero los datos de la empresa.') }}</p>
    }
  `,
  styleUrl: './setup-form.css',
})
export class PointOfSalePicker {
  protected readonly tr = tr;
  /** The last connection report (shared with the certificate wizard); "Consultar en AFIP" refreshes it. */
  readonly report = model<ConnectionReport | null>(null);

  private readonly workspace = inject(WorkspaceService);
  private readonly db = inject(Database);
  private readonly setup = inject(CertificateSetup);
  private readonly sync = inject(SyncService);

  protected readonly other = OTHER;
  protected readonly format = formatPv;
  protected readonly busy = signal(false);
  protected readonly consulting = signal(false);
  protected readonly status = signal('');
  protected readonly problem = signal<string | null>(null);

  protected readonly currentPv = computed(() => {
    const pv = this.workspace.company()?.puntoVenta;
    return pv ? formatPv(pv) : null;
  });
  /** The company's punto de venta is a pairing's placeholder, not one chosen. */
  protected readonly pending = computed(() => this.workspace.puntoVentaPending());
  protected readonly available = computed(() =>
    (this.report()?.puntosDeVenta ?? []).filter((p) => !p.bloqueado),
  );
  /** The other registers of the group by the punto de venta they announced. */
  private readonly usedBy = computed(() => {
    const byPv = new Map<number, string[]>();
    for (const r of this.sync.registers()) {
      if (!r.self && r.puntoVenta !== null) byPv.set(r.puntoVenta, [...(byPv.get(r.puntoVenta) ?? []), r.name]);
    }
    return byPv;
  });
  protected readonly model = linkedSignal<PvModel>(() => {
    const pv = this.pending() ? null : (this.workspace.company()?.puntoVenta ?? null);
    const listed = pv !== null && this.available().some((p) => p.nro === pv);
    return { choice: listed ? String(pv) : OTHER, nro: pv === null ? '' : String(pv) };
  });
  protected readonly typing = computed(
    () => !this.available().length || this.model().choice === OTHER,
  );
  protected readonly form = form(this.model, (p) => {
    required(p.nro, { when: () => this.typing(), message: () => tr('Ingresá el número de punto de venta.') });
    validate(p.nro, ({ value }) => {
      const v = value().trim();
      if (!this.typing() || !v) return undefined;
      const n = Number(v);
      return /^\d{1,5}$/.test(v) && n >= 1 && n <= 99999
        ? undefined
        : { kind: 'pv', message: tr('El punto de venta es un número entre 1 y 99999.') };
    });
  });

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  /** "Habilitado en AFIP", and who already uses it when another register of the group does. */
  protected detailOf(nro: number): string {
    const names = this.usedBy().get(nro) ?? [];
    if (names.length === 0) return tr('Habilitado en AFIP');
    return names.length === 1 ? tr('Habilitado en AFIP, ya lo usa {0}', names[0]) : tr('Habilitado en AFIP, ya lo usan {0}', joinNames(names));
  }

  /** Asks AFIP for the points of sale (a full connection test, so the wizard sees the same report). */
  protected async consult(): Promise<void> {
    this.consulting.set(true);
    this.problem.set(null);
    this.status.set(tr('Consultando a AFIP…'));
    try {
      const r = await this.setup.testConnection();
      this.report.set(r);
      const n = r.puntosDeVenta.filter((p) => !p.bloqueado).length;
      this.status.set(
        r.login === 'ok'
          ? n === 1 ? tr('AFIP devolvió 1 punto de venta habilitado.') : tr('AFIP devolvió {0} puntos de venta habilitados.', n)
          : '',
      );
    } catch (err) {
      console.error('No se pudo consultar a AFIP', err);
      this.status.set('');
      this.problem.set(tr('No se pudo consultar a AFIP. Probá de nuevo.'));
    } finally {
      this.consulting.set(false);
    }
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    this.status.set('');
    const saved = await submit(this.form, async () => {
      await this.save();
      return undefined;
    });
    if (!saved && this.typing()) this.form.nro().focusBoundControl();
  }

  private async save(): Promise<void> {
    const company = this.workspace.company();
    if (!company) return;
    const v = this.model();
    const puntoVenta = Number(this.typing() ? v.nro.trim() : v.choice);
    this.problem.set(null);
    this.busy.set(true);
    try {
      await savePuntoVenta(this.db, company, puntoVenta);
      await this.workspace.refreshCompany();
      this.status.set(tr('Punto de venta guardado: {0}.', formatPv(puntoVenta)));
    } catch (err) {
      console.error('No se pudo guardar el punto de venta', err);
      this.problem.set(tr('No se pudo guardar el punto de venta. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }
}
