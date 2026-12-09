import { tr } from '../../core/i18n/tr';
import { IVA_RATES, type IvaTreatment } from '../../domain/afip-codes';

/** Value of the IVA <select>: the AFIP rate id, or "exento" / "no_gravado". */
export const IVA_OPTIONS: readonly string[] = [...IVA_RATES.map((r) => String(r.id)), 'exento', 'no_gravado'];

/** "IVA 21 %", "Exento" or "No gravado", in the current language. */
export function ivaOptionLabel(value: string): string {
  if (value === 'exento') return tr('Exento');
  if (value === 'no_gravado') return tr('No gravado');
  return tr('IVA {0}', IVA_RATES.find((r) => String(r.id) === value)?.label ?? '');
}

export function ivaToOption(iva: IvaTreatment): string {
  return iva.kind === 'gravado' ? String(iva.ivaId) : iva.kind;
}

export function ivaFromOption(value: string): IvaTreatment {
  if (value === 'exento') return { kind: 'exento' };
  if (value === 'no_gravado') return { kind: 'no_gravado' };
  const rate = IVA_RATES.find((r) => String(r.id) === value);
  if (!rate) throw new Error(tr('IVA desconocido: {0}', value));
  return { kind: 'gravado', ivaId: rate.id };
}

export function ivaLabel(iva: IvaTreatment): string {
  return ivaOptionLabel(ivaToOption(iva));
}
