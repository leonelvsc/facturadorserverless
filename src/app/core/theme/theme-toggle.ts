import { Component, inject } from '@angular/core';
import { tr } from '../i18n/tr';
import { Theme } from './theme';

/**
 * The sun/moon button that switches between the light and dark themes (Theme). Both icons and both action texts are in the
 * markup, and CSS shows the pair for the scheme on screen, so the button's name always says what pressing it does, also
 * when the system's theme changes. The new theme spreads from the button, and focus stays on it.
 */
@Component({
  selector: 'app-theme-toggle',
  template: `
    <button #button type="button" (click)="toggle(button)">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
        <g class="sun">
          <circle cx="12" cy="12" r="4.25" />
          <path
            d="M12 2.75v2.5M12 18.75v2.5M2.75 12h2.5M18.75 12h2.5M5.46 5.46l1.77 1.77M16.77 16.77l1.77 1.77M5.46 18.54l1.77-1.77M16.77 7.23l1.77-1.77"
          />
        </g>
        <path class="moon" d="M20.25 14.6A8.25 8.25 0 0 1 9.4 3.75a8.25 8.25 0 1 0 10.85 10.85Z" />
      </svg>
      <span class="to-dark visually-hidden">{{ tr('Cambiar al tema oscuro') }}</span>
      <span class="to-light visually-hidden">{{ tr('Cambiar al tema claro') }}</span>
    </button>
  `,
  styles: `
    :host {
      display: inline-flex;
    }
    /* As tall as the language and menu buttons next to it, with their border. */
    button {
      display: grid;
      place-items: center;
      inline-size: 32px;
      block-size: 32px;
      padding: 0;
      border: 1px solid var(--rule);
      border-radius: 8px;
      background: var(--sheet-raised);
      color: var(--ink);
      cursor: pointer;
    }
    button:hover {
      border-color: var(--graphite);
    }
    @media (pointer: coarse) {
      button {
        inline-size: 40px;
        block-size: 40px;
      }
    }
    svg {
      overflow: visible;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.6;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    /* Each scheme shows its own icon (the sun while the page is light) and names the action that leaves it: from the
       system's theme, or the one pinned in <meta name="color-scheme"> (Theme). */
    .moon,
    .to-light {
      display: none;
    }
    @media (prefers-color-scheme: dark) {
      .sun,
      .to-dark {
        display: none;
      }
      .moon,
      .to-light {
        display: inline;
      }
    }
    :host-context(:root:has(> head > meta[name='color-scheme'][content='dark'])) .sun,
    :host-context(:root:has(> head > meta[name='color-scheme'][content='dark'])) .to-dark {
      display: none;
    }
    :host-context(:root:has(> head > meta[name='color-scheme'][content='dark'])) .moon,
    :host-context(:root:has(> head > meta[name='color-scheme'][content='dark'])) .to-light {
      display: inline;
    }
    :host-context(:root:has(> head > meta[name='color-scheme'][content='light'])) .moon,
    :host-context(:root:has(> head > meta[name='color-scheme'][content='light'])) .to-light {
      display: none;
    }
    :host-context(:root:has(> head > meta[name='color-scheme'][content='light'])) .sun,
    :host-context(:root:has(> head > meta[name='color-scheme'][content='light'])) .to-dark {
      display: inline;
    }
  `,
})
export class ThemeToggle {
  protected readonly tr = tr;
  private readonly theme = inject(Theme);

  protected toggle(button: HTMLElement): void {
    const { left, top, width, height } = button.getBoundingClientRect();
    this.theme.toggle({ x: left + width / 2, y: top + height / 2 });
  }
}
