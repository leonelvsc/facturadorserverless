import { tr } from '../core/i18n/tr';
/** Money is always integer cents. */
export type Cents = number;

const DIGITS = /^\d+$/;

const GROUPED = /^\d{1,3}(\.\d{3})+$/;
const LONE_DECIMAL = /^\d+\.\d{1,2}$/;

/** Integer part with "." as thousands grouping (exactly 3 digits per group), or null. */
function integerOf(s: string): string | null {
  if (DIGITS.test(s)) return s;
  return GROUPED.test(s) ? s.replace(/\./g, '') : null;
}

/**
 * Parses user input such as "4.850,00", "4850", "4850,5", "$ 4.850" or "4.85". Returns null on garbage.
 * "," is the decimal separator; "." groups thousands (3 digits) unless it is the only separator and is followed
 * by 1-2 digits at the end ("4.85" is $ 4,85, "4.850" is $ 4.850).
 */
export function parseArs(input: string): Cents | null {
  const s = input.replace(/\$/g, '').replace(/\s+/g, '');
  if (s === '') return null;
  const parts = s.split(',');
  if (parts.length > 2) return null;
  if (parts.length === 1 && LONE_DECIMAL.test(s)) {
    const [i, d] = s.split('.');
    return Number(i) * 100 + Number(d.padEnd(2, '0'));
  }
  const intPart = integerOf(parts[0]);
  const decPart = parts[1] ?? '';
  if (intPart === null || (decPart !== '' && !DIGITS.test(decPart)) || decPart.length > 2) return null;
  return Number(intPart) * 100 + Number(decPart.padEnd(2, '0'));
}

function groupThousands(n: string): string {
  return n.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/** "50.550,00" (es-AR grouping, hand-rolled so it never depends on Intl locale data). */
export function formatAmount(c: Cents): string {
  const sign = c < 0 ? '-' : '';
  const abs = Math.abs(Math.round(c));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${groupThousands(String(whole))},${frac}`;
}

/** "$ 50.550,00" */
export function formatArs(c: Cents): string {
  return `$ ${formatAmount(c)}`;
}

/** "50550.00": exactly 2 decimals and "." separator. */
export function toAfipAmount(c: Cents): string {
  const sign = c < 0 ? '-' : '';
  const abs = Math.abs(Math.round(c));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function fromAfipAmount(s: string): Cents {
  const cents = Math.round(Number(s) * 100);
  if (!Number.isFinite(cents)) throw new Error(tr('Importe de AFIP inválido: "{0}"', s));
  return cents;
}
