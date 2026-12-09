import { tr } from '../../core/i18n/tr';
import { type CajaLine, type CajaTotals, type Efectivo, cajaTotals, efectivoOf, maxRetiro } from '../../domain/caja';
import type { Letter } from '../../domain/invoice-rules';
import { type Cents, formatArs } from '../../domain/money';
import { centsToNumeric, numericToCents, toIsoTimestamp } from '../convert';
import type { DatabaseLike, Tx } from '../database';
import type { Cierre, CompanyEnvironment } from '../models';

export interface OpenCaja {
  environment: CompanyEnvironment;
  /** The number its cierre will get. */
  numero: number;
  /** The previous cierre's closedAt. */
  since: string | null;
  firstInvoiceAt: string | null;
  totals: CajaTotals;
  efectivo: Efectivo;
}

/** The efectivo taken out is negative or more than the till holds. */
export class RetiroError extends Error {
  constructor(readonly max: Cents) {
    super(tr('El efectivo retirado tiene que estar entre $ 0,00 y {0}.', formatArs(max)));
    this.name = 'RetiroError';
  }
}

/** The caja the dialog showed was closed since (another tab, a double confirmation): nothing was saved. */
export class CajaYaCerradaError extends Error {
  constructor(readonly numero: number) {
    super(
      tr('Esta caja ya se cerró (cierre nº {0}), quizás en otra pestaña. Revisá los totales y confirmá de nuevo.', numero),
    );
    this.name = 'CajaYaCerradaError';
  }
}

interface CierreRow {
  id: string;
  environment: CompanyEnvironment;
  numero: number;
  closed_at: Date | string;
  count: number;
  total: string;
  credit_notes: string;
  by_letter: Record<Letter, number | string>;
  by_payment: Record<string, number | string>;
  efectivo_inicial: string;
  efectivo_caja: string;
  efectivo_retirado: string;
  efectivo_final: string;
}

interface LineRow {
  id: string;
  kind: 'factura' | 'nc';
  letter: Letter;
  total: string;
  payment_method: string | null;
  created_at: Date | string;
}

const COLUMNS = `id, environment, numero, closed_at, count, total, credit_notes, by_letter, by_payment, efectivo_inicial,
  efectivo_caja, efectivo_retirado, efectivo_final`;

/** Own authorized invoices of the environment that no cierre has taken yet. */
const OPEN_LINES = `select i.id, i.kind, i.letter, i.total, s.payment_method, i.created_at
  from invoice i left join sale s on s.id = i.sale_id
 where i.synced_from is null and i.status = 'authorized' and i.cierre_id is null and i.environment = $1`;

/** jsonb holds pesos with 2 decimals, the unit of the numeric columns. */
function pesosJson(byKey: Record<string, Cents>): string {
  const entries = Object.entries(byKey).map(([k, v]) => `${JSON.stringify(k)}:${centsToNumeric(v)}`);
  return `{${entries.join(',')}}`;
}

function fromPesos<K extends string>(byKey: Record<K, number | string>): Record<K, Cents> {
  const out = {} as Record<K, Cents>;
  for (const k of Object.keys(byKey) as K[]) out[k] = numericToCents(byKey[k]);
  return out;
}

function toCierre(r: CierreRow): Cierre {
  return {
    id: r.id,
    environment: r.environment,
    numero: r.numero,
    closedAt: toIsoTimestamp(r.closed_at),
    totals: {
      count: r.count,
      total: numericToCents(r.total),
      creditNotes: numericToCents(r.credit_notes),
      byLetter: fromPesos(r.by_letter),
      byPayment: fromPesos(r.by_payment),
    },
    efectivoInicial: numericToCents(r.efectivo_inicial),
    efectivoCaja: numericToCents(r.efectivo_caja),
    efectivoRetirado: numericToCents(r.efectivo_retirado),
    efectivoFinal: numericToCents(r.efectivo_final),
  };
}

