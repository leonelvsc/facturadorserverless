import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { type Source, tr } from '../../core/i18n/tr';
import type { Client, Company, SaleLine } from '../../data/models';
import { IVA_RATES } from '../../domain/afip-codes';
import { formatCuit } from '../../domain/cuit';
import type { EmitterCondition, InvoiceTotals, Letter } from '../../domain/invoice-rules';
import { lineTotal } from '../../domain/invoice-rules';
import { formatAmount, formatArs } from '../../domain/money';
import { clientName, conditionLabel, documentLabel } from './client-labels';
import { formatQuantity, parseQuantity } from './quantity-prefix';

const EMITTER_CONDITION: Record<EmitterCondition, Source> = {
  RI: 'IVA Responsable Inscripto',
  MONO: 'Responsable Monotributo',
  EXENTO: 'IVA Sujeto Exento',
};

const EMPTY_TOTALS: InvoiceTotals = { total: 0, neto: 0, iva: 0, exento: 0, noGravado: 0, alicuotas: [] };

/** Stable row identity: the product (lines merge by product), or the code and position for a line without one. */
function lineKey(l: SaleLine, index: number): string {
  return l.productId ?? `${l.code}#${index}`;
}

function ddmmyyyy(d: Date): string {
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

/** The live invoice as thermal paper: emitter, letter box, comprobante, client, lines and totals. */
@Component({
  selector: 'app-ticket-preview',
  templateUrl: './ticket-preview.html',
  styleUrl: './ticket-preview.css',
})
export class TicketPreview {
  protected readonly tr = tr;
  protected readonly clientName = clientName;
  readonly company = input<Company | null>(null);
  readonly client = input<Client | null>(null);
  readonly lines = input<SaleLine[]>([]);
  readonly totals = input<InvoiceTotals>(EMPTY_TOTALS);
  readonly letter = input<Letter>('B');
  readonly cbteTipo = input<number>(6);
  /** The company's punto de venta is a pairing's placeholder: none is shown. */
  readonly puntoVentaPending = input(false);
  readonly demo = input(false);

  readonly qtyChange = output<{ index: number; qtyMilli: number }>();
  readonly removeLine = output<number>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly letterMark = viewChild<ElementRef<HTMLElement>>('letterMark');
  /**
   * The last quantity emitted, and the lines it was emitted against. Enter and the change event that follows it
   * both commit the same value before the new lines arrive; the second one must not emit again (a 0 would remove
   * the next line too).
   */
  private lastEmitted: { lines: SaleLine[]; key: string; qtyMilli: number } | null = null;

  protected readonly today = ddmmyyyy(new Date());
  protected readonly code = computed(() => String(this.cbteTipo()).padStart(2, '0'));
  protected readonly pointOfSale = computed(() => String(this.company()?.puntoVenta ?? 0).padStart(4, '0'));
  protected readonly emitterCondition = computed(() => {
    const c = this.company();
    return c ? tr(EMITTER_CONDITION[c.condicionIva]) : '';
  });
  protected readonly emitterCuit = computed(() => formatCuit(this.company()?.cuit ?? ''));
  protected readonly receiverCondition = computed(() => tr(conditionLabel(this.client()?.condicionIvaReceptorId)));
  protected readonly receiverDocument = computed(() => {
    const c = this.client();
    return c ? documentLabel(c) : null;
  });
  protected readonly rows = computed(() =>
    this.lines().map((l, i) => ({
      key: lineKey(l, i),
      line: l,
      qty: formatQuantity(l.qtyMilli),
      amount: formatAmount(lineTotal({ unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva })),
      unit: l.qtyMilli === 1000 ? null : `${formatQuantity(l.qtyMilli)} × ${formatAmount(l.unitPrice)}`,
    })),
  );
  /** For A: Neto gravado, then one line per IVA rate, then exento / no gravado when present. */
  protected readonly breakdown = computed(() => {
    const t = this.totals();
    const rows = [
      { label: tr('Neto gravado'), amount: t.neto },
      ...t.alicuotas.map((a) => ({ label: tr('IVA {0}', IVA_RATES.find((r) => r.id === a.ivaId)?.label ?? ''), amount: a.importe })),
    ];
    if (t.exento) rows.push({ label: tr('Exento'), amount: t.exento });
    if (t.noGravado) rows.push({ label: tr('No gravado'), amount: t.noGravado });
    return rows;
  });

  protected readonly formatArs = formatArs;

  constructor() {
    // The letter is stamped again when the client changes it (B → A), unless motion is reduced.
    let shown: Letter | null = null;
    afterRenderEffect(() => {
      const letter = this.letter();
      const mark = this.letterMark()?.nativeElement;
      const reduce = typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (shown !== null && shown !== letter && !reduce) {
        mark?.animate?.([{ scale: 1.6, opacity: 0 }, { scale: 1, opacity: 1 }], {
          duration: 260,
          easing: 'cubic-bezier(0.2, 0.9, 0.3, 1.2)',
        });
      }
      shown = letter;
    });
  }

  /** F10: the first quantity, or the ticket itself when it is empty. */
  focusLines(): void {
    const root = this.host.nativeElement;
    (root.querySelector<HTMLElement>('input.qty') ?? root.querySelector<HTMLElement>('.paper'))?.focus();
  }

  protected commitQty(index: number, input: HTMLInputElement): void {
    const current = this.lines()[index];
    if (!current) return;
    const qtyMilli = parseQuantity(input.value);
    if (qtyMilli === null || qtyMilli === current.qtyMilli) {
      input.value = formatQuantity(current.qtyMilli);
      return;
    }
    if (!this.emitQty(index, qtyMilli)) return;
    if (qtyMilli <= 0) this.refocusAfterRemoval(index);
  }

  /** Emits unless this exact value was already emitted for this line and the lines have not changed since. */
  private emitQty(index: number, qtyMilli: number): boolean {
    const lines = this.lines();
    const key = lineKey(lines[index], index);
    const last = this.lastEmitted;
    if (last && last.lines === lines && last.key === key && last.qtyMilli === qtyMilli) return false;
    this.lastEmitted = { lines, key, qtyMilli };
    this.qtyChange.emit({ index, qtyMilli });
    return true;
  }

  /** ↑/↓ step the quantity by one unit (never below 1: typing 0 removes the line). */
  protected onQtyKeydown(e: KeyboardEvent, index: number, input: HTMLInputElement): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!e.isComposing && e.keyCode !== 229) this.commitQty(index, input);
      return;
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const current = this.lines()[index];
    if (!current) return;
    const next = e.key === 'ArrowUp' ? current.qtyMilli + 1000 : current.qtyMilli - 1000;
    if (next >= 1000) this.emitQty(index, next);
  }

  protected remove(index: number): void {
    this.removeLine.emit(index);
    this.refocusAfterRemoval(index);
  }

  /** Keeps keyboard focus on the ticket: the line that took the removed one's place, or the paper. */
  private refocusAfterRemoval(index: number): void {
    afterNextRender(
      () => {
        const buttons = this.host.nativeElement.querySelectorAll<HTMLElement>('button.remove');
        (buttons[Math.min(index, buttons.length - 1)] ?? this.host.nativeElement.querySelector<HTMLElement>('.paper'))?.focus();
      },
      { injector: this.injector },
    );
  }
}
