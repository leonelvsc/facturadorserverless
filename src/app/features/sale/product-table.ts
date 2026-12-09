import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  Injector,
  TemplateRef,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { Shortcuts } from '../../core/shortcuts';
import { Database } from '../../data/database';
import type { Product } from '../../data/models';
import { ProductRepo } from '../../data/repos/product-repo';
import { IVA_RATES, type IvaTreatment } from '../../domain/afip-codes';
import { formatArs } from '../../domain/money';
import { isDialogOpen } from './dialog-open';
import { formatQuantity, parseQuantityPrefix } from './quantity-prefix';

const SEARCH_DELAY_MS = 120;
const STATUS_DELAY_MS = 700;
/** Selection steps for the keys the search field handles. */
const STEPS: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 };

function ivaLabel(iva: IvaTreatment): string {
  if (iva.kind === 'exento') return tr('Exento');
  if (iva.kind === 'no_gravado') return tr('No gravado');
  return IVA_RATES.find((r) => r.id === iva.ivaId)?.label ?? '';
}

export interface AddRequest {
  product: Product;
  qtyMilli: number;
}

/**
 * Product search and results. The search field is a combobox over the results grid: ↑/↓ move the
 * selection, Enter adds it (with the `3*` quantity prefix), and an exact code or barcode is added
 * directly, even before the debounced results arrive (barcode scanners type fast). The field itself
 * is exposed as `searchField` so the page can render it in the top bar.
 */
@Component({
  selector: 'app-product-table',
  templateUrl: './product-table.html',
  styleUrl: './product-table.css',
})
export class ProductTable {
  protected readonly tr = tr;
  readonly add = output<AddRequest>();
  /** The search field, for the page to place (it lives in the top bar). */
  readonly searchField = viewChild<TemplateRef<unknown>>('searchField');

  private readonly repo = new ProductRepo(inject(Database));
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);

  protected readonly query = signal('');
  /** The query the current results belong to. */
  protected readonly searched = signal('');
  protected readonly results = signal<Product[]>([]);
  protected readonly loaded = signal(false);
  protected readonly active = signal(0);
  protected readonly status = signal('');

  protected readonly rows = computed(() =>
    this.results().map((p) => ({ product: p, id: `producto-${p.id}`, iva: ivaLabel(p.iva), price: formatArs(p.price) })),
  );
  protected readonly activeId = computed(() => this.rows()[this.active()]?.id ?? null);
  /** "3" while a `3*` prefix is armed, for the chip next to the field. */
  protected readonly prefixQty = computed(() => {
    const raw = this.query().trim();
    const { qtyMilli, query } = parseQuantityPrefix(raw);
    return query !== raw ? formatQuantity(qtyMilli) : null;
  });

  /** The user typed or moved the selection since the last add (a stray Enter adds nothing). */
  private armed = false;
  private busy = false;
  private seq = 0;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    const off = inject(Shortcuts).register('F9', () => {
      if (!isDialogOpen(this.doc)) this.focusSearch();
    });
    inject(DestroyRef).onDestroy(() => {
      off();
      clearTimeout(this.searchTimer);
      clearTimeout(this.statusTimer);
    });
    void this.runSearch('');
  }

  focusSearch(): void {
    const input = this.doc.getElementById('search');
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }

  protected onInput(value: string): void {
    this.query.set(value);
    this.armed = true;
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.runSearch(parseQuantityPrefix(value).query), SEARCH_DELAY_MS);
  }

  protected onKeydown(e: KeyboardEvent): void {
    const step = STEPS[e.key] as number | undefined;
    if (step !== undefined) {
      e.preventDefault();
      this.move(step);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // IME-safe: Enter that confirms a composition is not a submit.
      if (!e.isComposing && e.keyCode !== 229) void this.commit();
    }
  }

  protected addRow(p: Product): void {
    const { qtyMilli } = parseQuantityPrefix(this.query());
    this.emitAdd(p, qtyMilli > 0 ? qtyMilli : 1000);
  }

  private move(delta: number): void {
    const n = this.results().length;
    if (n === 0) return;
    this.armed = true;
    this.active.set(Math.min(n - 1, Math.max(0, this.active() + delta)));
    afterNextRender(
      () => this.doc.getElementById(this.activeId() ?? '')?.scrollIntoView?.({ block: 'nearest' }),
      { injector: this.injector },
    );
  }

  private async commit(): Promise<void> {
    const { qtyMilli, query } = parseQuantityPrefix(this.query());
    if (this.busy || (!query && !this.armed)) return;
    if (qtyMilli <= 0) {
      this.announce(tr('La cantidad tiene que ser mayor que cero.'), 0);
      return;
    }
    this.busy = true;
    try {
      clearTimeout(this.searchTimer);
      const rows = query === this.searched() ? this.results() : await this.runSearch(query);
      const exact = query ? rows.find((p) => p.code === query || p.barcode === query) : undefined;
      const product = exact ?? (rows.length === 1 ? rows[0] : rows[this.active()]);
      if (product) this.emitAdd(product, qtyMilli);
    } finally {
      this.busy = false;
    }
  }

  private emitAdd(product: Product, qtyMilli: number): void {
    this.add.emit({ product, qtyMilli });
    this.armed = false;
    this.query.set('');
    // Also clear the field itself: a scanner can type and press Enter before the [value] binding ever
    // rendered the text, and then the binding sees no change from '' to ''.
    const input = this.doc.getElementById('search');
    if (input instanceof HTMLInputElement) input.value = '';
    clearTimeout(this.searchTimer);
    void this.runSearch('');
  }

  private async runSearch(q: string): Promise<Product[]> {
    const seq = ++this.seq;
    let rows: Product[];
    try {
      rows = await this.repo.search(q, 50);
    } catch (e) {
      console.error('No se pudo buscar productos', e);
      rows = [];
    }
    if (seq !== this.seq) return rows; // a newer search owns the list
    this.active.set(q === this.searched() ? Math.min(this.active(), Math.max(0, rows.length - 1)) : 0);
    this.searched.set(q);
    this.results.set(rows);
    this.loaded.set(true);
    if (q) this.announce(rows.length ? rows.length === 1 ? tr('1 producto') : tr('{0} productos', rows.length) : tr('Sin resultados'), STATUS_DELAY_MS);
    return rows;
  }

  /** One polite message, debounced so typing does not flood screen readers. */
  private announce(message: string, delay: number): void {
    clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.status.set(message), delay);
  }
}
