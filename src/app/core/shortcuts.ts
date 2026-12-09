import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject } from '@angular/core';

export type ShortcutCombo =
  | 'F2' | 'F3' | 'F4' | 'F9' | 'F10' | 'Escape'
  | 'Alt+1' | 'Alt+2' | 'Alt+3' | 'Alt+4' | 'Alt+5' | 'Alt+6';

type Handler = (e: KeyboardEvent) => void;

const F_KEYS = new Set(['F2', 'F3', 'F4', 'F9', 'F10']);

/** Normalizes an event to a combo. Alt+digit uses the physical key because Alt changes `key` on many layouts. */
function comboOf(e: KeyboardEvent): ShortcutCombo | null {
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const m = /^Digit([1-6])$/.exec(e.code);
    return m ? (`Alt+${m[1]}` as ShortcutCombo) : null;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (F_KEYS.has(e.key) || e.key === 'Escape') return e.key as ShortcutCombo;
  return null;
}

/** Global keyboard shortcuts. The most recently registered handler of a combo is the only one that runs. */
@Service()
export class Shortcuts {
  private readonly stacks = new Map<ShortcutCombo, { handler: Handler }[]>();

  constructor() {
    const doc = inject(DOCUMENT);
    const onKeyDown = (e: KeyboardEvent) => this.dispatch(e);
    doc.addEventListener('keydown', onKeyDown);
    inject(DestroyRef).onDestroy(() => doc.removeEventListener('keydown', onKeyDown));
  }

  /** Returns the function that unregisters this handler (safe to call twice). */
  register(combo: ShortcutCombo, handler: Handler): () => void {
    const entry = { handler };
    const stack = this.stacks.get(combo) ?? [];
    this.stacks.set(combo, [...stack, entry]);
    return () => {
      const current = this.stacks.get(combo) ?? [];
      this.stacks.set(combo, current.filter((x) => x !== entry));
    };
  }

  private dispatch(e: KeyboardEvent): void {
    const combo = comboOf(e);
    if (!combo) return;
    const top = this.stacks.get(combo)?.at(-1);
    if (!top) return;
    if (F_KEYS.has(combo)) e.preventDefault();
    top.handler(e);
  }
}
