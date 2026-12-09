import type { Letter } from './invoice-rules';
import type { Cents } from './money';

/** Key of `byPayment` for invoices whose sale has no payment method. */
export const NO_PAYMENT_KEY = 'sin_medio';
/** Key of `byPayment` (the payment method id) for efectivo, the cash that stays in the till. */
export const EFECTIVO_KEY = 'efectivo';

export interface CajaLine {
  kind: 'factura' | 'nc';
  letter: Letter;
  total: Cents;
  paymentMethod: string | null;
}

export interface CajaTotals {
  /** Authorized comprobantes, credit notes included. */
  count: number;
  /** Facturas minus credit notes. */
  total: Cents;
  /** Sum of the credit notes (positive). */
  creditNotes: Cents;
  byLetter: Record<Letter, Cents>;
  /** By payment method id; `NO_PAYMENT_KEY` when there is none. Every method seen appears, even at 0. */
  byPayment: Record<string, Cents>;
}

/** A credit note subtracts from the total, its letter and the payment method of the sale it cancels. */
export function cajaTotals(lines: readonly CajaLine[]): CajaTotals {
  const out: CajaTotals = { count: 0, total: 0, creditNotes: 0, byLetter: { A: 0, B: 0, C: 0 }, byPayment: {} };
  for (const l of lines) {
    const amount = l.kind === 'nc' ? -l.total : l.total;
    const method = l.paymentMethod || NO_PAYMENT_KEY;
    out.count++;
    out.total += amount;
    out.byLetter[l.letter] += amount;
    out.byPayment[method] = (out.byPayment[method] ?? 0) + amount;
    if (l.kind === 'nc') out.creditNotes += l.total;
  }
  return out;
}

export interface Efectivo {
  inicial: Cents;
  caja: Cents;
  enCaja: Cents;
}

export function efectivoOf(inicial: Cents, totals: CajaTotals): Efectivo {
  const caja = totals.byPayment[EFECTIVO_KEY] ?? 0;
  return { inicial, caja, enCaja: inicial + caja };
}

/** The most that can be taken out of the till: nothing when it is negative. */
export function maxRetiro(enCaja: Cents): Cents {
  return Math.max(0, enCaja);
}
