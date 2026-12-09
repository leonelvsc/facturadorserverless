import {
  type IvaKind,
  centsToNumeric,
  isUuid,
  ivaFromColumns,
  ivaToColumns,
  normalizeSearch,
  numericToCents,
  searchClauses,
} from '../convert';
import type { DatabaseLike } from '../database';
import type { Product, ProductInput } from '../models';

interface ProductRow {
  id: string;
  code: string;
  barcode: string | null;
  description: string;
  price: string;
  iva_kind: IvaKind;
  iva_id: number | null;
  category: string | null;
  tile_slot: number | null;
  active: boolean;
}

const COLUMNS = 'id, code, barcode, description, price, iva_kind, iva_id, category, tile_slot, active';

function toProduct(r: ProductRow): Product {
  return {
    id: r.id,
    code: r.code,
    barcode: r.barcode,
    description: r.description,
    price: numericToCents(r.price),
    iva: ivaFromColumns(r.iva_kind, r.iva_id),
    category: r.category,
    tileSlot: r.tile_slot,
    active: r.active,
  };
}

/** The stored `search` column: code, barcode and description, lowercase and without diacritics. */
export function productSearchText(p: Pick<Product, 'code' | 'barcode' | 'description'>): string {
  return normalizeSearch(`${p.code} ${p.barcode ?? ''} ${p.description}`);
}

export class ProductRepo {
  constructor(private readonly db: DatabaseLike) {}

  /** Active products whose code, barcode or description contain every word of `q`; exact code/barcode first. */
  async search(q: string, limit = 50): Promise<Product[]> {
    const params: unknown[] = [q.trim()];
    const where = ['active', ...searchClauses(q, params)];
    params.push(limit);
    const rows = await this.db.query<ProductRow>(
      `select ${COLUMNS} from product where ${where.join(' and ')}
        order by (code = $1 or barcode = $1) desc, description limit $${params.length}`,
      params,
    );
    return rows.map(toProduct);
  }

  async list(opts: { includeInactive?: boolean } = {}): Promise<Product[]> {
    const rows = await this.db.query<ProductRow>(
      `select ${COLUMNS} from product ${opts.includeInactive ? '' : 'where active'} order by description`,
    );
    return rows.map(toProduct);
  }

  async get(id: string): Promise<Product | null> {
    if (!isUuid(id)) return null;
    const [r] = await this.db.query<ProductRow>(`select ${COLUMNS} from product where id = $1`, [id]);
    return r ? toProduct(r) : null;
  }

  /**
   * Inserts or updates by id, or by code when there is no id. A tile slot taken by another
   * product moves to this one.
   */
  async upsert(p: ProductInput): Promise<Product> {
    const iva = ivaToColumns(p.iva);
    const keepTile = p.tileSlot === undefined;
    const params: unknown[] = [
      p.code, p.barcode, p.description, centsToNumeric(p.price), iva.kind, iva.id, p.category,
      p.tileSlot ?? null, keepTile, p.active ?? null, productSearchText(p),
    ];
    let idExpr = 'gen_random_uuid()';
    if (p.id !== undefined) {
      params.push(p.id);
      idExpr = `$${params.length}::uuid`;
    }
    return this.db.save(async (tx) => {
      if (p.tileSlot != null) {
        await tx.query('update product set tile_slot = null, updated_at = now() where tile_slot = $1 and code <> $2', [p.tileSlot, p.code]);
      }
      const [row] = await tx.query<ProductRow>(
        `insert into product (id, code, barcode, description, price, iva_kind, iva_id, category, tile_slot, active, search)
         values (${idExpr}, $1, $2, $3, $4::numeric, $5, $6::smallint, $7, $8::smallint, coalesce($10::boolean, true), $11)
         on conflict (${p.id !== undefined ? 'id' : 'code'}) do update set
           code = excluded.code, barcode = excluded.barcode, description = excluded.description, price = excluded.price,
           iva_kind = excluded.iva_kind, iva_id = excluded.iva_id, category = excluded.category,
           tile_slot = case when $9::boolean then product.tile_slot else excluded.tile_slot end,
           active = coalesce($10::boolean, product.active),
           search = excluded.search, updated_at = now()
         returning ${COLUMNS}`,
        params,
      );
      return toProduct(row);
    });
  }

  /** Soft delete: the product disappears from search, lists and tiles, but old sales keep pointing at it. */
  async remove(id: string): Promise<void> {
    await this.db.save((tx) =>
      tx.query('update product set active = false, tile_slot = null, updated_at = now() where id = $1', [id]),
    );
  }

  async tiles(): Promise<Product[]> {
    const rows = await this.db.query<ProductRow>(
      `select ${COLUMNS} from product where active and tile_slot is not null order by tile_slot`,
    );
    return rows.map(toProduct);
  }

  /** Puts the product on a tile (taking it from any other product), or clears its tile with null. */
  async assignTile(id: string, slot: number | null): Promise<void> {
    await this.db.save(async (tx) => {
      if (slot !== null) {
        await tx.query('update product set tile_slot = null, updated_at = now() where tile_slot = $1 and id <> $2', [slot, id]);
      }
      const updated = await tx.query('update product set tile_slot = $2, updated_at = now() where id = $1 and active returning id', [id, slot]);
      if (updated.length === 0) throw new Error(`No active product ${id}`);
    });
  }
}
