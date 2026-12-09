import type { IvaTreatment } from '../domain/afip-codes';
import type { AfipMessage } from '../domain/afip/errors';
import type { EmitterCondition, InvoiceTotals, Letter } from '../domain/invoice-rules';
import type { CajaTotals } from '../domain/caja';
import type { Cents } from '../domain/money';

/** Money is integer cents and quantities are integer milli-units (1 unit = 1000) everywhere in TS. */

export type Workspace = 'demo' | 'real';
export type CompanyEnvironment = 'demo' | 'homo' | 'prod';

export interface Company {
  /** 11 digits, no dashes. */
  cuit: string;
  razonSocial: string;
  condicionIva: EmitterCondition;
  domicilio: string;
  /** yyyy-mm-dd */
  inicioActividades: string;
  iibb: string;
  environment: CompanyEnvironment;
  puntoVenta: number;
}

export interface Product {
  id: string;
  code: string;
  barcode: string | null;
  description: string;
  /** Final price, IVA included. */
  price: Cents;
  iva: IvaTreatment;
  category: string | null;
  /** Quick tile 1–6, or null. */
  tileSlot: number | null;
  active: boolean;
}

/**
 * Input of ProductRepo.upsert. Without an id the product is matched by code.
 * An omitted tileSlot or active keeps the stored value on update (null / true on insert).
 */
export type ProductInput = Omit<Product, 'id' | 'tileSlot' | 'active'> & {
  id?: string;
  tileSlot?: number | null;
  active?: boolean;
};

export interface Client {
  id: string;
  docTipo: number;
  docNro: string;
  razonSocial: string;
  condicionIvaReceptorId: number;
  domicilio: string | null;
  email: string | null;
  isDefault: boolean;
}

/** Input of ClientRepo.upsert. Without an id an identified client (docTipo ≠ 99) is matched by document. */
export type ClientInput = Omit<Client, 'id' | 'isDefault'> & { id?: string; isDefault?: boolean };

export interface SaleLine {
  productId: string | null;
  code: string;
  description: string;
  qtyMilli: number;
  /** Final unit price, IVA included. */
  unitPrice: Cents;
  iva: IvaTreatment;
}

export type SaleStatus = 'open' | 'quote' | 'invoiced' | 'cancelled';

export interface Sale {
  id: string;
  status: SaleStatus;
  clientId: string | null;
  /** Snapshot of the client as it was when the sale was saved. */
  client: Client | null;
  paymentMethod: string | null;
  lines: SaleLine[];
  total: Cents;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
}

export type InvoiceStatus = 'pending' | 'authorized' | 'rejected' | 'unknown' | 'needs_review';

export interface Invoice {
  id: string;
  saleId: string | null;
  kind: 'factura' | 'nc';
  letter: Letter;
  cbteTipo: number;
  ptoVta: number;
  nro: number | null;
  /** yyyy-mm-dd */
  cbteFch: string;
  status: InvoiceStatus;
  environment: CompanyEnvironment;
  docTipo: number;
  docNro: string;
  condicionIvaReceptorId: number;
  receiverName: string;
  totals: InvoiceTotals;
  cae: string | null;
  /** yyyy-mm-dd */
  caeVto: string | null;
  observations: AfipMessage[];
  errors: AfipMessage[];
  qrUrl: string | null;
  associatedInvoiceId: string | null;
  /** Why the invoice needs review (set by markNeedsReview). */
  reviewNote: string | null;
  /**
   * The register this invoice was copied from by the multi-register sync; null for this register's own invoices
   * (whatever their punto de venta). A copy is read-only here: never numbered, recovered, closed or acted on.
   */
  syncedFrom: string | null;
  /** ISO 8601 */
  createdAt: string;
}

/** Input of InvoiceRepo.insertPending. cbteFch may also come as AFIP's yyyymmdd. */
export type PendingInvoice = Omit<
  Invoice,
  'id' | 'nro' | 'status' | 'cae' | 'caeVto' | 'observations' | 'errors' | 'qrUrl' | 'createdAt' | 'reviewNote' | 'syncedFrom'
>;

/** A closed caja: immutable once stored. */
export interface Cierre {
  id: string;
  environment: CompanyEnvironment;
  /** Per environment, from 1. */
  numero: number;
  /** ISO 8601 */
  closedAt: string;
  totals: CajaTotals;
  efectivoInicial: Cents;
  efectivoCaja: Cents;
  efectivoRetirado: Cents;
  efectivoFinal: Cents;
}
