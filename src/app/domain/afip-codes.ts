import type { Source } from '../core/i18n/tr';

export type IvaId = 3 | 4 | 5 | 6 | 8 | 9;

/** bp = basis points (2100 = 21 %). */
export const IVA_RATES: readonly { id: IvaId; bp: number; label: string }[] = [
  { id: 3, bp: 0, label: '0 %' },
  { id: 4, bp: 1050, label: '10,5 %' },
  { id: 5, bp: 2100, label: '21 %' },
  { id: 6, bp: 2700, label: '27 %' },
  { id: 8, bp: 500, label: '5 %' },
  { id: 9, bp: 250, label: '2,5 %' },
];

export type IvaTreatment =
  | { kind: 'gravado'; ivaId: IvaId }
  | { kind: 'exento' }
  | { kind: 'no_gravado' };

/** AFIP's names, as invoices print them; on screen, tr() them. */
export const CONDICIONES_IVA_RECEPTOR: readonly { id: number; label: Source }[] = [
  { id: 1, label: 'IVA Responsable Inscripto' },
  { id: 4, label: 'IVA Sujeto Exento' },
  { id: 5, label: 'Consumidor Final' },
  { id: 6, label: 'Responsable Monotributo' },
  { id: 7, label: 'Sujeto No Categorizado' },
  { id: 8, label: 'Proveedor del Exterior' },
  { id: 9, label: 'Cliente del Exterior' },
  { id: 10, label: 'IVA Liberado – Ley N° 19.640' },
  { id: 13, label: 'Monotributista Social' },
  { id: 15, label: 'IVA No Alcanzado' },
  { id: 16, label: 'Monotributo Trabajador Independiente Promovido' },
];

export const CBTE_TIPO: Record<'A' | 'B' | 'C', { factura: number; nc: number }> = {
  A: { factura: 1, nc: 3 },
  B: { factura: 6, nc: 8 },
  C: { factura: 11, nc: 13 },
};

export const DOC_TIPO = { CUIT: 80, CUIL: 86, DNI: 96, SIN_IDENTIFICAR: 99 } as const;