interface Reader {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

async function readCaja(db: Reader, environment: CompanyEnvironment) {
  const rows = await db.query<LineRow>(OPEN_LINES, [environment]);
  const lines: CajaLine[] = rows.map((r) => ({
    kind: r.kind,
    letter: r.letter,
    total: numericToCents(r.total),
    paymentMethod: r.payment_method,
  }));
  const [previous] = await db.query<CierreRow>(
    `select ${COLUMNS} from caja_cierre where environment = $1 order by numero desc limit 1`,
    [environment],
  );
  const totals = cajaTotals(lines);
  const inicial = previous ? numericToCents(previous.efectivo_final) : 0;
  const firstInvoiceAt = rows.length
    ? toIsoTimestamp(rows.reduce((min, r) => (new Date(r.created_at) < new Date(min) ? r.created_at : min), rows[0].created_at))
    : null;
  return {
    ids: rows.map((r) => r.id),
    totals,
    efectivo: efectivoOf(inicial, totals),
    numero: (previous?.numero ?? 0) + 1,
    since: previous ? toIsoTimestamp(previous.closed_at) : null,
    firstInvoiceAt,
  };
}

export class CajaRepo {
  constructor(private readonly db: DatabaseLike) {}

  async open(environment: CompanyEnvironment): Promise<OpenCaja> {
    const { numero, since, firstInvoiceAt, totals, efectivo } = await readCaja(this.db, environment);
    return { environment, numero, since, firstInvoiceAt, totals, efectivo };
  }

  /** Newest first. */
  async cierres(environment: CompanyEnvironment): Promise<Cierre[]> {
    const rows = await this.db.query<CierreRow>(
      `select ${COLUMNS} from caja_cierre where environment = $1 order by numero desc`,
      [environment],
    );
    return rows.map(toCierre);
  }

  async get(id: string): Promise<Cierre | null> {
    const [row] = await this.db.query<CierreRow>(`select ${COLUMNS} from caja_cierre where id = $1::uuid`, [id]);
    return row ? toCierre(row) : null;
  }

  /**
   * Stores the cierre of the open caja and marks exactly the invoices it counted, in one transaction. The efectivo
   * left in the till (`efectivoFinal`) starts the next caja of the environment. `expectedNumero` is the numero of the
   * caja the user saw (`OpenCaja.numero`): when that caja was closed since, nothing is saved (`CajaYaCerradaError`).
   */
  async close(environment: CompanyEnvironment, retirado: Cents, expectedNumero: number): Promise<Cierre> {
    return this.db.save(async (tx: Tx) => {
      const caja = await readCaja(tx, environment);
      if (caja.numero !== expectedNumero) throw new CajaYaCerradaError(expectedNumero);
      const max = maxRetiro(caja.efectivo.enCaja);
      if (!Number.isSafeInteger(retirado) || retirado < 0 || retirado > max) throw new RetiroError(max);
      const t = caja.totals;
      const [row] = await tx.query<CierreRow>(
        `insert into caja_cierre (id, environment, numero, count, total, credit_notes, by_letter, by_payment,
           efectivo_inicial, efectivo_caja, efectivo_retirado, efectivo_final)
         values (gen_random_uuid(), $1, $2, $3, $4::numeric, $5::numeric, $6::text::jsonb, $7::text::jsonb,
           $8::numeric, $9::numeric, $10::numeric, $11::numeric)
         returning ${COLUMNS}`,
        [
          environment, caja.numero, t.count, centsToNumeric(t.total), centsToNumeric(t.creditNotes), pesosJson(t.byLetter),
          pesosJson(t.byPayment), centsToNumeric(caja.efectivo.inicial), centsToNumeric(caja.efectivo.caja),
          centsToNumeric(retirado), centsToNumeric(caja.efectivo.enCaja - retirado),
        ],
      );
      if (caja.ids.length > 0) {
        await tx.query('update invoice set cierre_id = $1 where id = any($2::uuid[])', [row.id, caja.ids]);
      }
      return toCierre(row);
    });
  }
}
