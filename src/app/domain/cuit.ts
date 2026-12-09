const WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];

/** Check digit for the first 10 digits, or null when the input is malformed or the digit would be 10. */
export function cuitCheckDigit(first10: string): number | null {
  if (!/^\d{10}$/.test(first10)) return null;
  const sum = WEIGHTS.reduce((acc, w, i) => acc + w * Number(first10[i]), 0);
  const d = 11 - (sum % 11);
  if (d === 10) return null;
  return d === 11 ? 0 : d;
}

export function normalizeCuit(s: string): string {
  return s.replace(/\D/g, '');
}

export function isValidCuit(s: string): boolean {
  const n = normalizeCuit(s);
  return n.length === 11 && cuitCheckDigit(n.slice(0, 10)) === Number(n[10]);
}

/** "30-71234567-1" */
export function formatCuit(s: string): string {
  const n = normalizeCuit(s);
  if (n.length !== 11) return s;
  return `${n.slice(0, 2)}-${n.slice(2, 10)}-${n.slice(10)}`;
}
