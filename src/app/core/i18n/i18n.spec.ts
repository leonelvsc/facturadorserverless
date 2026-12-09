/// <reference types="node" />
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TestBed } from '@angular/core/testing';
import { en } from './en';
import { LANG_STORAGE_KEY, lang, setLang, startLang, startingLang } from './lang';
import { LangToggle } from './lang-toggle';
import { type Source, tr } from './tr';

const SALE = 'Venta' satisfies Source;
const FOLDER = 'Listo: {0}' satisfies Source;

describe('i18n', () => {
  afterEach(async () => {
    await setLang('es');
    localStorage.removeItem(LANG_STORAGE_KEY);
    history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  it('is Spanish until told otherwise: tr() gives the source text, with its arguments in place', () => {
    expect(lang()).toBe('es');
    expect(tr(SALE)).toBe('Venta');
    expect(tr(FOLDER, 'a {0}.sql')).toBe('Listo: a {0}.sql');
    expect(tr(FOLDER, null)).toBe('Listo: ');
  });

  it('setLang changes every tr() at once, the page language, and what the next visit starts with', async () => {
    await setLang('en');
    expect(lang()).toBe('en');
    expect(tr(SALE)).toBe('Sale');
    expect(tr(FOLDER, 'a.sql')).toBe('Done: a.sql');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('en');

    await setLang('es');
    expect(tr(SALE)).toBe('Venta');
    expect(document.documentElement.lang).toBe('es-AR');
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('es');
  });

  it('a source with a context shows without it in Spanish', () => {
    const withContext = Object.keys(en).filter((k) => k.includes('@@')) as Source[];
    expect(withContext.length).toBeGreaterThan(0);
    for (const k of withContext) expect(tr(k)).toBe(k.split('@@')[0]);
  });

  it('every English text takes the same arguments as its source and keeps its outer spaces', () => {
    const args = (s: string) => [...s.matchAll(/\{\d\}/g)].map((m) => m[0]).sort();
    for (const [source, text] of Object.entries(en)) {
      expect(args(text), source).toEqual(args(source));
      expect(text.startsWith(' '), source).toBe(source.startsWith(' '));
      expect(text.trim(), source).not.toBe('');
    }
  });

  it('no English text is left over from a source the app no longer uses', () => {
    const root = join(process.cwd(), 'src/app');
    const app = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(ts|html)$/.test(f) && !f.endsWith('.spec.ts') && !f.endsWith('en.ts'))
      .map((f) => readFileSync(join(root, f), 'utf8'))
      .join('\n');
    const unused = Object.keys(en).filter((k) => !app.includes(`'${k.replaceAll("'", "\\'")}'`));
    expect(unused).toEqual([]);
  });

  it('a change still loading its texts does not undo a later one', async () => {
    await Promise.all([setLang('en'), setLang('es')]);
    expect(lang()).toBe('es');
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('es');
  });

  it('the toggle offers the other language in its own words, and changes to it', async () => {
    const fixture = TestBed.createComponent(LangToggle);
    await fixture.whenStable();
    const button = (fixture.nativeElement as HTMLElement).querySelector('button')!;
    expect([button.textContent, button.lang, button.getAttribute('aria-label')]).toEqual(['English', 'en', 'Switch to English']);

    button.click();
    await vi.waitFor(() => expect(lang()).toBe('en'));
    await fixture.whenStable();
    expect([button.textContent, button.lang, button.getAttribute('aria-label')]).toEqual(['Español', 'es', 'Cambiar a español']);

    button.click();
    await vi.waitFor(() => expect(lang()).toBe('es'));
  });

  it("starts in a link's language, else the stored choice, else Spanish for a browser that prefers Spanish and English for the rest", () => {
    expect(startingLang('en', 'es', ['es-AR'])).toBe('en');
    expect(startingLang('es', 'en', ['en-US'])).toBe('es');
    expect(startingLang('fr', 'en', ['es-AR'])).toBe('en');
    expect(startingLang(null, 'x', ['es-419', 'en'])).toBe('es');
    expect(startingLang(null, null, ['ES'])).toBe('es');
    expect(startingLang(null, null, ['en-US', 'es'])).toBe('en');
    expect(startingLang(null, null, ['pt-BR'])).toBe('en');
    expect(startingLang(null, null, [])).toBe('en');
  });

  it('a ?lang= link is a choice: it is stored and leaves the address, so the toggle is not undone by a reload', async () => {
    history.replaceState(null, '', '/instalar?a=1&lang=en#x');
    await startLang();
    expect(lang()).toBe('en');
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('en');
    expect(location.pathname + location.search + location.hash).toBe('/instalar?a=1#x');
  });

  it("the browser's language is not stored: only a choice is", async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
    await startLang();
    expect(lang()).toBe('en');
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBeNull();
  });

  it('another tab that changes the language changes this one', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['es-AR']);
    await startLang();
    window.dispatchEvent(new StorageEvent('storage', { key: LANG_STORAGE_KEY, newValue: 'en' }));
    await vi.waitFor(() => expect(lang()).toBe('en'));
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'es' }));
    expect(lang()).toBe('en');
  });

  it('works with storage blocked', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    await setLang('en');
    expect(lang()).toBe('en');
  });
});
