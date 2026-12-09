import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, Signal, computed, inject, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { Client, Company, CompanyEnvironment, InvoiceStatus, Product, Sale, SaleLine } from '../../data/models';
import { ClientRepo } from '../../data/repos/client-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SaleNotEditableError, SaleRepo } from '../../data/repos/sale-repo';
import {
  type InvoiceTotals,
  type Letter,
  type PricedLine,
  cbteTipo,
  computeInvoiceTotals,
  invoiceLetter,
  lineTotal,
} from '../../domain/invoice-rules';

/** Receiver condition used while no client is chosen: Consumidor Final. */
const CONSUMIDOR_FINAL = 5;
const SAVE_DELAY_MS = 300;
const UNRESOLVED: readonly InvoiceStatus[] = ['pending', 'unknown', 'needs_review'];

/**
 * Why the sale is read-only: an invoice to retry here (pending or unknown), one AFIP holds with other data
 * (needs_review, settled in Comprobantes), or an unresolved one from another AFIP environment.
 */
export type SaleLock = { kind: 'retry' } | { kind: 'review' } | { kind: 'elsewhere'; environment: CompanyEnvironment };

function priced(l: SaleLine): PricedLine {
  return { unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva };
}

function withLines(s: Sale, lines: SaleLine[]): Sale {
  return { ...s, lines, total: lines.reduce((sum, l) => sum + lineTotal(priced(l)), 0) };
}

/**
 * The sale being built on the counter. Provided by SalePage, so each visit gets its own store.
 *
 * A new draft has an empty `id` and no database row until its first change: visiting the page
 * never leaves empty sales behind. Every change is written with SaleRepo.saveDraft, debounced
 * 300 ms; writes are serialized, and pending ones flush when the tab is hidden or the store is destroyed.
 */
@Injectable()
export class SaleStore {
  private readonly sales = new SaleRepo(inject(Database));
  private readonly clients = new ClientRepo(inject(Database));
  private readonly invoices = new InvoiceRepo(inject(Database));
  private readonly lockState = signal<SaleLock | null>(null);
  private readonly state = signal<Sale | null>(null);
  private readonly errorState = signal<string | null>(null);

  readonly sale: Signal<Sale | null> = this.state.asReadonly();
  readonly lines: Signal<SaleLine[]> = computed(() => this.state()?.lines ?? []);
  readonly client: Signal<Client | null> = computed(() => this.state()?.client ?? null);
  private readonly workspace = inject(WorkspaceService);
  readonly company: Signal<Company | null> = this.workspace.company;
  /** The company's punto de venta is a pairing's placeholder: nothing is invoiced until the cashier chooses one. */
  readonly puntoVentaPending: Signal<boolean> = this.workspace.puntoVentaPending;
  /** Set when a draft could not be saved; cleared by the next successful write. */
  readonly error: Signal<string | null> = this.errorState.asReadonly();

  readonly letter: Signal<Letter> = computed(() =>
    invoiceLetter(this.company()?.condicionIva ?? 'RI', this.client()?.condicionIvaReceptorId ?? CONSUMIDOR_FINAL),
  );
  readonly cbteTipo: Signal<number> = computed(() => cbteTipo(this.letter(), 'factura'));
  readonly totals: Signal<InvoiceTotals> = computed(() => computeInvoiceTotals(this.lines().map(priced), this.letter()));
  /** Units on the counter; a weighed (fractional) line counts as one item. */
  readonly itemCount: Signal<number> = computed(() =>
    this.lines().reduce((n, l) => n + (l.qtyMilli % 1000 === 0 ? l.qtyMilli / 1000 : 1), 0),
  );
  /**
   * True while an invoice of this sale has an unresolved AFIP outcome (pending, unknown or needs_review with a
   * number): editing the sale then could make a later recovery authorize the old totals against new lines.
   * Only retrying the invoice (the checkout dialog) can settle it.
   */
  readonly readOnly: Signal<boolean> = computed(() => this.lockState() !== null);
  /** Why it is read-only, or null while it can be edited. */
  readonly lock: Signal<SaleLock | null> = this.lockState.asReadonly();
  readonly canInvoice: Signal<boolean> = computed(() => {
    const s = this.state();
    return (
      !!s && !!this.company() && !this.puntoVentaPending() && (s.status === 'open' || s.status === 'quote') && this.totals().total > 0
    );
  });

  private defaultClient: Client | null = null;
  /** Bumped whenever another draft replaces the current one. */
  private generation = 0;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor() {
    const doc = inject(DOCUMENT);
    const onHide = () => {
      if (doc.visibilityState === 'hidden') void this.flush();
    };
    doc.addEventListener('visibilitychange', onHide);
    inject(DestroyRef).onDestroy(() => {
      doc.removeEventListener('visibilitychange', onHide);
      void this.flush();
    });
  }

