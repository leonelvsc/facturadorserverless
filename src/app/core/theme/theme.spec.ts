import { TestBed } from '@angular/core/testing';
import { setLang } from '../i18n/lang';
import { COLOR_SCHEME_KEY, Theme } from './theme';
import { ThemeToggle } from './theme-toggle';

/** A system whose dark preference the test sets, and that says so to whoever listens. */
function fakeSystem(dark: boolean) {
  const listeners = new Set<(e: MediaQueryListEvent) => void>();
  const list = (query: string) =>
    ({
      get matches() {
        return query.includes('dark') ? dark : false;
      },
      addEventListener: (_: string, l: (e: MediaQueryListEvent) => void) => query.includes('dark') && listeners.add(l),
      removeEventListener: (_: string, l: (e: MediaQueryListEvent) => void) => listeners.delete(l),
    }) as unknown as MediaQueryList;
  vi.stubGlobal('matchMedia', vi.fn(list));
  return (to: boolean) => {
    dark = to;
    for (const l of listeners) l({ matches: to } as MediaQueryListEvent);
  };
}

const meta = () => document.head.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')!;

describe('Theme', () => {
  beforeEach(() => {
    localStorage.clear();
    document.head.querySelector('meta[name="color-scheme"]')?.remove();
    document.head.insertAdjacentHTML('beforeend', '<meta name="color-scheme" content="light dark">');
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await setLang('es');
  });

  it('follows the system until told otherwise', () => {
    fakeSystem(true);
    const theme = TestBed.inject(Theme);
    expect([theme.override(), theme.dark(), meta().content]).toEqual([null, true, 'light dark']);
  });

  it('a toggle pins the opposite of what shows; the next one, back to the system, stores nothing', () => {
    fakeSystem(false);
    const theme = TestBed.inject(Theme);
    theme.toggle();
    expect([theme.dark(), meta().content, localStorage.getItem(COLOR_SCHEME_KEY)]).toEqual([true, 'dark', 'dark']);
    theme.toggle();
    expect([theme.dark(), meta().content, localStorage.getItem(COLOR_SCHEME_KEY)]).toEqual([false, 'light dark', null]);
  });

  it('keeps a choice when the system comes to match it, and the next toggle goes the other way', () => {
    const setSystem = fakeSystem(false);
    const theme = TestBed.inject(Theme);
    theme.toggle(); // dark, pinned
    setSystem(true); // the system turns dark too (at sunset, say)
    setSystem(false);
    expect([theme.dark(), localStorage.getItem(COLOR_SCHEME_KEY)]).toEqual([true, 'dark']);
    theme.toggle();
    expect([theme.dark(), meta().content, localStorage.getItem(COLOR_SCHEME_KEY)]).toEqual([false, 'light dark', null]);
  });

  it('starts from the stored choice, and follows another tab', () => {
    fakeSystem(false);
    localStorage.setItem(COLOR_SCHEME_KEY, 'dark');
    const theme = TestBed.inject(Theme);
    expect([theme.override(), meta().content]).toEqual(['dark', 'dark']);
    window.dispatchEvent(new StorageEvent('storage', { key: COLOR_SCHEME_KEY, newValue: null }));
    expect([theme.override(), theme.dark(), meta().content]).toEqual([null, false, 'light dark']);
  });

  it('with storage blocked the choice still applies', () => {
    fakeSystem(false);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    const theme = TestBed.inject(Theme);
    theme.toggle();
    expect([theme.dark(), meta().content]).toEqual([true, 'dark']);
  });

  it('spreads the new theme from the button through a view transition, unless motion is reduced', async () => {
    fakeSystem(false);
    const animate = vi.fn();
    document.documentElement.animate = animate;
    const start = vi.fn((update: () => void) => {
      update();
      return { ready: Promise.resolve() } as unknown as ViewTransition;
    });
    document.startViewTransition = start as unknown as Document['startViewTransition'];
    try {
      TestBed.inject(Theme).toggle({ x: 10, y: 20 });
      await Promise.resolve();
      expect(meta().content).toBe('dark');
      expect(animate).toHaveBeenCalledWith(
        { clipPath: [expect.stringContaining('circle(0px at 10px 20px)'), expect.stringMatching(/^circle\([\d.]+px at 10px 20px\)$/)] },
        expect.objectContaining({ pseudoElement: '::view-transition-new(root)' }),
      );
    } finally {
      delete (document as Partial<Document>).startViewTransition;
    }
  });

  it('the button names what it does, in both languages, and switches the theme', async () => {
    fakeSystem(false);
    const fixture = TestBed.createComponent(ThemeToggle);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const labels = () => [...el.querySelectorAll('button span')].map((s) => s.textContent?.trim());
    expect(labels()).toEqual(['Cambiar al tema oscuro', 'Cambiar al tema claro']);
    el.querySelector('button')!.click();
    expect(meta().content).toBe('dark');
    await setLang('en');
    await fixture.whenStable();
    expect(labels()).toEqual(['Switch to dark theme', 'Switch to light theme']);
  });
});
