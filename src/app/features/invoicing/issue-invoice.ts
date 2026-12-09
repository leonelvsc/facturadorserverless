import { type Source, tr } from '../../core/i18n/tr';
import type { AfipEnv } from '../../afip/transport';
import type { SigningIdentity, WsaaClient } from '../../afip/wsaa-client';
import type { WsfeClient } from '../../afip/wsfe-client';
import type { Company, CompanyEnvironment, Invoice, PendingInvoice, SaleLine } from '../../data/models';
import type { InvoiceRepo } from '../../data/repos/invoice-repo';
import type { SaleRepo } from '../../data/repos/sale-repo';
import { DOC_TIPO } from '../../domain/afip-codes';
import { afipQrUrl } from '../../domain/afip-qr';
import type { AfipMessage } from '../../domain/afip/errors';
import { formatAfipDateTime } from '../../domain/afip/tra';
import type { CaeRequest, CaeResult, CbteAsoc, CompConsulta, WsfeAuth } from '../../domain/afip/wsfe-codec';
import { type InvoiceTotals, type Letter, cbteTipo, computeInvoiceTotals, requiresReceiverId } from '../../domain/invoice-rules';
import { type Cents, formatArs } from '../../domain/money';

export type IssueStep = 'login' | 'numbering' | 'authorizing' | 'recovering' | 'saving';

