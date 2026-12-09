import { isUuid, normalizeSearch, searchClauses } from '../convert';
import type { DatabaseLike } from '../database';
import type { Client, ClientInput } from '../models';

interface ClientRow {
  id: string;
  doc_tipo: number;
  doc_nro: string;
  razon_social: string;
  condicion_iva_receptor_id: number;
  domicilio: string | null;
  email: string | null;
  is_default: boolean;
}

const COLUMNS = 'id, doc_tipo, doc_nro, razon_social, condicion_iva_receptor_id, domicilio, email, is_default';
const DOC_TIPO_SIN_IDENTIFICAR = 99;

function toClient(r: ClientRow): Client {
  return {
    id: r.id,
    docTipo: r.doc_tipo,
    docNro: r.doc_nro,
    razonSocial: r.razon_social,
    condicionIvaReceptorId: r.condicion_iva_receptor_id,
    domicilio: r.domicilio,
    email: r.email,
    isDefault: r.is_default,
  };
}

/** The stored `search` column: name and document number, lowercase and without diacritics. */
export function clientSearchText(c: Pick<Client, 'razonSocial' | 'docNro'>): string {
  return normalizeSearch(`${c.razonSocial} ${c.docNro}`);
}

export class ClientRepo {
  constructor(private readonly db: DatabaseLike) {}

  /** Clients whose name or document number contain every word of `q` (accent- and case-insensitive). */
  async search(q: string, limit = 50): Promise<Client[]> {
    const params: unknown[] = [];
    const where = searchClauses(q, params);
    params.push(limit);
    const rows = await this.db.query<ClientRow>(
      `select ${COLUMNS} from client ${where.length ? `where ${where.join(' and ')}` : ''}
        order by is_default desc, razon_social limit $${params.length}`,
      params,
    );
    return rows.map(toClient);
  }

  async list(): Promise<Client[]> {
    const rows = await this.db.query<ClientRow>(`select ${COLUMNS} from client order by is_default desc, razon_social`);
    return rows.map(toClient);
  }

  async get(id: string): Promise<Client | null> {
    if (!isUuid(id)) return null;
    const [r] = await this.db.query<ClientRow>(`select ${COLUMNS} from client where id = $1`, [id]);
    return r ? toClient(r) : null;
  }

  async defaultClient(): Promise<Client | null> {
    const [r] = await this.db.query<ClientRow>(`select ${COLUMNS} from client where is_default limit 1`);
    return r ? toClient(r) : null;
  }

  /**
   * Inserts or updates by id; without an id, an identified client (docTipo ≠ 99) with the same
   * document is updated instead of duplicated. isDefault: true takes the default from any other client.
   */
  async upsert(c: ClientInput): Promise<Client> {
    const params: unknown[] = [
      c.docTipo, c.docNro, c.razonSocial, c.condicionIvaReceptorId, c.domicilio, c.email,
      c.isDefault ?? null, clientSearchText(c),
    ];
    let idExpr = 'gen_random_uuid()';
    let conflict = '';
    if (c.id !== undefined) {
      params.push(c.id);
      idExpr = `$${params.length}::uuid`;
      conflict = 'on conflict (id)';
    } else if (c.docTipo !== DOC_TIPO_SIN_IDENTIFICAR) {
      conflict = `on conflict (doc_tipo, doc_nro) where doc_tipo <> ${DOC_TIPO_SIN_IDENTIFICAR}`;
    }
    const update = `do update set
      doc_tipo = excluded.doc_tipo, doc_nro = excluded.doc_nro, razon_social = excluded.razon_social,
      condicion_iva_receptor_id = excluded.condicion_iva_receptor_id, domicilio = excluded.domicilio,
      email = excluded.email, is_default = coalesce($7::boolean, client.is_default),
      search = excluded.search, updated_at = now()`;
    return this.db.save(async (tx) => {
      if (c.isDefault) {
        await tx.query(
          'update client set is_default = false, updated_at = now() where is_default and id is distinct from $1::uuid',
          [c.id ?? null],
        );
      }
      const [row] = await tx.query<ClientRow>(
        `insert into client (id, doc_tipo, doc_nro, razon_social, condicion_iva_receptor_id, domicilio, email, is_default, search)
         values (${idExpr}, $1, $2, $3, $4, $5, $6, coalesce($7::boolean, false), $8)
         ${conflict ? `${conflict} ${update}` : ''}
         returning ${COLUMNS}`,
        params,
      );
      return toClient(row);
    });
  }
}
