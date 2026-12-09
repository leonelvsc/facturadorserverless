import { tr } from '../../core/i18n/tr';
import type { IvaId, IvaTreatment } from '../../domain/afip-codes';
import { parseArs } from '../../domain/money';
import type { Product } from '../../data/models';

export type ImportedProduct = Omit<Product, 'id' | 'active' | 'tileSlot'>;
export interface CsvError {
  /** 1-based, the header is line 1. */
  line: number;
  message: string;
}

const HEADER = ['codigo', 'descripcion', 'precio', 'iva'];

const RATE: Record<string, IvaId> = { '21': 5, '10,5': 4, '10.5': 4, '27': 6, '5': 8, '2,5': 9, '2.5': 9, '0': 3 };

function parseIva(raw: string): IvaTreatment | null {
  const v = raw.trim().toLowerCase().replace(/\s*%$/, '');
  if (v === 'exento') return { kind: 'exento' };
  if (v === 'no_gravado') return { kind: 'no_gravado' };
  const id = Object.hasOwn(RATE, v) ? RATE[v] : undefined;
  return id === undefined ? null : { kind: 'gravado', ivaId: id };
}

/** Splits one line on `sep`, honouring "double quoted" fields (a doubled quote is a literal quote). */
function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/**
 * Products CSV: header `codigo,descripcion,precio,iva` (`,` or `;` as separator), price as typed in Argentina
 * ("4.850,00"), iva one of 21, 10,5, 27, 5, 2,5, 0, exento, no_gravado. Bad rows are reported, never half-imported.
 */
export function parseProductsCsv(text: string): { rows: ImportedProduct[]; errors: CsvError[] } {
  const lines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  const headerError = {
    rows: [],
    errors: [{ line: 1, message: tr('La primera fila debe ser: codigo,descripcion,precio,iva (separadas por coma o punto y coma).') }],
  };
  const sep = [',', ';'].find((s) => splitLine(lines[0] ?? '', s).map((c) => c.toLowerCase()).join(',') === HEADER.join(','));
  if (!sep) return headerError;

  const rows: ImportedProduct[] = [];
  const errors: CsvError[] = [];
  lines.forEach((raw, idx) => {
    const line = idx + 1;
    if (idx === 0 || raw.trim() === '') return;
    const cols = splitLine(raw, sep);
    if (cols.length !== HEADER.length) {
      errors.push({ line, message: tr('Se esperaban 4 columnas y hay {0}. Si el IVA lleva coma (10,5), escribilo entre comillas.', cols.length) });
      return;
    }
    const [code, description, priceRaw, ivaRaw] = cols;
    const before = errors.length;
    if (!code) errors.push({ line, message: tr('Falta el código.') });
    if (!description) errors.push({ line, message: tr('Falta la descripción.') });
    const price = parseArs(priceRaw);
    if (price === null) errors.push({ line, message: tr('El precio "{0}" no es válido.', priceRaw) });
    const iva = parseIva(ivaRaw);
    if (!iva) errors.push({ line, message: tr('El IVA "{0}" no es válido. Usá 21, 10,5, 27, 5, 2,5, 0, exento o no_gravado.', ivaRaw) });
    if (errors.length === before && price !== null && iva) {
      rows.push({ code, barcode: null, description, price, iva, category: null });
    }
  });
  return { rows, errors };
}
