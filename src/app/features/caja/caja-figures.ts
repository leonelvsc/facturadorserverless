import { Component, computed, input } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { type CajaTotals, EFECTIVO_KEY, type Efectivo, NO_PAYMENT_KEY } from '../../domain/caja';
import { type Cents, formatArs } from '../../domain/money';
import { PAYMENT_METHODS } from '../invoicing/invoice-format';
import { paymentLabel } from './caja-labels';

const METHOD_ORDER: readonly string[] = PAYMENT_METHODS.map((m) => m.id);

/** Known methods in their usual order, then unknown ones by name, then "Sin medio de pago". */
function paymentRank(key: string): number {
  if (key === NO_PAYMENT_KEY) return METHOD_ORDER.length + 1;
  const i = METHOD_ORDER.indexOf(key);
  return i === -1 ? METHOD_ORDER.length : i;
}

/**
 * The figures of a caja, open or closed: the efectivo (and, for a cierre, what was taken out and what was left), the
 * total of every other payment method, the totals and the total by letter. Read-only.
 */
@Component({
  selector: 'app-caja-figures',
  template: `
    <dl>
      <div class="row">
        <dt>{{ tr('Efectivo del cierre anterior') }}</dt>
        <dd>{{ ars(efectivo().inicial) }}</dd>
      </div>
      <div class="row">
        <dt>{{ tr('Efectivo de esta caja') }}</dt>
        <dd>{{ ars(efectivo().caja) }}</dd>
      </div>
      <div class="row key">
        <dt>{{ tr('Efectivo en caja') }}</dt>
        <dd>{{ ars(efectivo().enCaja) }}</dd>
      </div>
      @let taken = retirado();
      @if (taken !== null) {
        <div class="row">
          <dt>{{ tr('Efectivo retirado') }}</dt>
          <dd>{{ ars(taken) }}</dd>
        </div>
      }
      @let left = final();
      @if (left !== null) {
        <div class="row key">
          <dt>{{ tr('Quedó para la próxima caja') }}</dt>
          <dd>{{ ars(left) }}</dd>
        </div>
      }
      @for (p of payments(); track p.key) {
        <div class="row" [class.group]="$first">
          <dt>{{ p.label }}</dt>
          <dd>{{ ars(p.amount) }}</dd>
        </div>
      }
      <div class="row group key">
        <dt>{{ tr('Total de la caja') }}</dt>
        <dd>{{ ars(totals().total) }}</dd>
      </div>
      <div class="row">
        <dt>{{ tr('Comprobantes') }}</dt>
        <dd>{{ totals().count }}</dd>
      </div>
      <div class="row">
        <dt>{{ tr('Notas de crédito') }}</dt>
        <dd>{{ ars(totals().creditNotes) }}</dd>
      </div>
      @for (l of letters; track l) {
        <div class="row" [class.group]="$first">
          <dt>{{ tr('Factura {0}', l) }}</dt>
          <dd>{{ ars(totals().byLetter[l]) }}</dd>
        </div>
      }
    </dl>
  `,
  styles: `
    :host {
      display: block;
    }
    dl {
      display: grid;
      margin: 0;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 2px 16px;
      padding-block: 5px;
    }
    .row.group {
      margin-block-start: 6px;
      padding-block-start: 11px;
      border-block-start: 1px solid var(--rule);
    }
    dt {
      color: var(--graphite);
      font-weight: 600;
    }
    dd {
      margin: 0 0 0 auto;
      font-variant-numeric: tabular-nums;
      font-weight: 650;
      text-align: end;
      white-space: nowrap;
    }
    .key dt {
      color: var(--ink);
    }
    .key dd {
      font-size: 1.125rem;
      font-weight: 750;
    }
  `,
})
export class CajaFigures {
  protected readonly tr = tr;
  readonly totals = input.required<CajaTotals>();
  readonly efectivo = input.required<Efectivo>();
  /** Only for a cierre. */
  readonly retirado = input<Cents | null>(null);
  /** Only for a cierre. */
  readonly final = input<Cents | null>(null);

  protected readonly letters = ['A', 'B', 'C'] as const;
  protected readonly ars = formatArs;
  protected readonly payments = computed(() =>
    Object.entries(this.totals().byPayment)
      // Already in the efectivo block ("Efectivo de esta caja"), so not repeated among the payment methods.
      .filter(([key]) => key !== EFECTIVO_KEY)
      .map(([key, amount]) => ({ key, label: paymentLabel(key), amount }))
      .sort((a, b) => paymentRank(a.key) - paymentRank(b.key) || a.label.localeCompare(b.label, 'es')),
  );
}
