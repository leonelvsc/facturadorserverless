import { APP_VERSION } from '../core/app-version';
import { numericToCents } from '../data/convert';
import type { IvaTreatment } from '../domain/afip-codes';
import { afipQrUrl } from '../domain/afip-qr';
import { todayArgentina } from '../domain/argentina-day';
import { cuitCheckDigit } from '../domain/cuit';
import { type Letter, type PricedLine, cbteTipo, computeInvoiceTotals } from '../domain/invoice-rules';
import type { Cents } from '../domain/money';
import { DEMO_COMPANY, DEMO_PRODUCTS, ean13 } from '../data/seed-demo';
import type { LiveStatus } from './live/live-messages';
import { MemoryMailbox } from './memory-mailbox';
import { type RegisterIdentity, identityFromLabel, signEvents } from './register-identity';
import { encryptBundle } from './sync-crypto';
import { bundleAadV2, deriveSyncKeys } from './sync-keys';
import type { IncomingBundle, RegisterPayload, SyncEvent } from './sync-types';

/**
 * The demo's simulated second register (spec "Sync engine and UI"): its register event, a new product, an edit of a
 * demo product, a client and three authorized invoices from its own punto de venta. The events are built at runtime
 * as the rows SyncRepo.applyRemote expects (snake_case columns without the local-only ones) and travel through the
 * real sign, encrypt, mailbox, decrypt, verify and apply path. Fixed ids and seqs make seeding again after a reload harmless.
 */
export const DEMO_REGISTER_ID = 'ed82a10c-1a78-80cf-bed8-5838bb5b47a2';
/**
 * The simulated register's identity, which DEMO_REGISTER_ID is made from. Anyone can make it, and that is fine: it signs
 * sample data in a mailbox that exists only in this tab's memory.
 */
export const demoIdentity = (): Promise<RegisterIdentity> => identityFromLabel('facturador demo: the simulated register');
export const DEMO_REGISTER_NAME = 'Caja 2 (simulada)';

const NEW_PRODUCT_ID = '0d2b9c4e-1111-4c1e-9b3a-2f6d8e1c0a52';
const EDITED_PRODUCT_ID = '0d2b9c4e-2222-4c1e-9b3a-2f6d8e1c0a52';
const CLIENT_ID = '0d2b9c4e-3333-4c1e-9b3a-2f6d8e1c0a52';
const INVOICE_IDS = [
  '0d2b9c4e-4441-4c1e-9b3a-2f6d8e1c0a52',
  '0d2b9c4e-4442-4c1e-9b3a-2f6d8e1c0a52',
  '0d2b9c4e-4443-4c1e-9b3a-2f6d8e1c0a52',
] as const;

const IVA_21: IvaTreatment = { kind: 'gravado', ivaId: 5 };
const IVA_10_5: IvaTreatment = { kind: 'gravado', ivaId: 4 };
const ESPIGA_CUIT = `3071555555${cuitCheckDigit('3071555555')}`;
const MINUTE = 60_000;
const CAE_DAYS = 10;

/**
 * One second after `now`: later than any stamp turning sync on puts on the local rows (their updated_at, now at the
 * latest), so the edit wins.
 */
const LEAD_MS = 1000;

interface DemoProduct {
  code: string;
  barcode: string | null;
  description: string;
  price: Cents;
  iva: IvaTreatment;
  category: string | null;
}

const ALFAJOR: DemoProduct = {
  code: '7790410',
  barcode: ean13('779041000000'),
  description: 'Alfajor triple de chocolate',
  price: 135000,
  iva: IVA_21,
  category: 'Almacén',
};

function demoProduct(code: string): DemoProduct {
  const p = DEMO_PRODUCTS.find((x) => x.code === code);
  if (!p) throw new Error(`Demo product ${code} is missing`);
  return { code: p.code, barcode: p.barcode, description: p.description, price: p.price, iva: p.iva, category: p.category };
}

/** Té en saquitos, with the price the other register changed it to. */
const TE = { ...demoProduct('7790009'), price: 189000 };
const YERBA = demoProduct('7790001');
const ACEITE = demoProduct('7790006');
const HARINA = demoProduct('7790312');
const LECHE = demoProduct('7790310');