/** The part of `navigator.locks` the protocol uses. */
export interface IssueLocks {
  request<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface IssueDeps {
  wsaa: WsaaClient;
  wsfe: WsfeClient;
  identity: SigningIdentity;
  env: AfipEnv;
  company: Company;
  invoices: InvoiceRepo;
  sales: SaleRepo;
  /** Defaults to `navigator.locks`; without Web Locks, runs with the same name are queued within the tab. */
  locks?: IssueLocks;
  clock?: () => Date;
  onStep?: (s: IssueStep) => void;
  /**
   * Wait before the FECompConsultar that follows a lost FECAESolicitar answer, so a commit still in progress
   * at AFIP can land first (default 2000 ms; tests use 0).
   */
  recoveryDelayMs?: number;
}

export interface IssueReceiver {
  docTipo: number;
  docNro: string;
  condicionIvaReceptorId: number;
  name: string;
}

export interface IssueInput {
  saleId: string | null;
  kind: 'factura' | 'nc';
  letter: Letter;
  lines: SaleLine[];
  receiver: IssueReceiver;
  /** For a credit note: the authorized invoice it cancels (its letter, receiver and full amount are used). */
  associated?: Invoice;
  /** Retry this invoice row (stored amounts, receiver and date) instead of creating a new one. */
  existingInvoiceId?: string;
}

export interface IssueOutcome {
  status: 'authorized' | 'rejected' | 'needs_review';
  invoice: Invoice;
}

/** Consumidor final at or above CONSUMIDOR_FINAL_ID_THRESHOLD must give a DNI or CUIT. Thrown before any AFIP call. */
export class ReceiverIdRequiredError extends Error {
  constructor(readonly total: Cents) {
    super(tr('Para facturar {0} a un consumidor final hace falta su DNI o CUIT.', formatArs(total)));
    this.name = 'ReceiverIdRequiredError';
  }
}

/**
 * AFIP's answer is unknown and could not be confirmed: the invoice stays `unknown` and keeps its number.
 * Retrying (retryInvoice, or issuing the same sale again) asks FECompConsultar first, never FECAESolicitar.
 */
export class IssueUnknownError extends Error {
  constructor(
    readonly invoice: Invoice,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'IssueUnknownError';
  }
}

/** Code of the notes this module adds to an invoice's errors (not an AFIP code). */
export const LOCAL_NOTE_CODE = 0;

const MAX_AUTO_RETRIES = 2;
const DEFAULT_RECOVERY_DELAY_MS = 2000;
/** FECompConsultar: "No existen datos en nuestros registros para los parametros ingresados." */
const NOT_FOUND = 602;
const SUPERSEDED = 'AFIP no registró este intento y se reemplazó por uno nuevo.';
const RELEASED = 'AFIP no registró este número y quedó libre para otro comprobante. Volvé a facturar la venta.';

/** How each AFIP environment is named on screen. */
export const ENVIRONMENT_LABEL: Record<CompanyEnvironment, Source> = {
  demo: 'Demo',
  homo: 'Homologación',
  prod: 'Producción',
};

/** One Web Lock per numbering sequence (environment, CUIT, point of sale, comprobante type). */
export function issueLockName(env: AfipEnv, cuit: string, ptoVta: number, tipo: number): string {
  return `fac-issue-${env}-${cuit}-${ptoVta}-${tipo}`;
}

/**
 * M1: one Web Lock per sale (a credit note: per original invoice), taken before the sequence lock. Two tabs
 * issuing the same sale with different letters use different sequences, so only this lock serializes them.
 */
export function scopeLockName(kind: 'factura' | 'nc', saleId: string | null, associatedInvoiceId: string | null): string | null {
  if (kind === 'nc') return associatedInvoiceId ? `fac-nc-${associatedInvoiceId}` : null;
  return saleId ? `fac-sale-${saleId}` : null;
}

/** yyyy-mm-dd in Argentina (UTC−3, no daylight saving). */
export function argentinaDate(d: Date): string {
  return formatAfipDateTime(d).slice(0, 10);
}

/** yyyy-mm-dd → AFIP's yyyymmdd. */
const compact = (isoDate: string): string => isoDate.replaceAll('-', '');

/**
 * Spec §5.6. Issues one invoice (or credit note) exactly once:
 * pending row → Web Lock → FECompUltimoAutorizado (number persisted) → FECAESolicitar →
 * A: authorized · R: rejected, number released · anything else: unknown, then FECompConsultar decides
 * (same data → authorized with AFIP's CAE; not there → number again, at most twice; other data → needs_review).
 *
 * Earlier attempts for the same sale (or the same original, for a credit note) are settled first, so
 * calling this again after a lost answer recovers the first attempt instead of requesting a second CAE.
 */
export async function issueInvoice(deps: IssueDeps, input: IssueInput): Promise<IssueOutcome> {
  const { company } = deps;
  const original = input.kind === 'nc' ? cancellable(input.associated, company.environment) : null;
  const letter = original?.letter ?? input.letter;
  const tipo = cbteTipo(letter, input.kind);
  const totals: InvoiceTotals = original
    ? original.totals
    : computeInvoiceTotals(
        input.lines.map((l) => ({ unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva })),
        letter,
      );
  if (totals.total <= 0) throw new Error(tr('No hay importe para facturar.'));

  const receiver = original
    ? { docTipo: original.docTipo, docNro: original.docNro, condicionIvaReceptorId: original.condicionIvaReceptorId, name: original.receiverName }
    : input.receiver;
  if (receiver.docTipo === DOC_TIPO.SIN_IDENTIFICAR && requiresReceiverId(totals.total, receiver.condicionIvaReceptorId)) {
    throw new ReceiverIdRequiredError(totals.total);
  }

  const pending: PendingInvoice = {
    saleId: input.saleId,
    kind: input.kind,
    letter,
    cbteTipo: tipo,
    ptoVta: company.puntoVenta,
    cbteFch: argentinaDate((deps.clock ?? (() => new Date()))()),
    environment: company.environment,
    docTipo: receiver.docTipo,
    docNro: receiver.docNro,
    condicionIvaReceptorId: receiver.condicionIvaReceptorId,
    receiverName: receiver.name,
    totals,
    associatedInvoiceId: original?.id ?? null,
  };
  return withLocks(
    deps,
    [scopeLockName(pending.kind, pending.saleId, pending.associatedInvoiceId), issueLockName(deps.env, company.cuit, company.puntoVenta, tipo)],
    () => new IssueRun(deps).issue(pending, input.existingInvoiceId),
  );
}

/** "Reintentar": settles an invoice by id (FECompConsultar first when its outcome is unknown). */
export async function retryInvoice(deps: IssueDeps, invoiceId: string): Promise<IssueOutcome> {
  const row = await deps.invoices.get(invoiceId);
  if (!row) throw new Error(tr('No se encontró el comprobante.'));
  return withLocks(
    deps,
    [scopeLockName(row.kind, row.saleId, row.associatedInvoiceId), issueLockName(deps.env, deps.company.cuit, row.ptoVta, row.cbteTipo)],
    () => new IssueRun(deps).issue(row, row.id),
  );
}

function cancellable(original: Invoice | undefined, environment: CompanyEnvironment): Invoice {
  if (!original || original.kind !== 'factura' || original.status !== 'authorized' || original.nro === null) {
    throw new Error(tr('Solo se puede anular una factura autorizada.'));
  }
  // A copy synced from another register; this register's own invoices may carry an earlier punto de venta.
  if (original.syncedFrom !== null) {
    throw new Error(tr('Esa factura es de otra caja: solo se puede anular desde la caja que la emitió.'));
  }
  // A credit note goes to the current environment's AFIP: it must never point at another environment's invoice.
  if (original.environment !== environment) {
    throw new Error(
      tr('Esa factura es de {0} y estás en {1}: solo se puede anular desde su propio entorno.', tr(ENVIRONMENT_LABEL[original.environment]), tr(ENVIRONMENT_LABEL[environment])),
    );
  }
  return original;
}

const REVIEWED = 'Revisado: AFIP tiene este número con otros datos y no es esta venta, así que la venta se puede volver a facturar.';

/**
 * I1, "Revisado: no es esta venta": a needs_review invoice whose number AFIP holds with another comprobante's
 * data is released as rejected (a local note keeps the number for reconciliation), which unlocks its sale.
 * Local only: nothing is sent to AFIP, so it works from any environment (but never on a copy of another register's).
 */
export async function dismissReview(invoices: InvoiceRepo, invoiceId: string): Promise<Invoice> {
  const inv = await invoices.get(invoiceId);
  if (!inv) throw new Error(tr('No se encontró el comprobante.'));
  if (inv.syncedFrom !== null) throw new Error(tr('Ese comprobante es de otra caja: se revisa desde la caja que lo emitió.'));
  if (inv.status !== 'needs_review') throw new Error(tr('Ese comprobante no está para revisar.'));
  await invoices.markRejected(inv.id, {
    observations: inv.observations,
    errors: [...inv.errors, { code: LOCAL_NOTE_CODE, msg: `${tr(REVIEWED)} (${triedNote(inv.nro === null ? [] : [inv.nro])})` }],
  });
  const released = await invoices.get(inv.id);
  if (!released) throw new Error(tr('No se encontró el comprobante.'));
  return released;
}

/** Takes the locks in the order given (always sale first, then sequence, so two runs never deadlock). */
function withLocks<T>(deps: IssueDeps, names: (string | null)[], fn: () => Promise<T>): Promise<T> {
  const locks = deps.locks ?? browserLocks() ?? tabLocks;
  return names
    .filter((n): n is string => n !== null)
    .reduceRight<() => Promise<T>>((inner, name) => () => locks.request(name, inner), fn)();
}

function browserLocks(): IssueLocks | null {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator.locks as LockManager | undefined);
  return locks ? { request: (name, fn) => locks.request(name, () => fn()) } : null;
}

