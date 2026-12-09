import type { IvaId, IvaTreatment } from '../domain/afip-codes';
import type { Cents } from '../domain/money';

/** Conversions between TS values and Postgres columns, shared by the repositories. */

export type IvaKind = IvaTreatment['kind'];

function toFixedPoint(n: number, scale: number, digits: number, what: string): string {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${what} must be an integer, got ${n}`);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}${Math.floor(abs / scale)}.${String(abs % scale).padStart(digits, '0')}`;
}

/** 4177686 → "41776.86" for a numeric(14,2) parameter (integer math, no float rounding). */
export function centsToNumeric(c: Cents): string {
  return toFixedPoint(c, 100, 2, 'Money in cents');
}

/** numeric(14,2) as returned by PGlite ("41776.86") → 4177686. */
export function numericToCents(v: string | number): Cents {
  return Math.round(Number(v) * 100);
}

/** 1500 → "1.500" for a numeric(12,3) parameter. */
export function qtyToNumeric(qtyMilli: number): string {
  return toFixedPoint(qtyMilli, 1000, 3, 'Quantity in milli-units');
}

export function numericToQty(v: string | number): number {
  return Math.round(Number(v) * 1000);
}

export function ivaToColumns(iva: IvaTreatment): { kind: IvaKind; id: IvaId | null } {
  return iva.kind === 'gravado' ? { kind: 'gravado', id: iva.ivaId } : { kind: iva.kind, id: null };
}

export function ivaFromColumns(kind: IvaKind, id: number | null): IvaTreatment {
  if (kind !== 'gravado') return { kind };
  if (id == null) throw new Error('A gravado row has no iva_id');
  return { kind, ivaId: id as IvaId };
}

/** Lowercase, diacritics removed (NFD minus combining marks), whitespace collapsed. */
export function normalizeSearch(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The normalized words of a search query; every one must match. */
export function searchTerms(q: string): string[] {
  return normalizeSearch(q).split(' ').filter(Boolean).slice(0, 8);
}

/** "%<term>%" for `LIKE ... ESCAPE '\'`, with \, % and _ from user input taken literally. */
export function likeContains(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * `search like $1 escape '\' and search like $2 ...` for every term, numbering parameters
 * after the ones already in `params` (which it extends).
 */
export function searchClauses(q: string, params: unknown[]): string[] {
  return searchTerms(q).map((t) => {
    params.push(likeContains(t));
    return `search like $${params.length} escape '\\'`;
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A JSON object (not null, not an array) as a record to read fields from, or null for anything else. */
export function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function isUuid(s: string): boolean {
  return UUID.test(s);
}

/** A count, seq or index as JSON carries it: a safe integer, 0 or more. */
export function isCount(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

/** timestamptz (a Date from PGlite) → ISO 8601. */
export function toIsoTimestamp(v: Date | string): string {
  return new Date(v).toISOString();
}

/** Accepts yyyy-mm-dd or AFIP's yyyymmdd and returns yyyy-mm-dd. */
export function toIsoDate(s: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`;
  throw new RangeError(`Not a date (yyyy-mm-dd or yyyymmdd): ${s}`);
}

/** JSON text for a `$n::text::jsonb` parameter (so strings are never mistaken for JSON). */
export function jsonParam(v: unknown): string {
  return JSON.stringify(v ?? null);
}
