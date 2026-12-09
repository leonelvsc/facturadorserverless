import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { tr } from '../../core/i18n/tr';
import { Shortcuts } from '../../core/shortcuts';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import type { Cierre, Client, Invoice, Product } from '../../data/models';
import { ProductRepo } from '../../data/repos/product-repo';
import { formatArs } from '../../domain/money';
import { cajaClosedMessage } from '../caja/caja-labels';
import { CloseCajaDialog } from '../caja/close-caja-dialog';
import { CheckoutDialog } from '../invoicing/checkout-dialog';
import { formatInvoiceNumber, invoiceTitle } from '../invoicing/invoice-format';
import { ENVIRONMENT_LABEL } from '../invoicing/issue-invoice';
import { PageActionsContent } from '../shell/page-actions';
import { ClientPicker } from './client-picker';
import { isDialogOpen } from './dialog-open';
import { type AddRequest, ProductTable } from './product-table';
import { formatQuantity } from './quantity-prefix';
import { QuickTiles } from './quick-tiles';
import { SaleStore } from './sale-store';
import { TicketPreview } from './ticket-preview';
import { clientName } from './client-labels';

/** The sale this tab was working on, so leaving /venta and coming back resumes it. */
const CURRENT_SALE_KEY = 'fac.venta.actual';
const NARROW = '(width < 900px)';
const NOTICE_MS = 6000;
/** The closing notice that spells out changed totals is longer and matters: it stays longer. */
const CHANGED_NOTICE_MS = 15000;

