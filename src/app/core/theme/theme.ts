import { DOCUMENT, DestroyRef, Service, computed, inject, signal } from '@angular/core';

export type ColorScheme = 'light' | 'dark';

/** localStorage key of the visitor's choice; the inline script in index.html reads it too. */
export const COLOR_SCHEME_KEY = 'fac.color-scheme';

/** How long the new theme takes to spread from the button to the farthest corner. */
export const REVEAL_MS = 450;

const DARK_QUERY = '(prefers-color-scheme: dark)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
/** The `<meta name="color-scheme">` content that follows the system. */
const FOLLOW_SYSTEM = 'light dark';

const asScheme = (value: string | null | undefined): ColorScheme | null => (value === 'light' || value === 'dark' ? value : null);

/**
 * The light/dark theme. `<meta name="color-scheme">` is the source of truth: `light dark` follows the system, `light` or
 * `dark` pins a scheme, and tokens.css maps it to the `color-scheme` property. The visitor's choice is kept in localStorage
 * and put back before the first paint by the inline script in index.html, so the page never flashes the other theme.
 *
 * Two states: following the system, or the opposite of it, stored literally. A toggle switches to the opposite of the
 * scheme on screen; when that is what the system prefers anyway, the stored choice is removed instead. A stored choice is
 * never removed because the system later comes to match it (many systems switch by time of day).
 */
@Service()
export class Theme {
  private readonly document = inject(DOCUMENT);
  private readonly view = this.document.defaultView;
  private readonly systemDark = signal(this.matches(DARK_QUERY));
  private readonly applied = signal<ColorScheme | null>(this.readStored());
  /** The latest toggle's choice: it runs ahead of `applied` while a view transition waits to swap the page. */
  private target = this.applied();

  /** The stored choice, or null while the theme follows the system. */
  readonly override = this.applied.asReadonly();
  /** Whether the page shows dark: the stored choice if there is one, else the system's. */
  readonly dark = computed(() => {
    const override = this.applied();
    return override ? override === 'dark' : this.systemDark();
  });

  constructor() {
    const view = this.view;
    if (!view) return;
    this.apply(this.target);
    const media = view.matchMedia?.(DARK_QUERY);
    const onSystem = (e: MediaQueryListEvent) => this.systemDark.set(e.matches);
    media?.addEventListener('change', onSystem);
    // A choice made in another tab.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== COLOR_SCHEME_KEY && e.key !== null) return;
      this.target = asScheme(e.newValue);
      this.apply(this.target);
    };
    view.addEventListener('storage', onStorage);
    inject(DestroyRef).onDestroy(() => {
      media?.removeEventListener('change', onSystem);
      view.removeEventListener('storage', onStorage);
    });
  }

  /**
   * Switches to the opposite of the scheme on screen. With motion allowed and the View Transitions API there, the new theme
   * spreads in a circle from `origin` (viewport coordinates, the middle by default); otherwise it switches at once.
   */
  toggle(origin?: { x: number; y: number }): void {
    const systemDark = this.systemDark();
    const showsDark = this.target ? this.target === 'dark' : systemDark;
    const next: ColorScheme = showsDark ? 'light' : 'dark';
    this.target = next === (systemDark ? 'dark' : 'light') ? null : next;
    this.store(this.target);

    if (this.matches(REDUCED_MOTION_QUERY) || typeof this.document.startViewTransition !== 'function') {
      this.apply(this.target);
      return;
    }
    // The update applies the latest choice, so a transition that a newer click skips still lands on the last one asked for.
    const transition = this.document.startViewTransition(() => this.apply(this.target));
    transition.ready.then(
      () => this.reveal(origin),
      () => undefined, // Skipped (another transition started, or the tab was hidden): the scheme is applied anyway.
    );
  }

  private matches(query: string): boolean {
    return this.view?.matchMedia?.(query).matches ?? false;
  }

  private readStored(): ColorScheme | null {
    try {
      return asScheme(this.view?.localStorage.getItem(COLOR_SCHEME_KEY));
    } catch {
      // Storage is blocked: the meta holds whatever this page view has applied.
      return asScheme(this.meta()?.content);
    }
  }

  private store(scheme: ColorScheme | null): void {
    try {
      if (scheme) this.view?.localStorage.setItem(COLOR_SCHEME_KEY, scheme);
      else this.view?.localStorage.removeItem(COLOR_SCHEME_KEY);
    } catch {
      // Storage is blocked: the choice still applies for this visit.
    }
  }

  private meta(): HTMLMetaElement | null {
    return this.document.head.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  }

  /** Writes the scheme to the meta (the CSS follows it), then to the signal. */
  private apply(scheme: ColorScheme | null): void {
    const meta = this.meta();
    if (meta) meta.content = scheme ?? FOLLOW_SYSTEM;
    this.applied.set(scheme);
  }

  /** Grows the new theme's snapshot from `origin` to the farthest corner of the viewport. */
  private reveal(origin?: { x: number; y: number }): void {
    const view = this.view;
    if (!view) return;
    const { innerWidth: width, innerHeight: height } = view;
    const { x, y } = origin ?? { x: width / 2, y: height / 2 };
    const radius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y));
    this.document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: REVEAL_MS, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' },
    );
  }
}
