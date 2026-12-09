import { computed, signal } from '@angular/core';
import { type English, readEnglishFrom } from './tr';

/** The language of the whole app, the same in every tab: which one it starts in, and changing it. */

export type Lang = 'es' | 'en';

export const LANG_STORAGE_KEY = 'fac.lang';

/** The English texts while the app is in English; null in Spanish. */
const english = signal<English | null>(null);
readEnglishFrom(english);

export const lang = computed<Lang>(() => (english() === null ? 'es' : 'en'));

const isLang = (v: unknown): v is Lang => v === 'es' || v === 'en';

/** The language a visit starts in: a link's `?lang=`, the stored choice, or the browser's first language. */
export function startingLang(asked: string | null, stored: string | null, languages: readonly string[]): Lang {
  if (isLang(asked)) return asked;
  if (isLang(stored)) return stored;
  return languages[0]?.split('-', 1)[0].toLowerCase() === 'es' ? 'es' : 'en';
}

/** Counts the changes, so that one still loading its texts does not undo a later one. */
let changes = 0;

async function show(to: Lang): Promise<void> {
  const change = ++changes;
  const texts = to === 'en' ? (await import('./en')).en : null;
  if (change !== changes) return;
  english.set(texts);
  document.documentElement.lang = to === 'en' ? 'en' : 'es-AR';
}

function store(choice: Lang): void {
  try {
    localStorage.setItem(LANG_STORAGE_KEY, choice);
  } catch {
    // Storage is blocked: the choice lasts until the next reload.
  }
}

/** Changes the language of the whole app and remembers it. Rejects, changing nothing, when the texts cannot load. */
export async function setLang(to: Lang): Promise<void> {
  await show(to);
  store(lang());
}

/** Before the app starts: shows its starting language and follows the other tabs' choice. Never rejects. */
export async function startLang(): Promise<void> {
  const url = new URL(location.href);
  const asked = url.searchParams.get('lang');
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(LANG_STORAGE_KEY);
  } catch {
    // Storage is blocked.
  }
  if (isLang(asked)) {
    store(asked);
    url.searchParams.delete('lang');
    history.replaceState(history.state, '', url);
  }
  window.addEventListener('storage', (e) => {
    if (e.key === LANG_STORAGE_KEY && isLang(e.newValue)) void show(e.newValue).catch(() => undefined);
  });
  // Without the English texts (offline on a first visit), the app starts in Spanish.
  await show(startingLang(asked, stored, navigator.languages ?? [])).catch(() => undefined);
}
