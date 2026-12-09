import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { tr } from '../../core/i18n/tr';
import { CLOCK_OFF, type LivePeerView, LiveService } from '../../sync/live/live-service';
import { SyncService } from '../../sync/sync-service';
import { RegisterCard } from './register-card';
import { WAITING_TEXT } from './waiting-text';

const byName = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

/** This register first, then by name (then by id, so equal names keep one order). */
function panelOrder(a: LivePeerView, b: LivePeerView): number {
  if (a.self !== b.self) return a.self ? -1 : 1;
  return byName.compare(a.name, b.name) || (a.registerId < b.registerId ? -1 : a.registerId > b.registerId ? 1 : 0);
}

/**
 * /cajas/en-vivo, "Cajas en vivo" (spec "Live panel"): one card (RegisterCard) per register of the group, from
 * LiveService.peers, this one first, then by name. Read-only: links only. It follows LiveService's signal and polls
 * nothing itself; the list has no live region, because its cards change every 5 seconds and announcing each change
 * would flood a screen reader. Sync off: it says so, with a link to Cajas. While this register waits for its
 * certificate or punto de venta (SyncService.waiting): its own card and what it waits for. While its clock is off
 * (LiveService.clockOff): CLOCK_OFF, once, as a status above the list. Linked from Cajas only.
 */
@Component({
  selector: 'app-live-panel-page',
  imports: [RouterLink, RegisterCard],
  template: `
    <div class="page sync">
      <header class="page-head">
        <div>
          <h1>{{ tr('Cajas en vivo') }}</h1>
          <p class="lead">{{ tr('Cada caja del grupo y lo que está haciendo. Se actualiza sola.') }}</p>
        </div>
      </header>

      @if (sync.status() === 'off') {
        <div class="empty">
          <p>{{ tr('La sincronización está apagada en esta caja.') }}</p>
          <p><a routerLink="/cajas">{{ tr('Activala en Cajas') }}</a></p>
        </div>
      } @else {
        @if (waitingText(); as text) {
          <div class="note" role="status"><p>{{ text }}</p></div>
        }
        @if (live.clockOff()) {
          <div class="note warning" role="status"><p>{{ tr(clockOffText) }}</p></div>
        }
        <!-- role="list": Safari drops a list's role once its bullets go (list-style none). -->
        <ul class="registers" role="list">
          @for (p of shown(); track p.registerId) {
            <li><app-register-card [peer]="p" /></li>
          }
        </ul>
      }
    </div>
  `,
  styleUrls: ['../admin/admin.css', '../setup/setup-form.css', './sync-page.css'],
  styles: `
    .registers {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr));
      gap: 16px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .registers > li {
      display: grid;
    }
    .empty a {
      color: var(--trace-ink);
      font-weight: 600;
    }
  `,
})
export class LivePanelPage {
  protected readonly tr = tr;
  protected readonly sync = inject(SyncService);
  protected readonly live = inject(LiveService);
  /** Shown while this register's clock is surely more than 30 s off the server's, as measured (LiveService.clockOff). */
  protected readonly clockOffText = CLOCK_OFF;

  /** What this register waits for before it syncs; null while it does not wait. */
  protected readonly waitingText = computed(() => {
    const w = this.sync.waiting();
    return w === null ? null : tr(WAITING_TEXT[w]);
  });

  /** The cards: every register in panel order, or only this one while it waits. */
  protected readonly shown = computed(() => {
    const peers = [...this.live.peers()].sort(panelOrder);
    return this.sync.waiting() === null ? peers : peers.filter((p) => p.self);
  });
}
