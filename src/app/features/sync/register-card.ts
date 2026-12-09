import { Component, computed, input } from '@angular/core';
import { type Source, tr } from '../../core/i18n/tr';
import type { CompanyEnvironment } from '../../data/models';
import { formatArs } from '../../domain/money';
import type { LivePeerView } from '../../sync/live/live-service';
import { formatDateTimeAr } from '../caja/caja-labels';
import { formatInvoiceNumber } from '../invoicing/invoice-format';

/** The environment as the app's badges name it everywhere. */
const ENVIRONMENT_LABEL: Record<CompanyEnvironment, Source> = {
  demo: 'Demo: AFIP simulado',
  homo: 'Homologación',
  prod: 'Producción',
};

type BadgeKind = 'ok' | 'warn' | 'bad' | 'plain';

/** "En línea, conexión directa · 23 ms", "En línea, sin conexión directa", or "Sin conexión" with when it was last seen. */
function stateText(p: LivePeerView): string {
  switch (p.state) {
    case 'direct':
      return p.rttMs === null ? tr('En línea, conexión directa') : tr('En línea, conexión directa · {0} ms', p.rttMs);
    case 'online':
      return tr('En línea, sin conexión directa');
    case 'offline':
      return p.lastSeenAt === null ? tr('Sin conexión') : tr('Sin conexión · visto por última vez {0}', formatDateTimeAr(p.lastSeenAt));
  }
}

/**
 * One register of the group on the live panel (spec "Live panel"), presentational: its name (" (sin punto de venta)"
 * when it has none, else a "Punto de venta 0003" line), its badges ("Esta caja", "simulada", "Reloj adelantado", "Datos
 * iguales" / "Datos distintos"), its state (not on this register's own card), and what its status says, when there is
 * one and it is live (this register's own, or another register's while linked). A card is an `<article>` named by its
 * heading, inside the panel's list.
 */
@Component({
  selector: 'app-register-card',
  template: `
    <article class="card" [attr.aria-labelledby]="headingId()">
      <header>
        <h2 [id]="headingId()">{{ title() }}</h2>
        @if (badges().length) {
          <p class="badges">
            @for (b of badges(); track b.text) {
              <span class="badge" [class.ok]="b.kind === 'ok'" [class.warn]="b.kind === 'warn'" [class.bad]="b.kind === 'bad'">{{ b.text }}</span>
            }
          </p>
        }
        @let pv = peer().puntoVenta;
        @if (pv !== null) {
          <p class="pv">{{ tr('Punto de venta') }} <span class="mono">{{ formatPv(pv) }}</span></p>
        }
        @if (state(); as s) {
          <p class="state">{{ s }}</p>
        }
      </header>
      @if (facts().length) {
        <dl class="facts">
          @for (f of facts(); track f.label) {
            <dt>{{ f.label }}</dt>
            <dd>{{ f.value }}</dd>
          }
        </dl>
      }
    </article>
  `,
  styleUrls: ['../admin/admin.css', './sync-page.css'],
  styles: `
    :host {
      display: grid;
    }
    .card {
      container-type: inline-size;
      align-content: start;
      gap: 12px;
    }
    header {
      display: grid;
      gap: 6px;
    }
    header p {
      margin: 0;
    }
    .badges {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .pv,
    .state {
      color: var(--graphite);
      font-size: 0.875rem;
    }
    .state {
      color: var(--ink);
      font-weight: 600;
    }
    /* A card as narrow as two in a row stacks each label over its value, so values such as an invoice number keep whole. */
    @container (width < 30rem) {
      dl.facts {
        grid-template-columns: 1fr;
        gap: 2px;
      }
      dl.facts dd + dt {
        margin-block-start: 8px;
      }
    }
  `,
})
export class RegisterCard {
  protected readonly tr = tr;
  readonly peer = input.required<LivePeerView>();

  protected readonly formatPv = (n: number): string => String(n).padStart(4, '0');
  protected readonly headingId = computed(() => `register-${this.peer().registerId.toLowerCase()}`);
  protected readonly title = computed(() => {
    const p = this.peer();
    return p.puntoVenta === null ? tr('{0} (sin punto de venta)', p.name) : p.name;
  });
  /** This register's own card says nothing of its state: it is the one the cashier is looking at. */
  protected readonly state = computed(() => (this.peer().self ? null : stateText(this.peer())));

  protected readonly badges = computed(() => {
    const p = this.peer();
    const out: { text: string; kind: BadgeKind }[] = [];
    if (p.self) out.push({ text: tr('Esta caja'), kind: 'ok' });
    if (p.simulated) out.push({ text: tr('simulada'), kind: 'plain' });
    if (p.clockAhead) out.push({ text: tr('Reloj adelantado'), kind: 'warn' });
    if (p.data === 'equal') out.push({ text: tr('Datos iguales'), kind: 'ok' });
    if (p.data === 'different') out.push({ text: tr('Datos distintos'), kind: 'bad' });
    return out;
  });

  /**
   * What its status says, label by label (spec "Live panel": live only). Nothing without a status (it never said one),
   * and nothing while another register is not linked: what it said last is no longer live, so only its state line
   * stays. This register's own status is read here, so its card always shows it.
   */
  protected readonly facts = computed(() => {
    const p = this.peer();
    const s = p.status;
    if (s === null || (!p.self && p.state !== 'direct')) return [];
    const caja = s.caja
      ? [
          { label: tr('Comprobantes en la caja abierta'), value: String(s.caja.comprobantes) },
          { label: tr('Total de la caja abierta'), value: formatArs(s.caja.total) },
          { label: tr('Efectivo en caja'), value: formatArs(s.caja.efectivoEnCaja) },
        ]
      : [{ label: tr('Comprobantes en la caja abierta'), value: tr('Caja sin comprobantes') }];
    const last = s.lastInvoice;
    return [
      ...caja,
      {
        label: tr('Último comprobante'),
        value: last ? `${formatInvoiceNumber(last.ptoVta, last.nro)}, ${formatDateTimeAr(last.at)}` : tr('Todavía no hay'),
      },
      { label: tr('Cambios sin enviar al buzón'), value: String(s.pending) },
      { label: tr('Entorno'), value: tr(ENVIRONMENT_LABEL[s.environment]) },
      { label: tr('Página'), value: s.visible ? tr('Visible') : tr('En segundo plano') },
      { label: tr('Versión'), value: s.version },
    ];
  });
}