const tabQueues = new Map<string, Promise<unknown>>();

/** Fallback without Web Locks (old browsers, jsdom): one run per name at a time within this tab. */
const tabLocks: IssueLocks = {
  request<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (tabQueues.get(name) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    tabQueues.set(name, tail);
    void tail.then(() => {
      if (tabQueues.get(name) === tail) tabQueues.delete(name);
    });
    return run;
  },
};

/** Not authorized, not under review, yet holding a number: the request may have reached AFIP. */
function holdsNumber(i: Invoice): boolean {
  return i.nro !== null && i.status !== 'authorized' && i.status !== 'needs_review';
}

function sameTotals(a: InvoiceTotals, b: InvoiceTotals): boolean {
  return (
    a.total === b.total &&
    a.neto === b.neto &&
    a.iva === b.iva &&
    a.exento === b.exento &&
    a.noGravado === b.noGravado &&
    a.alicuotas.length === b.alicuotas.length &&
    a.alicuotas.every((x, i) => x.ivaId === b.alicuotas[i].ivaId && x.base === b.alicuotas[i].base && x.importe === b.alicuotas[i].importe)
  );
}

/** Pending, unknown or under review, holding a number: AFIP may hold that number for it. */
function unresolved(i: Invoice): boolean {
  return i.nro !== null && (i.status === 'pending' || i.status === 'unknown' || i.status === 'needs_review');
}

