import { lineTotal } from '../../domain/invoice-rules';
import {
  type IvaKind,
  centsToNumeric,
  isUuid,
  ivaFromColumns,
  ivaToColumns,
  jsonParam,
  numericToCents,
  numericToQty,
  qtyToNumeric,
  toIsoTimestamp,
} from '../convert';
import type { DatabaseLike, Tx } from '../database';
import type { Client, Sale, SaleLine, SaleStatus } from '../models';

interface SaleRow {
  id: string;
  status: SaleStatus;
  client_id: string | null;
  client_snapshot: Client | null;
  payment_method: string | null;
  total: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SaleLineRow {
  sale_id: string;
  product_id: string | null;
  code: string;
  description: string;
  qty: string;
  unit_price: string;
  iva_kind: IvaKind;
  iva_id: number | null;
}

const SALE_COLUMNS = 'id, status, client_id, client_snapshot, payment_method, total, created_at, updated_at';
const LINE_COLUMNS = 'sale_id, product_id, code, description, qty, unit_price, iva_kind, iva_id';
const EDITABLE: readonly SaleStatus[] = ['open', 'quote'];

/** The sale is invoiced or cancelled (or does not exist), so its lines and client can no longer change. */
export class SaleNotEditableError extends Error {
  constructor(
    readonly saleId: string,
    readonly status: SaleStatus | null,
  ) {
    super(status ? `Sale ${saleId} is ${status} and can no longer be edited` : `Sale ${saleId} does not exist`);
    this.name = 'SaleNotEditableError';
  }
}

function toLine(r: SaleLineRow): SaleLine {
  return {
    productId: r.product_id,
    code: r.code,
    description: r.description,
    qtyMilli: numericToQty(r.qty),
    unitPrice: numericToCents(r.unit_price),
    iva: ivaFromColumns(r.iva_kind, r.iva_id),
  };
}

function toSale(r: SaleRow, lines: SaleLine[]): Sale {
  return {
    id: r.id,
    status: r.status,
    clientId: r.client_id,
    client: r.client_snapshot,
    paymentMethod: r.payment_method,
    lines,
    total: numericToCents(r.total),
    createdAt: toIsoTimestamp(r.created_at),
    updatedAt: toIsoTimestamp(r.updated_at),
  };
}

export class SaleRepo {
  constructor(private readonly db: DatabaseLike) {}

  async create(): Promise<Sale> {
    const [row] = await this.db.save((tx) => tx.query<SaleRow>(`insert into sale default values returning ${SALE_COLUMNS}`));
    return toSale(row, []);
  }

  async get(id: string): Promise<Sale | null> {
    if (!isUuid(id)) return null;
    const [row] = await this.db.query<SaleRow>(`select ${SALE_COLUMNS} from sale where id = $1`, [id]);
    if (!row) return null;
    const lines = await this.db.query<SaleLineRow>(`select ${LINE_COLUMNS} from sale_line where sale_id = $1 order by position`, [id]);
    return toSale(row, lines.map(toLine));
  }

  /**
   * Saves the client (with a snapshot) and replaces every line of an open sale or quote. The
   * total is recomputed from the lines. Status and payment method are left alone.
   */
  async saveDraft(sale: Sale): Promise<Sale> {
    const clientId = sale.client ? sale.client.id : sale.clientId;
    const total = sale.lines.reduce((sum, l) => sum + lineTotal({ unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva }), 0);
    return this.db.save(async (tx) => {
      const [row] = await tx.query<SaleRow>(
        `update sale set client_id = $2, client_snapshot = $3::text::jsonb, total = $4::numeric, updated_at = now()
          where id = $1 and status = any($5::text[])
          returning ${SALE_COLUMNS}`,
        [sale.id, clientId, jsonParam(sale.client), centsToNumeric(total), EDITABLE],
      );
      if (!row) throw await this.notEditable(tx, sale.id);
      await tx.query('delete from sale_line where sale_id = $1', [sale.id]);
      if (sale.lines.length > 0) {
        const params: unknown[] = [sale.id];
        const values = sale.lines.map((l, i) => {
          const iva = ivaToColumns(l.iva);
          params.push(i, l.productId, l.code, l.description, qtyToNumeric(l.qtyMilli), centsToNumeric(l.unitPrice), iva.kind, iva.id);
          const n = params.length;
          return `($1::uuid, $${n - 7}::int, $${n - 6}::uuid, $${n - 5}, $${n - 4}, $${n - 3}::numeric, $${n - 2}::numeric, $${n - 1}, $${n}::smallint)`;
        });
        await tx.query(
          `insert into sale_line (sale_id, position, product_id, code, description, qty, unit_price, iva_kind, iva_id)
           values ${values.join(', ')}`,
          params,
        );
      }
      return toSale(row, sale.lines.map((l) => ({ ...l })));
    });
  }

  /** Sales in any of the given statuses, most recently updated first. */
  async list(statuses: SaleStatus[]): Promise<Sale[]> {
    const rows = await this.db.query<SaleRow>(
      `select ${SALE_COLUMNS} from sale where status = any($1::text[]) order by updated_at desc, created_at desc`,
      [statuses],
    );
    if (rows.length === 0) return [];
    const lineRows = await this.db.query<SaleLineRow>(
      `select ${LINE_COLUMNS} from sale_line where sale_id = any($1::uuid[]) order by sale_id, position`,
      [rows.map((r) => r.id)],
    );
    const bySale = new Map<string, SaleLine[]>();
    for (const l of lineRows) {
      const list = bySale.get(l.sale_id) ?? [];
      list.push(toLine(l));
      bySale.set(l.sale_id, list);
    }
    return rows.map((r) => toSale(r, bySale.get(r.id) ?? []));
  }

  /** Changes the status; an invoiced sale stays invoiced. */
  async setStatus(id: string, status: SaleStatus): Promise<void> {
    await this.db.save(async (tx) => {
      const updated = await tx.query(
        `update sale set status = $2, updated_at = now()
          where id = $1 and (status <> 'invoiced' or $2 = 'invoiced') returning id`,
        [id, status],
      );
      if (updated.length === 0) throw await this.notEditable(tx, id);
    });
  }

  async setPayment(id: string, method: string | null): Promise<void> {
    await this.db.save(async (tx) => {
      const updated = await tx.query('update sale set payment_method = $2, updated_at = now() where id = $1 returning id', [id, method]);
      if (updated.length === 0) throw new SaleNotEditableError(id, null);
    });
  }

  private async notEditable(tx: Tx, id: string): Promise<SaleNotEditableError> {
    const [r] = await tx.query<{ status: SaleStatus }>('select status from sale where id = $1', [id]);
    return new SaleNotEditableError(id, r?.status ?? null);
  }
}