function readCurrentSale(): string | undefined {
  try {
    return sessionStorage.getItem(CURRENT_SALE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeCurrentSale(id: string): void {
  try {
    if (id) sessionStorage.setItem(CURRENT_SALE_KEY, id);
    else sessionStorage.removeItem(CURRENT_SALE_KEY);
  } catch {
    // storage unavailable (private mode): the sale is still in Ventas abiertas
  }
}

/** /venta: the counter screen. Keyboard first: F2 facturar, F3 cliente, F9 buscar, F10 ticket, Alt+1…6 teclas rápidas. */
@Component({
  selector: 'app-sale-page',
  imports: [NgTemplateOutlet, RouterLink, PageActionsContent, QuickTiles, ProductTable, TicketPreview, ClientPicker, CheckoutDialog, CloseCajaDialog],
  providers: [SaleStore],
  templateUrl: './sale-page.html',
  styleUrl: './sale-page.css',
})
export class SalePage {
  protected readonly tr = tr;
  protected readonly store = inject(SaleStore);
  private readonly workspace = inject(WorkspaceService);
  private readonly products = new ProductRepo(inject(Database));
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  private readonly doc = inject(DOCUMENT);
  private readonly ticket = viewChild.required(TicketPreview);
  private readonly table = viewChild.required(ProductTable);
  private readonly checkout = viewChild.required(CheckoutDialog);

  protected readonly demo = computed(() => this.workspace.current() === 'demo');
  protected readonly tiles = signal<Product[]>([]);
  protected readonly ready = signal(false);
  protected readonly busy = signal(false);
  protected readonly notice = signal<string | null>(null);
  protected readonly announcement = signal('');
  protected readonly sheetOpen = signal(false);
  protected readonly narrow = signal(false);

  protected readonly clientName = computed(() => clientName(this.store.client()?.razonSocial));
  protected readonly total = computed(() => formatArs(this.store.totals().total));
  protected readonly itemsLabel = computed(() => {
    const n = this.store.itemCount();
    return n === 1 ? tr('1 ítem') : tr('{0} ítems', n);
  });
  protected readonly hasLines = computed(() => this.store.lines().length > 0);
  protected readonly elsewhereMessage = computed(() => {
    const lock = this.store.lock();
    return lock?.kind === 'elsewhere'
      ? tr('Esta venta tiene un comprobante sin resolver en {0}: volvé a ese entorno para resolverlo.', tr(ENVIRONMENT_LABEL[lock.environment]))
      : '';
  });

  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    const shortcuts = inject(Shortcuts);
    const unregister = [
      shortcuts.register('F2', () => {
        if (!isDialogOpen(this.doc)) this.openCheckout();
      }),
      shortcuts.register('F10', () => {
        if (!isDialogOpen(this.doc)) this.focusTicket();
      }),
    ];
    const media = typeof matchMedia === 'function' ? matchMedia(NARROW) : null;
    const onMedia = () => this.narrow.set(media?.matches ?? false);
    onMedia();
    media?.addEventListener('change', onMedia);
    inject(DestroyRef).onDestroy(() => {
      unregister.forEach((off) => off());
      media?.removeEventListener('change', onMedia);
      clearTimeout(this.noticeTimer);
    });

    effect(() => {
      const sale = this.store.sale();
      if (this.ready() && sale) writeCurrentSale(sale.id);
    });

    void this.init();
  }

  /** F2 / Facturar: the checkout dialog (payment, AFIP steps, CAE). */
  openCheckout(): void {
    if (this.store.canInvoice()) this.checkout().open();
  }

  /** The invoice dialog closed on its result; the store already holds the next, empty sale. */
  protected onInvoiced(invoice: Invoice): void {
    this.sheetOpen.set(false);
    this.say(tr('{0} {1} emitida. Nueva venta.', invoiceTitle(invoice), formatInvoiceNumber(invoice.ptoVta, invoice.nro)));
    afterNextRender(() => this.table().focusSearch(), { injector: this.injector });
  }

  /** Closing the caja never touches the sale being built: it only reports the outcome. */
  protected onCajaClosed(e: { cierre: Cierre; changed: boolean }): void {
    this.showNotice(cajaClosedMessage(e), e.changed ? CHANGED_NOTICE_MS : NOTICE_MS);
  }

  protected add(req: AddRequest): void {
    this.addProduct(req.product, req.qtyMilli);
  }

  protected addProduct(p: Product, qtyMilli = 1000): void {
    this.store.addProduct(p, qtyMilli);
    this.say(tr('Agregado: {0}, cantidad {1}. Total {2}.', p.description, formatQuantity(qtyMilli), this.total()));
  }

  protected setClient(c: Client): void {
    this.store.setClient(c);
    this.say(tr('Cliente: {0}, factura {1}.', clientName(c.razonSocial), this.store.letter()));
    // The dialog returns focus to whatever had it. When nothing had it (F3 on a fresh page), focus is left
    // on the body or inside the closed dialog: keep selling from the search instead.
    afterNextRender(
      () => {
        const focused = this.doc.activeElement;
        if (!focused || focused === this.doc.body || focused.closest('dialog:not([open])')) this.table().focusSearch();
      },
      { injector: this.injector },
    );
  }

  protected setQty(e: { index: number; qtyMilli: number }): void {
    this.store.setQty(e.index, e.qtyMilli);
  }

  protected removeLine(index: number): void {
    const line = this.store.lines()[index];
    this.store.remove(index);
    if (line) this.say(tr('Quitado: {0}. Total {1}.', line.description, this.total()));
  }

  /** "Dejar abierto" / "Presupuesto": saves it in Ventas abiertas and starts a new sale. */
  protected async park(status: 'open' | 'quote'): Promise<void> {
    if (this.busy() || !this.hasLines()) return;
    this.busy.set(true);
    try {
      await this.store.saveAs(status);
      await this.store.reset();
      this.sheetOpen.set(false);
      this.showNotice(status === 'open' ? tr('Venta guardada en Ventas abiertas.') : tr('Presupuesto guardado en Ventas abiertas.'));
      this.table().focusSearch();
    } catch {
      this.showNotice(tr('No se pudo guardar. Probá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected toggleSheet(): void {
    this.sheetOpen.update((open) => !open);
  }

  /** F10: the ticket's lines (opening the bottom sheet on a phone). */
  protected focusTicket(): void {
    if (this.narrow()) this.sheetOpen.set(true);
    afterNextRender(() => this.ticket().focusLines(), { injector: this.injector });
  }

  private async init(): Promise<void> {
    const requested = this.route.snapshot.queryParamMap.get('sale') ?? undefined;
    try {
      await Promise.all([this.store.load(requested ?? readCurrentSale()), this.loadTiles()]);
      if (requested && this.store.sale()?.id !== requested) {
        this.showNotice(tr('Esa venta ya no se puede editar: empezamos una nueva.'));
      }
    } catch (e) {
      console.error('No se pudo abrir la venta', e);
      this.showNotice(tr('No se pudo abrir la venta. Recargá la página.'));
    } finally {
      this.ready.set(true);
    }
  }

  private async loadTiles(): Promise<void> {
    this.tiles.set(await this.products.tiles());
  }

  private showNotice(message: string, ms = NOTICE_MS): void {
    this.notice.set(message);
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.notice.set(null), ms);
  }

  /** Polite announcement for screen readers (focus stays in the search while selling). */
  private say(message: string): void {
    this.announcement.set(message);
  }
}