const pesos = (c: Cents): number => c / 100;

function productRow(id: string, p: DemoProduct, createdAt: string): Record<string, unknown> {
  return {
    id,
    code: p.code,
    barcode: p.barcode,
    description: p.description,
    price: pesos(p.price),
    iva_kind: p.iva.kind,
    iva_id: p.iva.kind === 'gravado' ? p.iva.ivaId : null,
    category: p.category,
    active: true,
    created_at: createdAt,
  };
}

interface Receiver {
  docTipo: number;
  docNro: string;
  condicionIvaReceptorId: number;
  name: string;
}

const CONSUMIDOR_FINAL: Receiver = { docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, name: 'Consumidor final' };
const ESPIGA: Receiver = { docTipo: 80, docNro: ESPIGA_CUIT, condicionIvaReceptorId: 1, name: 'Panadería La Espiga S.R.L.' };

function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function invoiceRow(o: {
  id: string;
  letter: Letter;
  nro: number;
  ptoVta: number;
  day: string;
  cuit: string;
  receiver: Receiver;
  lines: [DemoProduct, number][];
  cae: string;
  createdAt: string;
}): Record<string, unknown> {
  const priced: PricedLine[] = o.lines.map(([p, qty]) => ({ unitPriceCents: p.price, qtyMilli: qty * 1000, iva: p.iva }));
  const t = computeInvoiceTotals(priced, o.letter);
  const tipo = cbteTipo(o.letter, 'factura');
  return {
    id: o.id,
    kind: 'factura',
    letter: o.letter,
    cbte_tipo: tipo,
    pto_vta: o.ptoVta,
    nro: o.nro,
    cbte_fch: o.day,
    status: 'authorized',
    environment: 'demo',
    doc_tipo: o.receiver.docTipo,
    doc_nro: o.receiver.docNro,
    condicion_iva_receptor_id: o.receiver.condicionIvaReceptorId,
    receiver_name: o.receiver.name,
    total: pesos(t.total),
    neto: pesos(t.neto),
    iva: pesos(t.iva),
    exento: pesos(t.exento),
    no_gravado: pesos(t.noGravado),
    alicuotas: t.alicuotas,
    cae: o.cae,
    cae_vto: addDays(o.day, CAE_DAYS),
    observations: [],
    errors: [],
    qr_url: afipQrUrl({
      fecha: o.day,
      cuit: o.cuit,
      ptoVta: o.ptoVta,
      tipoCmp: tipo,
      nroCmp: o.nro,
      importe: t.total,
      tipoDocRec: o.receiver.docTipo,
      nroDocRec: o.receiver.docNro,
      cae: o.cae,
    }),
    review_note: null,
    associated_invoice_id: null,
    created_at: o.createdAt,
  };
}

