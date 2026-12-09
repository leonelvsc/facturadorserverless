import { DatePipe } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { tr } from '../../core/i18n/tr';
import { Database } from '../../data/database';
import type { Sale } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SaleRepo } from '../../data/repos/sale-repo';
import { formatArs } from '../../domain/money';
import { formatQuantity } from '../sale/quantity-prefix';
import { clientName } from '../sale/client-labels';

const RETRY_FIRST = 'Reintentá el comprobante primero.';
const REVIEW_FIRST = 'Revisá el comprobante en Comprobantes primero.';

/**
 * /abiertas: sales left open and quotes. "Continuar" reopens one on the counter, "Descartar" cancels it, except
 * while the sale has an unresolved invoice holding a number (M2): AFIP may have authorized it, and ringing the
 * sale up again could invoice it twice.
 */
@Component({
  selector: 'app-open-sales-page',
  imports: [RouterLink, DatePipe],
  template: `
    <div class="page">
      <header class="page-head">
        <div>
          <h1>{{ tr('Ventas abiertas') }}</h1>
          <p class="lead">{{ tr('Ventas que dejaste para después y presupuestos.') }}</p>
        </div>
      </header>
      <p class="notice" role="status">{{ notice() }}</p>

      @if (!loaded()) {
        <p class="lead">{{ tr('Cargando ventas…') }}</p>
      } @else if (sales().length === 0) {
        <div class="empty">
          <h2>{{ tr('No hay ventas abiertas') }}</h2>
          <p class="lead">{{ tr('Desde la pantalla de venta podés dejar una abierta o guardarla como presupuesto.') }}</p>
          <a class="btn btn-primary" routerLink="/venta">{{ tr('Ir a vender') }}</a>
        </div>
      } @else {
        <div class="table-wrapper" role="region" aria-labelledby="o-caption" tabindex="0">
          <table>
            <caption id="o-caption" class="visually-hidden">
              {{ tr('Ventas abiertas y presupuestos ({0})', sales().length) }}
            </caption>
            <thead>
              <tr>
                <th scope="col">{{ tr('Tipo') }}</th>
                <th scope="col">{{ tr('Cliente') }}</th>
                <th scope="col">{{ tr('Ítems') }}</th>
                <th scope="col">{{ tr('Actualizada') }}</th>
                <th scope="col" class="num">{{ tr('Total') }}</th>
                <th scope="col"><span class="visually-hidden">{{ tr('Acciones') }}</span></th>
              </tr>
            </thead>
            <tbody>
              @for (s of sales(); track s.id) {
                <tr>
                  <th scope="row">{{ s.status === 'quote' ? tr('Presupuesto') : tr('Venta abierta') }}</th>
                  <td [attr.data-label]="tr('Cliente')">{{ clientName(s.client?.razonSocial) }}</td>
                  <td [attr.data-label]="tr('Ítems')">{{ itemsLabel(s) }}</td>
                  <td [attr.data-label]="tr('Actualizada')">{{ s.updatedAt | date: 'dd/MM/yyyy HH:mm' }}</td>
                  <td [attr.data-label]="tr('Total')" class="num">{{ formatArs(s.total) }}</td>
                  <td class="row-actions">
                    <a class="btn btn-small" routerLink="/venta" [queryParams]="{ sale: s.id }">
                      {{ tr('Continuar') }}<span class="visually-hidden"> {{ s.status === 'quote' ? tr('presupuesto de {0}', formatArs(s.total)) : tr('venta de {0}', formatArs(s.total)) }}</span>
                    </a>
                    @if (blocked().get(s.id); as why) {
                      <span class="hint">{{ why }}</span>
                    } @else {
                      <button type="button" class="btn btn-small btn-danger" (click)="askDiscard(s)">
                        {{ tr('Descartar') }}<span class="visually-hidden"> {{ s.status === 'quote' ? tr('presupuesto de {0}', formatArs(s.total)) : tr('venta de {0}', formatArs(s.total)) }}</span>
                      </button>
                    }
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </div>

    <dialog #dialog class="modal" aria-labelledby="discard-title" closedby="closerequest">
      <div class="head"><h2 id="discard-title">{{ tr('Descartar') }}</h2></div>
      <div class="body">
        @if (target(); as t) {
          <p>
            {{
              t.status === 'quote'
                ? tr('Se descarta el presupuesto de {0} ({1}). No se puede recuperar.', formatArs(t.total), itemsLabel(t))
                : tr('Se descarta la venta de {0} ({1}). No se puede recuperar.', formatArs(t.total), itemsLabel(t))
            }}
          </p>
        }
        <div class="actions">
          <button type="button" class="btn" autofocus (click)="closeDialog()">{{ tr('Cancelar') }}</button>
          <button type="button" class="btn btn-danger" (click)="discard()">{{ tr('Descartar') }}</button>
        </div>
      </div>
    </dialog>
  `,
  styleUrls: ['../admin/admin.css'],
})
export class OpenSalesPage {
  protected readonly tr = tr;
  protected readonly clientName = clientName;
  private readonly repo = new SaleRepo(inject(Database));
  private readonly invoices = new InvoiceRepo(inject(Database));
  private readonly injector = inject(Injector);
  private readonly dialogRef = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  protected readonly sales = signal<Sale[]>([]);
  protected readonly loaded = signal(false);
  protected readonly notice = signal('');
  protected readonly target = signal<Sale | null>(null);
  /** Sales that cannot be discarded yet, with what to do first. */
  protected readonly blocked = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly formatArs = formatArs;

