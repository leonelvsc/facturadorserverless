import { Component, computed, signal } from '@angular/core';
import { type Lang, lang, setLang } from './lang';

/** The other language, in its own words (the button carries its `lang`, so a screen reader says them right). */
const OTHER: Record<Lang, { to: Lang; label: string; ariaLabel: string; failed: string }> = {
  es: { to: 'en', label: 'English', ariaLabel: 'Switch to English', failed: 'English could not load. Check the connection and try again.' },
  en: { to: 'es', label: 'Español', ariaLabel: 'Cambiar a español', failed: 'No se pudo cambiar a español. Probá de nuevo.' },
};

/** The button that changes the language of the whole app, in the top bar and on the landing page. */
@Component({
  selector: 'app-lang-toggle',
  template: `
    <button type="button" [attr.lang]="other().to" [attr.aria-label]="other().ariaLabel" (click)="toggle()">{{ other().label }}</button>
    <span class="failed" role="alert" [attr.lang]="other().to">{{ failed() ? other().failed : '' }}</span>
  `,
  styles: `
    :host {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    button {
      border: 1px solid var(--rule);
      background: var(--sheet-raised);
      color: var(--ink);
      border-radius: 8px;
      padding: 6px 12px;
      font: 600 13px var(--font-text);
      cursor: pointer;
    }
    .failed {
      color: var(--alert);
      font-size: 13px;
    }
    .failed:empty {
      display: none;
    }
  `,
})
export class LangToggle {
  protected readonly other = computed(() => OTHER[lang()]);
  protected readonly failed = signal(false);

  protected async toggle(): Promise<void> {
    this.failed.set(false);
    try {
      await setLang(this.other().to);
    } catch {
      this.failed.set(true);
    }
  }
}
