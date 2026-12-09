import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { type ShortcutCombo, Shortcuts } from '../../core/shortcuts';
import type { Product } from '../../data/models';
import { type Cents, formatArs } from '../../domain/money';
import { isDialogOpen } from './dialog-open';

const SLOTS = [1, 2, 3, 4, 5, 6] as const;

/** "$ 4.850" for whole pesos, "$ 4.850,50" otherwise. */
function shortPrice(c: Cents): string {
  const s = formatArs(c);
  return s.endsWith(',00') ? s.slice(0, -3) : s;
}

/** The register's quick keys: up to six assigned products, also on Alt+1…Alt+6. */
@Component({
  selector: 'app-quick-tiles',
  template: `
    <ul class="tiles" role="list" [attr.aria-label]="tr('Teclas rápidas')">
      @for (s of slots(); track s.n) {
        <li>
          @if (s.product; as p) {
            <button
              type="button"
              class="tile"
              [class.flash]="flashed() === s.n"
              [attr.aria-keyshortcuts]="'Alt+' + s.n"
              (click)="choose(s.n, p)"
            >
              <kbd aria-hidden="true">{{ s.n }}</kbd>
              <span class="name">{{ p.description }}</span>
              <span class="price">{{ s.price }}</span>
            </button>
          } @else {
            <div class="tile free">
              <kbd aria-hidden="true">{{ s.n }}</kbd>
              <span class="name">{{ tr('Tecla libre') }}</span>
              <span class="price">{{ tr('Asignala en Productos') }}</span>
            </div>
          }
        </li>
      }
    </ul>
  `,
  styles: `
    :host {
      display: block;
      container: tiles / inline-size;
    }
    .tiles {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 8px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    @container tiles (inline-size < 40rem) {
      .tiles {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
    }
    li {
      display: grid;
    }
    .tile {
      position: relative;
      display: grid;
      align-content: start;
      gap: 3px;
      min-block-size: 58px;
      padding: 9px 30px 9px 10px;
      border: 1px solid var(--rule);
      border-block-end-width: 2px;
      border-radius: 8px;
      background: var(--sheet-raised);
      color: var(--ink);
      font: inherit;
      text-align: start;
      cursor: pointer;
      transition: background-color 160ms, border-color 160ms;
    }
    button.tile:hover {
      border-color: var(--graphite);
    }
    button.tile:active,
    button.tile.flash {
      background: var(--trace-wash);
      border-color: var(--trace);
    }
    @media (prefers-reduced-motion: no-preference) {
      button.tile {
        transition: background-color 160ms, border-color 160ms, translate 90ms;
      }
      button.tile:active,
      button.tile.flash {
        translate: 0 1px;
      }
    }
    .tile.free {
      border-style: dashed;
      border-block-end-width: 1px;
      background: transparent;
      color: var(--graphite);
      cursor: default;
    }
    .name {
      font-size: 13px;
      font-weight: 600;
      font-stretch: 90%;
      line-height: 1.15;
    }
    .price {
      font-size: 12px;
      color: var(--graphite);
    }
    kbd {
      position: absolute;
      inset-block-start: 7px;
      inset-inline-end: 7px;
      box-sizing: border-box;
      min-inline-size: 20px;
      block-size: 20px;
      padding: 0 5px;
      border-block-end-width: 2px;
      font-size: 10px;
    }
    @media (hover: none) and (pointer: coarse) {
      kbd {
        display: none;
      }
      .tile {
        padding-inline-end: 10px;
      }
    }
  `,
})
export class QuickTiles {
  protected readonly tr = tr;
  readonly tiles = input<Product[]>([]);
  readonly pick = output<Product>();

  protected readonly flashed = signal<number | null>(null);
  protected readonly slots = computed(() =>
    SLOTS.map((n) => {
      const product = this.tiles().find((p) => p.tileSlot === n) ?? null;
      return { n, product, price: product ? shortPrice(product.price) : '' };
    }),
  );

  private flashTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    const shortcuts = inject(Shortcuts);
    const doc = inject(DOCUMENT);
    const offs = SLOTS.map((n) =>
      shortcuts.register(`Alt+${n}` as ShortcutCombo, (e) => {
        const p = this.slots()[n - 1].product;
        if (!p || isDialogOpen(doc)) return;
        e.preventDefault();
        this.choose(n, p);
      }),
    );
    inject(DestroyRef).onDestroy(() => {
      offs.forEach((off) => off());
      clearTimeout(this.flashTimer);
    });
  }

  protected choose(n: number, p: Product): void {
    this.pick.emit(p);
    this.flashed.set(n);
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.flashed.set(null), 180);
  }
}