  constructor() {
    void this.load();
  }

  /** Why each sale cannot be discarded yet (an unresolved own invoice with a number, any punto de venta), by sale id. */
  private async unresolved(): Promise<Map<string, string>> {
    const rows = await this.invoices.list({ status: ['pending', 'unknown', 'needs_review'], own: true });
    const out = new Map<string, string>();
    for (const i of rows) {
      if (i.saleId === null || i.nro === null) continue;
      if (i.status !== 'needs_review' || !out.has(i.saleId)) out.set(i.saleId, i.status === 'needs_review' ? tr(REVIEW_FIRST) : tr(RETRY_FIRST));
    }
    return out;
  }

  private async load(): Promise<void> {
    try {
      // The counter keeps an empty draft for the sale in progress: it is not worth listing.
      const [sales, blocked] = await Promise.all([this.repo.list(['open', 'quote']), this.unresolved()]);
      this.sales.set(sales.filter((s) => s.lines.length > 0));
      this.blocked.set(blocked);
    } catch (e) {
      console.error('No se pudieron leer las ventas abiertas', e);
      this.notice.set(tr('No se pudieron leer las ventas abiertas. Recargá la página.'));
    } finally {
      this.loaded.set(true);
    }
  }

  protected itemsLabel(s: Sale): string {
    const n = s.lines.length;
    return n === 1 ? tr('1 ítem') : tr('{0} ítems', n);
  }

  protected closeDialog(): void {
    this.dialogRef().nativeElement.close();
  }

  protected askDiscard(s: Sale): void {
    this.target.set(s);
    afterNextRender(() => this.dialogRef().nativeElement.showModal(), { injector: this.injector });
  }

  protected async discard(): Promise<void> {
    const s = this.target();
    if (!s) return;
    try {
      // Checked again: another tab may have started invoicing it since the list was read.
      const why = (await this.unresolved()).get(s.id);
      if (why) {
        this.notice.set(tr('No se puede descartar: tiene un comprobante sin resolver. {0}', why));
        await this.load();
        this.dialogRef().nativeElement.close();
        return;
      }
      await this.repo.setStatus(s.id, 'cancelled');
      this.notice.set(`${s.status === 'quote' ? tr('Presupuesto descartado') : tr('Venta descartada')}.`);
      await this.load();
    } catch (e) {
      console.error('No se pudo descartar la venta', e);
      this.notice.set(tr('No se pudo descartar. Probá de nuevo.'));
    }
    this.dialogRef().nativeElement.close();
  }
}