/** The simulated register's log, seqs 1..7. `puntoVenta` is its own (the demo company's plus one). */
export function demoRegisterEvents(puntoVenta: number, now: Date, cuit: string = DEMO_COMPANY.cuit): SyncEvent[] {
  const ms = String(now.getTime() + LEAD_MS).padStart(15, '0');
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * MINUTE).toISOString();
  const day = todayArgentina(now);
  const register: RegisterPayload = { name: DEMO_REGISTER_NAME, puntoVenta };
  const rows: Omit<SyncEvent, 'seq' | 'hlc'>[] = [
    { kind: 'register', entityId: DEMO_REGISTER_ID, payload: { ...register } },
    { kind: 'product', entityId: NEW_PRODUCT_ID, payload: productRow(NEW_PRODUCT_ID, ALFAJOR, at(90)) },
    { kind: 'product', entityId: EDITED_PRODUCT_ID, payload: productRow(EDITED_PRODUCT_ID, TE, at(24 * 60)) },
    {
      kind: 'client',
      entityId: CLIENT_ID,
      payload: {
        id: CLIENT_ID,
        doc_tipo: ESPIGA.docTipo,
        doc_nro: ESPIGA.docNro,
        razon_social: ESPIGA.name,
        condicion_iva_receptor_id: ESPIGA.condicionIvaReceptorId,
        domicilio: 'Calle 12 nº 455, La Plata',
        email: null,
        created_at: at(80),
      },
    },
    {
      kind: 'invoice',
      entityId: INVOICE_IDS[0],
      payload: invoiceRow({
        id: INVOICE_IDS[0], letter: 'B', nro: 1, ptoVta: puntoVenta, day, cuit, receiver: CONSUMIDOR_FINAL,
        lines: [[ALFAJOR, 2], [TE, 1]], cae: '75123456789011', createdAt: at(60),
      }),
    },
    {
      kind: 'invoice',
      entityId: INVOICE_IDS[1],
      payload: invoiceRow({
        id: INVOICE_IDS[1], letter: 'A', nro: 1, ptoVta: puntoVenta, day, cuit, receiver: ESPIGA,
        lines: [[HARINA, 3], [ACEITE, 1]], cae: '75123456789012', createdAt: at(45),
      }),
    },
    {
      kind: 'invoice',
      entityId: INVOICE_IDS[2],
      payload: invoiceRow({
        id: INVOICE_IDS[2], letter: 'B', nro: 2, ptoVta: puntoVenta, day, cuit, receiver: CONSUMIDOR_FINAL,
        lines: [[YERBA, 1], [LECHE, 1]], cae: '75123456789013', createdAt: at(30),
      }),
    },
  ];
  return rows.map((r, i) => ({ ...r, seq: i + 1, hlc: `${ms}.${String(i).padStart(6, '0')}.${DEMO_REGISTER_ID}` }));
}

/**
 * The simulated register's events, signed, as two v2 bundles (seqs 1–4 and 5–7), sealed with the bundles key derived from the
 * group key `key`, as the mailbox would return them.
 */
export async function demoRegisterBundles(key: CryptoKey, cuit: string, puntoVenta: number, now = new Date()): Promise<IncomingBundle[]> {
  const events = await signEvents(await demoIdentity(), demoRegisterEvents(puntoVenta, now, cuit));
  const runs = [events.slice(0, 4), events.slice(4)];
  const { bundles } = await deriveSyncKeys(key);
  const out: IncomingBundle[] = [];
  for (const run of runs) {
    const fromSeq = run[0].seq;
    const toSeq = run[run.length - 1].seq;
    const sealed = await encryptBundle(bundles, bundleAadV2('demo', cuit, DEMO_REGISTER_ID, fromSeq, toSeq), run);
    out.push({ registerId: DEMO_REGISTER_ID, fromSeq, toSeq, ...sealed, id: `${DEMO_REGISTER_ID}-${fromSeq}-${toSeq}`, at: now.toISOString() });
  }
  return out;
}

/**
 * The demo's mailbox: in memory, holding the simulated register's v2 bundles, sealed with the bundles key derived from
 * the demo workspace's group key `key`.
 */
export async function demoMailbox(key: CryptoKey, cuit: string, ownPuntoVenta: number): Promise<MemoryMailbox> {
  const box = new MemoryMailbox();
  box.seed(await demoRegisterBundles(key, cuit, ownPuntoVenta + 1));
  return box;
}

/**
 * The simulated register's live status for the panel (spec "Live panel", Demo): its open caja holds the three invoices
 * of demoRegisterEvents, with their total as the efectivo en caja (as if each was paid in cash), the third one is its
 * last invoice, nothing waits for the mailbox, and its page is visible. `now` is the `now` its events were built with,
 * so the last invoice's time is the one its copy carries here.
 */
export function demoLiveStatus(puntoVenta: number, now: Date): LiveStatus {
  const invoices = demoRegisterEvents(puntoVenta, now).filter((e) => e.kind === 'invoice').map((e) => e.payload);
  const total = invoices.reduce((sum, p) => sum + numericToCents(p['total'] as number), 0);
  const last = invoices[invoices.length - 1];
  return {
    name: DEMO_REGISTER_NAME,
    puntoVenta,
    caja: { comprobantes: invoices.length, total, efectivoEnCaja: total },
    lastInvoice: { ptoVta: last['pto_vta'] as number, nro: last['nro'] as number, at: last['created_at'] as string },
    pending: 0,
    environment: 'demo',
    visible: true,
    version: APP_VERSION,
  };
}
