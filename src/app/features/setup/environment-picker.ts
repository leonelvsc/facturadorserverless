import { Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { CompanyEnvironment, Invoice } from '../../data/models';
import { CompanyRepo } from '../../data/repos/company-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { formatInvoiceNumber, invoiceTitle } from '../invoicing/invoice-format';
import { ENVIRONMENT_LABEL } from '../invoicing/issue-invoice';

type RealEnvironment = 'homo' | 'prod';

/**
 * C1: why the environment cannot change yet, or null. A pending or unknown invoice holding a number may have been
 * authorized by this environment's AFIP, and only this environment's FECompConsultar can settle it.
 */
export function environmentSwitchBlocker(invoices: Invoice[], current: CompanyEnvironment): string | null {
  // Only this register's own invoices (any punto de venta): a copy synced from another register is settled there.
  const open = invoices.filter(
    (i) => i.environment === current && i.syncedFrom === null && i.nro !== null && (i.status === 'pending' || i.status === 'unknown'),
  );
  if (!open.length) return null;
  const list = open.map((i) => `${invoiceTitle(i)} ${formatInvoiceNumber(i.ptoVta, i.nro)}`).join(', ');
  return tr('Todavía no se puede cambiar de entorno: en {0} hay comprobantes sin confirmar ({1}). AFIP pudo haberlos autorizado y solo se pueden consultar desde este entorno: reintentalos en Comprobantes y después cambiá de entorno.', tr(ENVIRONMENT_LABEL[current]), list);
}

/** Entorno (real workspace only): AFIP homologación or producción, with a warning before producción. */
@Component({
  selector: 'app-environment-picker',
  template: `
    @if (!hasCompany()) {
      <p class="hint">{{ tr('Guardá primero los datos de la empresa.') }}</p>
    } @else {
      <form novalidate aria-labelledby="entorno-title" (submit)="onSubmit($event)">
        <fieldset>
          <legend>{{ tr('Servidores de AFIP') }}</legend>
          <div class="choices inline">
            <div class="choice">
              <input
                type="radio"
                id="env-homo"
                name="environment"
                value="homo"
                [checked]="choice() === 'homo'"
                (change)="choice.set('homo')"
              />
              <label for="env-homo">
                {{ tr('Homologación') }}
                <span class="detail">{{ tr('Para probar: los comprobantes no tienen validez fiscal.') }}</span>
              </label>
            </div>
            <div class="choice">
              <input
                type="radio"
                id="env-prod"
                name="environment"
                value="prod"
                [attr.aria-describedby]="choice() === 'prod' ? 'env-prod-warning' : null"
                [checked]="choice() === 'prod'"
                (change)="choice.set('prod')"
              />
              <label for="env-prod">
                {{ tr('Producción') }}
                <span class="detail">{{ tr('Comprobantes reales, con validez fiscal.') }}</span>
              </label>
            </div>
          </div>
        </fieldset>

        <div id="env-prod-warning" class="note warning" [hidden]="choice() !== 'prod'">
          <p class="note-title">{{ tr('En producción cada factura es real') }}</p>
          <p>
            {{ tr('Queda registrada en AFIP con validez fiscal. Necesitás un punto de venta habilitado para web services y un certificado emitido en producción: el de homologación no sirve.') }}
          </p>
          <p>
            {{ tr('Este espacio de trabajo usa un solo certificado. Al pasar a producción generás uno nuevo en la sección Certificado, y ese reemplaza al de homologación.') }}
          </p>
        </div>

        @if (saveError(); as message) {
          <div class="problem" role="alert">
            <p>{{ message }}</p>
          </div>
        }
        <div class="actions">
          <button type="submit" class="btn btn-primary" [disabled]="busy()">{{ tr('Guardar entorno') }}</button>
          <p class="status" role="status">{{ status() }}</p>
        </div>
      </form>
    }
  `,
  styleUrl: './setup-form.css',
})
export class EnvironmentPicker {
  protected readonly tr = tr;
  private readonly workspace = inject(WorkspaceService);
  private readonly db = inject(Database);

  protected readonly hasCompany = computed(() => this.workspace.company() !== null);
  protected readonly choice = linkedSignal<RealEnvironment>(() =>
    this.workspace.company()?.environment === 'prod' ? 'prod' : 'homo',
  );
  protected readonly busy = signal(false);
  protected readonly status = signal('');
  protected readonly saveError = signal<string | null>(null);

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    const company = this.workspace.company();
    if (!company || this.busy()) return;
    const environment = this.choice();
    this.status.set('');
    this.saveError.set(null);
    if (company.environment === environment) {
      this.status.set(tr('No hubo cambios.'));
      return;
    }
    this.busy.set(true);
    try {
      const blocker = environmentSwitchBlocker(
        await new InvoiceRepo(this.db).list({ environment: company.environment, own: true, status: ['pending', 'unknown'] }),
        company.environment,
      );
      if (blocker) {
        this.saveError.set(blocker);
        return;
      }
      await new CompanyRepo(this.db).save({ ...company, environment });
      await this.workspace.refreshCompany();
      const [now, before] = environment === 'prod' ? [tr('Producción'), tr('homologación')] : [tr('Homologación'), tr('producción')];
      this.status.set(
        tr('Entorno guardado: {0}. Este espacio de trabajo usa un solo certificado y el de {1} no sirve acá: generá uno nuevo en la sección Certificado (reemplaza al actual) y después probá la conexión.', now, before),
      );
    } catch (err) {
      console.error('No se pudo guardar el entorno', err);
      this.saveError.set(tr('No se pudo guardar el entorno. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }
}
