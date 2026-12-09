import type { AfipMessage } from '../../domain/afip/errors';
import type { InvoiceTotals, Letter } from '../../domain/invoice-rules';
import { centsToNumeric, isUuid, jsonParam, numericToCents, toIsoDate, toIsoTimestamp } from '../convert';
import type { DatabaseLike, Tx } from '../database';
import type { CompanyEnvironment, Invoice, InvoiceStatus, PendingInvoice } from '../models';

interface InvoiceRow {
  id: string;
  sale_id: string | null;
  kind: 'factura' | 'nc';
  letter: Letter;
  cbte_tipo: number;
  pto_vta: number;
  nro: number | null;
  cbte_fch: string;
  status: InvoiceStatus;
  environment: CompanyEnvironment;
  doc_tipo: number;
  doc_nro: string;
  condicion_iva_receptor_id: number;
  receiver_name: string;
  total: string;
  neto: string;
  iva: string;
  exento: string;
  no_gravado: string;
  alicuotas: InvoiceTotals['alicuotas'];
  cae: string | null;
  cae_vto: string | null;
  observations: AfipMessage[];
  errors: AfipMessage[];
  qr_url: string | null;
  review_note: string | null;
  associated_invoice_id: string | null;
  synced_from: string | null;
  created_at: Date | string;
}

const COLUMNS = `id, sale_id, kind, letter, cbte_tipo, pto_vta, nro, cbte_fch, status, environment, doc_tipo, doc_nro,
  condicion_iva_receptor_id, receiver_name, total, neto, iva, exento, no_gravado, alicuotas, cae, cae_vto,
  observations, errors, qr_url, review_note, associated_invoice_id, synced_from, created_at`;

/** The transition is not allowed: an authorized invoice is final (its number and CAE never change). */
export class InvoiceStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvoiceStateError';
  }
}

function toInvoice(r: InvoiceRow): Invoice {
  return {
    id: r.id,
    saleId: r.sale_id,
    kind: r.kind,
    letter: r.letter,
    cbteTipo: r.cbte_tipo,
    ptoVta: r.pto_vta,
    nro: r.nro,
    cbteFch: r.cbte_fch,
    status: r.status,
    environment: r.environment,
    docTipo: r.doc_tipo,
    docNro: r.doc_nro,
    condicionIvaReceptorId: r.condicion_iva_receptor_id,
    receiverName: r.receiver_name,
    totals: {
      total: numericToCents(r.total),
      neto: numericToCents(r.neto),
      iva: numericToCents(r.iva),
      exento: numericToCents(r.exento),
      noGravado: numericToCents(r.no_gravado),
      alicuotas: r.alicuotas,
    },
    cae: r.cae,
    caeVto: r.cae_vto,
    observations: r.observations,
    errors: r.errors,
    qrUrl: r.qr_url,
    associatedInvoiceId: r.associated_invoice_id,
    reviewNote: r.review_note,
    syncedFrom: r.synced_from,
    createdAt: toIsoTimestamp(r.created_at),
  };
}

export class InvoiceRepo {
  constructor(private readonly db: DatabaseLike) {}

  /** Step 1 of spec §5.6: the computed invoice, status pending and no number yet. */
  async insertPending(i: PendingInvoice): Promise<Invoice> {
    const t = i.totals;
    const [row] = await this.db.save((tx) =>
      tx.query<InvoiceRow>(
        `insert into invoice (sale_id, kind, letter, cbte_tipo, pto_vta, cbte_fch, environment, doc_tipo, doc_nro,
           condicion_iva_receptor_id, receiver_name, total, neto, iva, exento, no_gravado, alicuotas, associated_invoice_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::numeric, $13::numeric, $14::numeric, $15::numeric,
           $16::numeric, $17::text::jsonb, $18)
         returning ${COLUMNS}`,
        [
          i.saleId, i.kind, i.letter, i.cbteTipo, i.ptoVta, toIsoDate(i.cbteFch), i.environment, i.docTipo, i.docNro,
          i.condicionIvaReceptorId, i.receiverName, centsToNumeric(t.total), centsToNumeric(t.neto), centsToNumeric(t.iva),
          centsToNumeric(t.exento), centsToNumeric(t.noGravado), jsonParam(t.alicuotas), i.associatedInvoiceId,
        ],
      ),
    );
    return toInvoice(row);
  }

  /** Step 3: persists the number about to be requested. Rejects if another invoice already holds it. */
  async setNumber(id: string, nro: number): Promise<void> {
    await this.update(id, 'nro = $2', [nro]);
  }

