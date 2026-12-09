import { CBTE_TIPO, IVA_RATES, type IvaId, type IvaTreatment } from './afip-codes';
import type { Cents } from './money';

export type EmitterCondition = 'RI' | 'MONO' | 'EXENTO';
export type Letter = 'A' | 'B' | 'C';

/** 10.000.000 ARS in cents (to be verified against the current RG). */
export const CONSUMIDOR_FINAL_ID_THRESHOLD: Cents = 1_000_000_000;

const RECEIVERS_FOR_A = [1, 6, 13, 16];

export function invoiceLetter(emitter: EmitterCondition, receiverCondId: number): Letter {
  if (emitter !== 'RI') return 'C';
  return RECEIVERS_FOR_A.includes(receiverCondId) ? 'A' : 'B';
}

export function cbteTipo(letter: Letter, kind: 'factura' | 'nc'): number {
  return CBTE_TIPO[letter][kind];
}

export interface PricedLine {
  unitPriceCents: Cents;
  qtyMilli: number;
  iva: IvaTreatment;
}

export function lineTotal(l: PricedLine): Cents {
  return Math.round((l.unitPriceCents * l.qtyMilli) / 1000);
}

export interface InvoiceTotals {
  total: Cents;
  neto: Cents;
  iva: Cents;
  exento: Cents;
  noGravado: Cents;
  alicuotas: { ivaId: IvaId; base: Cents; importe: Cents }[];
}

export function computeInvoiceTotals(lines: PricedLine[], letter: Letter): InvoiceTotals {
  let exento = 0;
  let noGravado = 0;
  const byRate = new Map<IvaId, number>();
  for (const l of lines) {
    const t = lineTotal(l);
    if (l.iva.kind === 'exento') exento += t;
    else if (l.iva.kind === 'no_gravado') noGravado += t;
    else byRate.set(l.iva.ivaId, (byRate.get(l.iva.ivaId) ?? 0) + t);
  }
  let gravado = 0;
  for (const s of byRate.values()) gravado += s;
  const total = gravado + exento + noGravado;

  // Ruling 18: a C comprobante carries its whole amount in ImpNeto; ImpTotConc, ImpOpEx and ImpIVA go as 0 and
  // there is no Iva array. Exento and no gravado lines are not broken out (the C PDF and ticket show only the total).
  if (letter === 'C') {
    return { total, neto: total, iva: 0, exento: 0, noGravado: 0, alicuotas: [] };
  }

  const alicuotas = [...byRate.entries()]
    .sort(([a], [b]) => a - b)
    .map(([ivaId, sumFinal]) => {
      const bp = IVA_RATES.find((r) => r.id === ivaId)!.bp;
      const base = Math.round((sumFinal * 10000) / (10000 + bp));
      return { ivaId, base, importe: sumFinal - base };
    });
  const neto = alicuotas.reduce((a, x) => a + x.base, 0);
  const iva = alicuotas.reduce((a, x) => a + x.importe, 0);
  return { total, neto, iva, exento, noGravado, alicuotas };
}

/** Consumidor final (5) must identify itself at or above the threshold. */
export function requiresReceiverId(total: Cents, receiverCondId: number): boolean {
  return receiverCondId === 5 && total >= CONSUMIDOR_FINAL_ID_THRESHOLD;
}
