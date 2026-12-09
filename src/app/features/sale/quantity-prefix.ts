/** A quantity typed the es-AR way: "2", "1,5" or "0.250" (up to 3 decimals). */
const QTY = /^(\d{1,6})(?:[.,](\d{1,3}))?$/;
/** "3*yerba", "1,5*" or "2 * 7790001": a quantity, a star, then the search. */
const PREFIX = /^(\d{1,6}(?:[.,]\d{1,3})?)\s*\*\s*(.*)$/s;

/** "1,5" → 1500 milli-units; null when it is not a quantity. */
export function parseQuantity(input: string): number | null {
  const m = QTY.exec(input.trim());
  if (!m) return null;
  return Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
}

/** 1500 → "1,5", 2000 → "2". */
export function formatQuantity(qtyMilli: number): string {
  const whole = Math.trunc(qtyMilli / 1000);
  const frac = Math.abs(qtyMilli % 1000);
  return frac === 0 ? String(whole) : `${whole},${String(frac).padStart(3, '0').replace(/0+$/, '')}`;
}

/**
 * Splits the old-ERP quantity prefix off a search: `3*yerba` → 3 units of "yerba".
 * Without a valid prefix the quantity is 1 and the whole (trimmed) input is the query.
 * A `0*` prefix yields 0 so the caller can refuse it.
 */
export function parseQuantityPrefix(input: string): { qtyMilli: number; query: string } {
  const trimmed = input.trim();
  const m = PREFIX.exec(trimmed);
  if (!m) return { qtyMilli: 1000, query: trimmed };
  return { qtyMilli: parseQuantity(m[1]) ?? 1000, query: m[2].trim() };
}