  /** Opens an editable sale by id, or a new draft when there is no id or it can no longer be edited. */
  async load(saleId?: string): Promise<void> {
    await this.settle();
    this.defaultClient = await this.clients.defaultClient();
    const found = saleId ? await this.sales.get(saleId) : null;
    const editable = found && (found.status === 'open' || found.status === 'quote') ? found : null;
    this.replace(editable ? { ...editable, client: editable.client ?? this.defaultClient } : this.blank());
    await this.refreshLock();
  }

  /** Re-checks the sale's invoices (call after the checkout dialog closes). */
  async refreshLock(): Promise<void> {
    const generation = this.generation;
    const id = this.state()?.id;
    // Copies synced from other registers have no sale here, so every invoice of the sale is this register's own,
    // whatever its punto de venta.
    const rows = id ? (await this.invoices.forSale(id)).filter((i) => UNRESOLVED.includes(i.status) && i.nro !== null) : [];
    const environment = this.company()?.environment;
    const elsewhere = rows.find((i) => i.environment !== environment);
    const lock: SaleLock | null = elsewhere
      ? { kind: 'elsewhere', environment: elsewhere.environment }
      : rows.some((i) => i.status !== 'needs_review')
        ? { kind: 'retry' }
        : rows.length
          ? { kind: 'review' }
          : null;
    if (generation === this.generation) this.lockState.set(lock);
  }

  /** Adds a product, merging it into its existing line. */
  addProduct(p: Product, qtyMilli = 1000): void {
    const s = this.state();
    if (!s || this.readOnly() || qtyMilli <= 0) return;
    const i = s.lines.findIndex((l) => l.productId === p.id);
    const lines =
      i >= 0
        ? s.lines.map((l, j) => (j === i ? { ...l, qtyMilli: l.qtyMilli + qtyMilli } : l))
        : [...s.lines, { productId: p.id, code: p.code, description: p.description, qtyMilli, unitPrice: p.price, iva: p.iva }];
    this.change(withLines(s, lines));
  }

  /** A quantity of 0 or less removes the line. */
  setQty(index: number, qtyMilli: number): void {
    const s = this.state();
    if (!s || this.readOnly() || !s.lines[index]) return;
    if (qtyMilli <= 0) return this.remove(index);
    this.change(withLines(s, s.lines.map((l, j) => (j === index ? { ...l, qtyMilli } : l))));
  }

  remove(index: number): void {
    const s = this.state();
    if (!s || this.readOnly() || !s.lines[index]) return;
    this.change(withLines(s, s.lines.filter((_, j) => j !== index)));
  }

  setClient(c: Client): void {
    const s = this.state();
    if (s && !this.readOnly()) this.change({ ...s, client: c, clientId: c.id });
  }

  /** Saves the sale now (creating its row if needed) and marks it as an open sale or a quote. */
  async saveAs(status: 'open' | 'quote'): Promise<void> {
    const s = this.state();
    if (!s) return;
    if (!s.id) this.dirty = true;
    await this.settle();
    const id = this.state()?.id;
    const error = this.errorState();
    if (error || !id) throw new Error(error ?? tr('No se pudo guardar la venta'));
    await this.sales.setStatus(id, status);
    this.state.update((cur) => (cur && cur.id === id ? { ...cur, status } : cur));
  }

  /** Writes any pending change, then starts a new empty draft for the default client. */
  async reset(): Promise<void> {
    await this.settle();
    this.replace(this.blank());
  }

  /** Writes any pending change now. Resolves when every queued write has finished. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = this.queue.then(() => this.write());
    return this.queue;
  }

  /** Flushes until nothing is pending, so the caller can swap drafts with no change in flight. */
  private async settle(): Promise<void> {
    do await this.flush();
    while (this.dirty && !this.errorState());
  }

  private change(next: Sale): void {
    this.state.set(next);
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), SAVE_DELAY_MS);
  }

  private replace(next: Sale): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.generation++;
    this.dirty = false;
    this.errorState.set(null);
    this.lockState.set(null);
    this.state.set(next);
  }

  private blank(): Sale {
    const now = new Date().toISOString();
    const client = this.defaultClient;
    return { id: '', status: 'open', clientId: client?.id ?? null, client, paymentMethod: null, lines: [], total: 0, createdAt: now, updatedAt: now };
  }

  private async write(): Promise<void> {
    if (!this.dirty || !this.state()) return;
    this.dirty = false;
    const generation = this.generation;
    try {
      if (!this.state()!.id) {
        const created = await this.sales.create();
        if (generation !== this.generation) return; // that draft was replaced meanwhile
        this.state.update((s) => s && { ...s, id: created.id, createdAt: created.createdAt });
      }
      // The latest state, including changes made while the row was being created.
      await this.sales.saveDraft(this.state()!);
      this.errorState.set(null);
    } catch (e) {
      if (generation !== this.generation) return;
      this.dirty = true; // retried by the next change or flush
      this.errorState.set(
        e instanceof SaleNotEditableError
          ? tr('Esta venta ya fue facturada o anulada en otra pestaña. Empezá una venta nueva.')
          : tr('No se pudo guardar la venta. Se reintenta con el próximo cambio.'),
      );
    }
  }
}