/** Would this row send AFIP the same request as `p`? */
function sameRequest(row: Invoice, p: PendingInvoice): boolean {
  return (
    row.environment === p.environment &&
    row.cbteTipo === p.cbteTipo &&
    row.ptoVta === p.ptoVta &&
    row.cbteFch === p.cbteFch &&
    row.docTipo === p.docTipo &&
    row.docNro === p.docNro &&
    row.condicionIvaReceptorId === p.condicionIvaReceptorId &&
    row.associatedInvoiceId === p.associatedInvoiceId &&
    sameTotals(row.totals, p.totals)
  );
}

const withoutLeadingZeros = (s: string | null): string => (s ?? '').replace(/^0+(?=\d)/, '');

/** Spec §5.6: the same DocNro, ImpTotal and CbteFch. */
function matches(inv: Invoice, c: CompConsulta): boolean {
  return (
    withoutLeadingZeros(c.docNro) === withoutLeadingZeros(inv.docNro) &&
    c.impTotal === inv.totals.total &&
    c.cbteFch === compact(inv.cbteFch)
  );
}

function afipDate(yyyymmdd: string | null): string {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(yyyymmdd ?? '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '¿?';
}

function reviewNote(inv: Invoice, c: CompConsulta): string {
  const theirs = tr('documento {0}, total {1}, fecha {2}', c.docNro ?? '¿?', c.impTotal === null ? '¿?' : formatArs(c.impTotal), afipDate(c.cbteFch));
  const ours = tr('documento {0}, total {1}, fecha {2}', inv.docNro, formatArs(inv.totals.total), afipDate(compact(inv.cbteFch)));
  return tr('AFIP tiene el nº {0} con otros datos ({1}). Este comprobante tiene {2}.', inv.nro, theirs, ours);
}

/** Local note listing the numbers requested for an invoice that AFIP did not hold with its data. */
function triedNote(numbers: number[]): string {
  return numbers.length ? tr('nº probados: {0}', [...new Set(numbers)].join(', ')) : tr('sin número');
}

function describeErrors(errors: AfipMessage[]): string {
  return errors.map((e) => `${e.code}: ${e.msg}`).join('; ') || tr('sin detalle');
}

/** One run of the protocol, inside the lock. Logs in lazily, once. */
class IssueRun {
  private auth: Promise<WsfeAuth> | null = null;

  constructor(private readonly deps: IssueDeps) {}

  async issue(pending: PendingInvoice, reuseId?: string): Promise<IssueOutcome> {
    const { invoices } = this.deps;
    const reuse = reuseId ? await invoices.get(reuseId) : null;
    if (reuseId && !reuse) throw new Error(tr('No se encontró el comprobante.'));
    const scope: PendingInvoice = reuse ?? pending;
    if (scope.environment !== this.deps.company.environment) {
      throw new Error(tr('Ese comprobante es de otro entorno de AFIP: no se puede emitir desde este.'));
    }
    if (reuse !== null && reuse.syncedFrom !== null) {
      throw new Error(tr('Ese comprobante es de otra caja: solo se puede reintentar desde la caja que lo emitió.'));
    }
    const attempts = await this.earlierAttempts(scope);
    if (reuse && !attempts.some((i) => i.id === reuse.id)) attempts.push(reuse);

    const done = attempts.find((i) => i.status === 'authorized');
    if (done) return this.finish(done);

    // Anything that may have reached AFIP is settled first: a lost answer must never turn into a second CAE.
    for (const inv of attempts.filter(holdsNumber)) {
      const settled = await this.recover(inv);
      if (settled !== 'free') return settled;
    }
    const review = attempts.find((i) => i.status === 'needs_review');
    if (review) return { status: 'needs_review', invoice: review };

    // AFIP has none of them: retry the chosen row (or one that would send the same request) or start a new one.
    const row = reuse ?? attempts.filter((i) => sameRequest(i, pending)).at(-1) ?? null;
    for (const inv of attempts) {
      if (inv.id !== row?.id && inv.nro !== null) await this.release(inv, tr(SUPERSEDED));
    }
    return this.request(row ?? (await invoices.insertPending(pending)));
  }

  /**
   * Every factura of the sale, or every credit note of the original, in this environment, oldest first.
   * Another environment's attempts are never consulted or reused here (this run talks to this environment's
   * AFIP); one that is still unresolved refuses the run, so it is settled from its own environment first.
   */
  private async earlierAttempts(scope: PendingInvoice): Promise<Invoice[]> {
    const { invoices } = this.deps;
    let rows: Invoice[] = [];
    // Every own attempt counts, whatever punto de venta it was issued under. Copies synced from other registers never
    // do: they have no sale here, and the credit notes are read from this register's own invoices only.
    if (scope.kind === 'nc' && scope.associatedInvoiceId) {
      const id = scope.associatedInvoiceId;
      rows = (await invoices.list({ own: true })).filter((i) => i.kind === 'nc' && i.associatedInvoiceId === id);
    } else if (scope.kind === 'factura' && scope.saleId) {
      rows = (await invoices.forSale(scope.saleId)).filter((i) => i.kind === 'factura');
    }
    const elsewhere = rows.find((i) => i.environment !== scope.environment && unresolved(i));
    if (elsewhere) {
      throw new Error(
        tr('Esta venta tiene un comprobante sin resolver en {0}: volvé a ese entorno para resolverlo.', tr(ENVIRONMENT_LABEL[elsewhere.environment])),
      );
    }
    return rows.filter((i) => i.environment === scope.environment).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Steps 3 and 4, with at most MAX_AUTO_RETRIES automatic retries when AFIP confirms it never got the request.
   *
   * Ruling 13: a timed-out FECAESolicitar may still commit at AFIP after FECompConsultar said 602. Every number
   * tried for this row (in this run, plus the one it held when this run started) is checked again before a new
   * one is requested and before an R on a retry is accepted, and adopted when it carries this request's data.
   */
  private async request(start: Invoice): Promise<IssueOutcome> {
    const { invoices, wsfe } = this.deps;
    const cbtesAsoc = await this.associatedCbtes(start);
    const tried: number[] = start.nro !== null ? [start.nro] : [];
    let row = start;
    let cause: unknown;
    for (let attempt = 0; ; attempt++) {
      const auth = await this.login();
      this.step('numbering');
      const last = await wsfe.ultimoAutorizado(auth, row.ptoVta, row.cbteTipo);
      // AFIP has moved past a number we tried: that may be our own late commit.
      const adopted = await this.adoptLateCommit(row, tried.filter((t) => t <= last));
      if (adopted) return adopted;

      const nro = last + 1;
      const earlier = [...tried];
      if (!tried.includes(nro)) tried.push(nro);
      await this.freeNumber(row, nro);
      await invoices.setNumber(row.id, nro);
      row = { ...row, nro };

      this.step('authorizing');
      let res: CaeResult | null = null;
      try {
        res = await wsfe.solicitarCae(auth, this.caeRequest(row, cbtesAsoc));
      } catch (e) {
        cause = e; // timeout, network, unparseable answer, SOAP fault: the outcome is unknown
      }
      if (res?.resultado === 'R') {
        // On a retry, an R (typically 10016) may mean an earlier request for this row landed after all.
        const late = await this.adoptLateCommit(row, earlier);
        if (late) return late;
        const note = earlier.length
          ? [{ code: LOCAL_NOTE_CODE, msg: tr('AFIP no tiene este comprobante con los números pedidos antes ({0}).', triedNote(earlier)) }]
          : [];
        await invoices.markRejected(row.id, { observations: res.observaciones, errors: [...res.errors, ...note] });
        return { status: 'rejected', invoice: await this.reload(row.id) };
      }
      if (res?.resultado === 'A' && res.cae && res.caeFchVto && res.cbteDesde === nro) {
        return this.authorize(row, res.cae, res.caeFchVto, res.observaciones);
      }

      await invoices.markUnknown(row.id);
      row = { ...row, status: 'unknown' };
      this.step('recovering');
      await this.recoveryDelay();
      const settled = await this.recover(row);
      if (settled !== 'free') return settled;
      if (attempt >= MAX_AUTO_RETRIES) {
        throw new IssueUnknownError(
          await this.reload(row.id),
          tr('AFIP no confirmó el comprobante después de {0} intentos (nº probados: {1}). Reintentá en unos minutos.', MAX_AUTO_RETRIES + 1, tried.join(', ')),
          { cause },
        );
      }
    }
  }

  /**
   * Ruling 13: consults numbers tried earlier for this row. One with this request's DocNro, ImpTotal and CbteFch is
   * this invoice (a late commit) and is authorized with AFIP's CAE; one with other data was used by someone else.
   */
  private async adoptLateCommit(row: Invoice, numbers: number[]): Promise<IssueOutcome | null> {
    for (const n of [...new Set(numbers)]) {
      const auth = await this.login();
      this.step('recovering');
      let c: CompConsulta;
      try {
        c = await this.deps.wsfe.consultar(auth, row.cbteTipo, n, row.ptoVta);
      } catch (e) {
        // Keep the number AFIP may hold for this invoice, so the next retry checks it first.
        if (row.nro !== n) await this.deps.invoices.setNumber(row.id, n);
        throw await this.stillUnknown(
          { ...row, nro: n },
          tr('AFIP registró el nº {0} y no pudimos confirmar si es este comprobante. Reintentá cuando vuelva la conexión.', n),
          e,
        );
      }
      const candidate = { ...row, nro: n };
      if (c.found && matches(candidate, c) && c.cae && c.caeFchVto) {
        if (row.nro !== n) await this.deps.invoices.setNumber(row.id, n);
        return this.authorize(candidate, c.cae, c.caeFchVto, row.observations);
      }
    }
    return null;
  }

  private async recoveryDelay(): Promise<void> {
    const ms = this.deps.recoveryDelayMs ?? DEFAULT_RECOVERY_DELAY_MS;
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** FECompConsultar for the invoice's number: authorized, needs_review, or 'free' when AFIP doesn't have it. */
  private async recover(inv: Invoice): Promise<IssueOutcome | 'free'> {
    const auth = await this.login();
    this.step('recovering');
    let c: CompConsulta;
    try {
      c = await this.deps.wsfe.consultar(auth, inv.cbteTipo, inv.nro!, inv.ptoVta);
    } catch (e) {
      throw await this.stillUnknown(
        inv,
        tr('No pudimos confirmar con AFIP si el comprobante quedó autorizado. Reintentá cuando vuelva la conexión.'),
        e,
      );
    }
    if (!c.found) {
      if (c.errors.some((e) => e.code === NOT_FOUND)) return 'free';
      throw await this.stillUnknown(inv, tr('AFIP no pudo confirmar el comprobante ({0}). Reintentá en unos minutos.', describeErrors(c.errors)));
    }
    if (matches(inv, c) && c.cae && c.caeFchVto) return this.authorize(inv, c.cae, c.caeFchVto, inv.observations);
    await this.deps.invoices.markNeedsReview(inv.id, reviewNote(inv, c));
    return { status: 'needs_review', invoice: await this.reload(inv.id) };
  }

  /**
   * Another unresolved invoice may still hold this number. AFIP's last is nro − 1, so it never got it: free it, if it
   * is this register's own. A copy synced from another register is never recovered or released here (numbering and
   * recovery only touch own invoices); while it holds the number, the run stops: that register resolves it.
   */
  private async freeNumber(row: Invoice, nro: number): Promise<void> {
    const holders = (await this.deps.invoices.list({ status: ['pending', 'rejected', 'unknown', 'needs_review'] })).filter(
      (i) =>
        i.id !== row.id &&
        i.nro === nro &&
        i.environment === row.environment &&
        i.ptoVta === row.ptoVta &&
        i.cbteTipo === row.cbteTipo,
    );
    if (holders.some((h) => h.syncedFrom !== null)) {
      throw new Error(
        tr('El nº {0} del punto de venta {1} lo tiene un comprobante de otra caja que todavía no se resolvió. Se resuelve desde la caja que lo emitió; mientras tanto, esta caja no puede usar ese número.', nro, String(row.ptoVta).padStart(4, '0')),
      );
    }
    for (const h of holders) {
      const settled = h.status === 'needs_review' ? null : await this.recover(h);
      if (settled !== 'free') {
        throw new Error(tr('El nº {0} quedó tomado por otro comprobante que hay que revisar en Comprobantes.', nro));
      }
      await this.release(h, tr(RELEASED));
    }
  }

  /** Frees the invoice's number, noting which one it was (for reconciliation with AFIP). */
  private release(inv: Invoice, msg: string): Promise<void> {
    return this.deps.invoices.markRejected(inv.id, {
      observations: inv.observations,
      errors: [...inv.errors, { code: LOCAL_NOTE_CODE, msg: `${msg} (${triedNote(inv.nro === null ? [] : [inv.nro])})` }],
    });
  }

  private async stillUnknown(inv: Invoice, message: string, cause?: unknown): Promise<IssueUnknownError> {
    if (inv.status !== 'unknown') await this.deps.invoices.markUnknown(inv.id);
    return new IssueUnknownError(await this.reload(inv.id), message, { cause });
  }

  private async authorize(inv: Invoice, cae: string, caeFchVto: string, observations: AfipMessage[]): Promise<IssueOutcome> {
    this.step('saving');
    const { company, invoices } = this.deps;
    const qrUrl = afipQrUrl({
      fecha: inv.cbteFch,
      cuit: company.cuit,
      ptoVta: inv.ptoVta,
      tipoCmp: inv.cbteTipo,
      nroCmp: inv.nro!,
      importe: inv.totals.total,
      tipoDocRec: inv.docTipo,
      nroDocRec: inv.docNro,
      cae,
    });
    await invoices.markAuthorized(inv.id, { cae, caeVto: caeFchVto, observations, qrUrl });
    return this.finish(await this.reload(inv.id));
  }

  /** Step 5: an authorized factura closes its sale (idempotent). */
  private async finish(inv: Invoice): Promise<IssueOutcome> {
    if (inv.kind === 'factura' && inv.saleId) await this.deps.sales.setStatus(inv.saleId, 'invoiced');
    return { status: 'authorized', invoice: inv };
  }

  private async associatedCbtes(row: Invoice): Promise<CbteAsoc[] | undefined> {
    if (row.kind !== 'nc') return undefined;
    const o = row.associatedInvoiceId ? await this.deps.invoices.get(row.associatedInvoiceId) : null;
    if (!o || o.nro === null) throw new Error(tr('No se encontró la factura que anula esta nota de crédito.'));
    return [{ tipo: o.cbteTipo, ptoVta: o.ptoVta, nro: o.nro, cuit: this.deps.company.cuit, cbteFch: compact(o.cbteFch) }];
  }

  private caeRequest(row: Invoice, cbtesAsoc: CbteAsoc[] | undefined): CaeRequest {
    return {
      ptoVta: row.ptoVta,
      cbteTipo: row.cbteTipo,
      concepto: 1,
      docTipo: row.docTipo,
      docNro: row.docNro,
      cbteNro: row.nro!,
      cbteFch: compact(row.cbteFch),
      totals: row.totals,
      condicionIvaReceptorId: row.condicionIvaReceptorId,
      cbtesAsoc,
    };
  }

  private login(): Promise<WsfeAuth> {
    if (!this.auth) {
      this.step('login');
      const { wsaa, env, identity, company } = this.deps;
      this.auth = wsaa.getTicket(env, identity, 'wsfe').then((t) => ({ token: t.token, sign: t.sign, cuit: company.cuit }));
    }
    return this.auth;
  }

  private async reload(id: string): Promise<Invoice> {
    const inv = await this.deps.invoices.get(id);
    if (!inv) throw new Error(tr('No se encontró el comprobante.'));
    return inv;
  }

  private lastStep: IssueStep | null = null;

  /** Reports a step once, however many calls it takes. */
  private step(s: IssueStep): void {
    if (s === this.lastStep) return;
    this.lastStep = s;
    this.deps.onStep?.(s);
  }
}