  /** Resultado A. Re-marking with the same CAE is a no-op; a different CAE is refused. */
  async markAuthorized(
    id: string,
    r: { cae: string; caeVto: string; observations: AfipMessage[]; qrUrl: string | null },
  ): Promise<void> {
    await this.db.save(async (tx) => {
      const updated = await tx.query(
        `update invoice set status = 'authorized', cae = $2, cae_vto = $3, observations = $4::text::jsonb, qr_url = $5,
           updated_at = now()
          where id = $1 and (status <> 'authorized' or cae = $2) returning id`,
        [id, r.cae, toIsoDate(r.caeVto), jsonParam(r.observations), r.qrUrl],
      );
      if (updated.length === 0) throw await this.refusal(tx, id);
    });
  }

  /** Resultado R: the number is released (set back to null) so a retry can request it again. */
  async markRejected(id: string, r: { observations: AfipMessage[]; errors: AfipMessage[] }): Promise<void> {
    await this.update(id, `status = 'rejected', nro = null, observations = $2::text::jsonb, errors = $3::text::jsonb`, [
      jsonParam(r.observations),
      jsonParam(r.errors),
    ]);
  }

  /** Transport error, timeout or unparseable response: the number stays held until recovery decides. */
  async markUnknown(id: string): Promise<void> {
    await this.update(id, `status = 'unknown'`, []);
  }

  async markNeedsReview(id: string, note: string): Promise<void> {
    await this.update(id, `status = 'needs_review', review_note = $2`, [note]);
  }

  async get(id: string): Promise<Invoice | null> {
    if (!isUuid(id)) return null;
    const [r] = await this.db.query<InvoiceRow>(`select ${COLUMNS} from invoice where id = $1`, [id]);
    return r ? toInvoice(r) : null;
  }

  /**
   * Newest first. `from` and `to` are inclusive yyyy-mm-dd bounds on cbteFch. `own: true` keeps this register's own
   * invoices (of any punto de venta), `own: false` only the copies synced from other registers.
   */
  async list(
    filter: { status?: InvoiceStatus[]; from?: string; to?: string; environment?: CompanyEnvironment; own?: boolean } = {},
  ): Promise<Invoice[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.own !== undefined) where.push(filter.own ? 'synced_from is null' : 'synced_from is not null');
    if (filter.environment) {
      params.push(filter.environment);
      where.push(`environment = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      where.push(`status = any($${params.length}::text[])`);
    }
    if (filter.from) {
      params.push(toIsoDate(filter.from));
      where.push(`cbte_fch >= $${params.length}`);
    }
    if (filter.to) {
      params.push(toIsoDate(filter.to));
      where.push(`cbte_fch <= $${params.length}`);
    }
    const rows = await this.db.query<InvoiceRow>(
      `select ${COLUMNS} from invoice ${where.length ? `where ${where.join(' and ')}` : ''}
        order by created_at desc, nro desc nulls first`,
      params,
    );
    return rows.map(toInvoice);
  }

  /** This register's latest authorized invoice of `environment` (never a copy synced from another), or null. */
  async lastAuthorized(environment: CompanyEnvironment): Promise<{ ptoVta: number; nro: number; createdAt: string } | null> {
    const [r] = await this.db.query<{ pto_vta: number; nro: number; created_at: Date | string }>(
      `select pto_vta, nro, created_at from invoice
        where synced_from is null and status = 'authorized' and environment = $1 and nro is not null
        order by created_at desc, nro desc limit 1`,
      [environment],
    );
    return r ? { ptoVta: r.pto_vta, nro: r.nro, createdAt: toIsoTimestamp(r.created_at) } : null;
  }

  /** True once any invoice row exists (in any status or environment). */
  async hasAny(): Promise<boolean> {
    const [r] = await this.db.query<{ found: boolean }>('select exists (select 1 from invoice) as found');
    return r?.found === true;
  }

  async forSale(saleId: string): Promise<Invoice[]> {
    if (!isUuid(saleId)) return [];
    const rows = await this.db.query<InvoiceRow>(`select ${COLUMNS} from invoice where sale_id = $1 order by created_at`, [saleId]);
    return rows.map(toInvoice);
  }

  /** Updates a non-authorized invoice; `set` uses $2.. for `params` ($1 is the id). */
  private async update(id: string, set: string, params: unknown[]): Promise<void> {
    await this.db.save(async (tx) => {
      const updated = await tx.query(
        `update invoice set ${set}, updated_at = now() where id = $1 and status <> 'authorized' returning id`,
        [id, ...params],
      );
      if (updated.length === 0) throw await this.refusal(tx, id);
    });
  }

  private async refusal(tx: Tx, id: string): Promise<InvoiceStateError> {
    const [r] = await tx.query<{ status: InvoiceStatus }>('select status from invoice where id = $1', [id]);
    return new InvoiceStateError(
      r ? `Invoice ${id} is already authorized; its number and CAE cannot change` : `Invoice ${id} does not exist`,
    );
  }
}
