// Only the type: the English texts load when someone uses them (lang.ts).
import type { en } from './en';

/**
 * The app's texts in two languages. Spanish is written where it is used and doubles as the key of its English text in
 * en.ts: `tr('Guardar')`, `tr('Carpeta actual: {0}', name)`. A text without English does not compile.
 *
 * A template or computed that calls tr() follows the language (lang.ts keeps it in a signal); a message already kept in a
 * signal, an error or the database stays as it was said.
 *
 * Not translated: what is printed (invoices and tickets, which are fiscal documents), what AFIP answers, and the
 * business's own data. Amounts and dates are written the Argentine way in both languages, as they are typed and printed.
 *
 * No Angular here: the domain, sync and AFIP modules word their own errors, and some of them run outside the app.
 */

/** A Spanish text that has its English. `@@` starts a note that tells apart two uses of one word; it is never shown. */
export type Source = keyof typeof en;

export type English = Readonly<Record<Source, string>>;

let english: () => English | null = () => null;

/** lang.ts says where the English texts are while the app is in English (null: it is in Spanish). */
export function readEnglishFrom(source: () => English | null): void {
  english = source;
}

/** `source` in the current language, with each `{n}` replaced by the nth argument (nothing for null, as in a template). */
export function tr(source: Source, ...args: readonly (string | number | null | undefined)[]): string {
  const text = english()?.[source] ?? source.split('@@', 1)[0];
  return args.length === 0 ? text : text.replace(/\{(\d)\}/g, (_, n: string) => String(args[Number(n)] ?? ''));
}
