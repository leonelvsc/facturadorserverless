import { Component, computed, inject, linkedSignal, resource, signal } from '@angular/core';
import {
  type FieldTree,
  FormField,
  form,
  readonly,
  required,
  submit,
  validate,
} from '@angular/forms/signals';
import { type Source, tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { Company } from '../../data/models';
import { CompanyRepo } from '../../data/repos/company-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { formatCuit, isValidCuit, normalizeCuit } from '../../domain/cuit';
import type { EmitterCondition } from '../../domain/invoice-rules';

interface CompanyModel {
  cuit: string;
  razonSocial: string;
  condicionIva: EmitterCondition;
  domicilio: string;
  /** yyyy-mm-dd, as the date input gives it. */
  inicioActividades: string;
  iibb: string;
}

const CONDITIONS: readonly { id: EmitterCondition; label: Source; detail: Source }[] = [
  { id: 'RI', label: 'Responsable inscripto', detail: 'Emite facturas A y B.' },
  { id: 'MONO', label: 'Monotributo', detail: 'Emite facturas C.' },
  { id: 'EXENTO', label: 'Exento', detail: 'Emite facturas C.' },
];

function toModel(c: Company | null): CompanyModel {
  return c
    ? {
        cuit: formatCuit(c.cuit),
        razonSocial: c.razonSocial,
        condicionIva: c.condicionIva,
        domicilio: c.domicilio,
        inicioActividades: c.inicioActividades,
        iibb: c.iibb,
      }
    : {
        cuit: '',
        razonSocial: '',
        condicionIva: 'RI',
        domicilio: '',
        inicioActividades: '',
        iibb: '',
      };
}

/** Empresa: the emitting company (CUIT checked with its check digit). In the demo the CUIT is fixed. */
@Component({
  selector: 'app-company-form',
  imports: [FormField],
  template: `
    <form novalidate aria-labelledby="empresa-title" (submit)="onSubmit($event)">
      <div class="grid-2">
        <div class="field">
          <label for="co-cuit">CUIT</label>
          <p id="co-cuit-hint" class="hint">{{ cuitHint() }}</p>
          <input
            id="co-cuit"
            type="text"
            inputmode="numeric"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            [attr.aria-describedby]="describedBy('co-cuit', form.cuit)"
            [attr.aria-invalid]="errorOf(form.cuit) ? 'true' : 'false'"
            [formField]="form.cuit"
          />
          <p id="co-cuit-error" class="error">{{ errorOf(form.cuit) }}</p>
        </div>

        <div class="field">
          <label for="co-razon">{{ tr('Razón social') }}</label>
          <p id="co-razon-hint" class="hint">
            {{ tr('Como figura en AFIP. Va en el certificado y en las facturas.') }}
          </p>
          <input
            id="co-razon"
            type="text"
            autocomplete="organization"
            [attr.aria-describedby]="describedBy('co-razon', form.razonSocial)"
            [attr.aria-invalid]="errorOf(form.razonSocial) ? 'true' : 'false'"
            [formField]="form.razonSocial"
          />
          <p id="co-razon-error" class="error">{{ errorOf(form.razonSocial) }}</p>
        </div>
      </div>

      <fieldset>
        <legend>{{ tr('Condición frente al IVA') }}</legend>
        <div class="choices inline">
          @for (c of conditions; track c.id) {
            <div class="choice">
              <input
                type="radio"
                [id]="'co-iva-' + c.id"
                [value]="c.id"
                [formField]="form.condicionIva"
              />
              <label [for]="'co-iva-' + c.id">
                {{ tr(c.label) }}
                <span class="detail">{{ tr(c.detail) }}</span>
              </label>
            </div>
          }
        </div>
      </fieldset>

      <div class="field">
        <label for="co-domicilio">{{ tr('Domicilio comercial') }}</label>
        <p id="co-domicilio-hint" class="hint">{{ tr('El que se imprime en las facturas.') }}</p>
        <input
          id="co-domicilio"
          type="text"
          autocomplete="street-address"
          [attr.aria-describedby]="describedBy('co-domicilio', form.domicilio)"
          [attr.aria-invalid]="errorOf(form.domicilio) ? 'true' : 'false'"
          [formField]="form.domicilio"
        />
        <p id="co-domicilio-error" class="error">{{ errorOf(form.domicilio) }}</p>
      </div>

      <div class="grid-2">
        <div class="field">
          <label for="co-inicio">{{ tr('Inicio de actividades') }}</label>
          <p id="co-inicio-hint" class="hint">{{ tr('Figura en tu constancia de inscripción.') }}</p>
          <input
            id="co-inicio"
            type="date"
            autocomplete="off"
            [attr.aria-describedby]="describedBy('co-inicio', form.inicioActividades)"
            [attr.aria-invalid]="errorOf(form.inicioActividades) ? 'true' : 'false'"
            [formField]="form.inicioActividades"
          />
          <p id="co-inicio-error" class="error">{{ errorOf(form.inicioActividades) }}</p>
        </div>

        <div class="field">
          <label for="co-iibb">{{ tr('Ingresos Brutos (IIBB)') }}</label>
          <p id="co-iibb-hint" class="hint">
            {{ tr('Número de inscripción. Si es igual al CUIT, repetilo.') }}
          </p>
          <input
            id="co-iibb"
            type="text"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            [attr.aria-describedby]="describedBy('co-iibb', form.iibb)"
            [attr.aria-invalid]="errorOf(form.iibb) ? 'true' : 'false'"
            [formField]="form.iibb"
          />
          <p id="co-iibb-error" class="error">{{ errorOf(form.iibb) }}</p>
        </div>
      </div>

      @if (saveError(); as message) {
        <div class="problem" role="alert">
          <p>{{ message }}</p>
        </div>
      }
      <div class="actions">
        <button type="submit" class="btn btn-primary" [disabled]="busy()">{{ tr('Guardar empresa') }}</button>
        <p class="status" role="status">{{ status() }}</p>
      </div>
    </form>
  `,
  styleUrl: './setup-form.css',
})
export class CompanyForm {
  protected readonly tr = tr;
  private readonly workspace = inject(WorkspaceService);
  private readonly db = inject(Database);

  protected readonly conditions = CONDITIONS;
  protected readonly demo = computed(() => this.workspace.current() === 'demo');
  /** Whether any invoice exists; re-read whenever the company changes (a save, a restore). */
  private readonly hasInvoices = resource({
    params: () => ({ company: this.workspace.company() }),
    loader: () => new InvoiceRepo(this.db).hasAny(),
  });
  /**
   * M5: invoices carry no CUIT, so once one exists in the real workspace its company CUIT is fixed: another CUIT
   * would share their numbering keys (environment, point of sale, type, number) and mix two companies' invoices.
   */
  protected readonly cuitLocked = computed(
    () => !this.demo() && this.workspace.company() !== null && this.hasInvoices.hasValue() && this.hasInvoices.value(),
  );
  protected readonly cuitHint = computed(() =>
    this.demo()
      ? tr('En la demo el CUIT es fijo: el certificado simulado está emitido para él.')
      : this.cuitLocked()
        ? tr('Ya hay comprobantes emitidos con este CUIT, así que no se puede cambiar: quedarían mezclados con los de otro CUIT.')
        : tr('11 dígitos, con o sin guiones.'),
  );
  protected readonly busy = signal(false);
  protected readonly status = signal('');
  protected readonly saveError = signal<string | null>(null);

  /** Follows the saved company; edits stay local until "Guardar empresa". */
  protected readonly model = linkedSignal(() => toModel(this.workspace.company()));
  protected readonly form = form(this.model, (p) => {
    readonly(p.cuit, () => this.demo() || this.cuitLocked());
    required(p.cuit, { message: () => tr('Ingresá el CUIT de la empresa.') });
    validate(p.cuit, ({ value }) =>
      !value().trim() || isValidCuit(value())
        ? undefined
        : { kind: 'cuit', message: tr('El CUIT no es válido: revisá los 11 dígitos.') },
    );
    required(p.razonSocial, { message: () => tr('Ingresá la razón social.') });
    required(p.domicilio, { message: () => tr('Ingresá el domicilio comercial.') });
    required(p.inicioActividades, { message: () => tr('Ingresá la fecha de inicio de actividades.') });
    required(p.iibb, { message: () => tr('Ingresá el número de Ingresos Brutos.') });
  });

  /** Errors show once the user has left the field (or tried to save), never while typing the first time. */
  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  /** The hint always; the error only while it is shown, so it is not read from page load. */
  protected describedBy(id: string, field: FieldTree<string>): string {
    return this.errorOf(field) ? `${id}-hint ${id}-error` : `${id}-hint`;
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    this.status.set('');
    const saved = await submit(this.form, async () => {
      await this.save();
      return undefined;
    });
    if (!saved) {
      const f = this.form;
      const first = [f.cuit, f.razonSocial, f.domicilio, f.inicioActividades, f.iibb].find((x) =>
        x().invalid(),
      );
      first?.().focusBoundControl();
    }
  }

  private async save(): Promise<void> {
    const v = this.model();
    const current = this.workspace.company();
    this.saveError.set(null);
    if (current && normalizeCuit(v.cuit) !== current.cuit && !this.demo() && (await new InvoiceRepo(this.db).hasAny())) {
      this.saveError.set(tr('Ya hay comprobantes emitidos con este CUIT, así que no se puede cambiar.'));
      return;
    }
    this.busy.set(true);
    try {
      await new CompanyRepo(this.db).save({
        cuit: normalizeCuit(v.cuit),
        razonSocial: v.razonSocial.trim(),
        condicionIva: v.condicionIva,
        domicilio: v.domicilio.trim(),
        inicioActividades: v.inicioActividades,
        iibb: v.iibb.trim(),
        // Environment and point of sale have their own sections; these are the first-time defaults.
        environment: current?.environment ?? (this.demo() ? 'demo' : 'homo'),
        puntoVenta: current?.puntoVenta ?? 1,
      });
      await this.workspace.refreshCompany();
      this.status.set(tr('Datos de la empresa guardados.'));
    } catch (err) {
      console.error('No se pudieron guardar los datos de la empresa', err);
      this.saveError.set(tr('No se pudieron guardar los datos de la empresa. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }
}
