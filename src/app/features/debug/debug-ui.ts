import { Service, WritableSignal, effect, signal } from '@angular/core';

const STORAGE_KEY = 'fac.debug';

/** Whether the debug drawer is open; persisted in localStorage `fac.debug`. */
@Service()
export class DebugUi {
  readonly open: WritableSignal<boolean> = signal(DebugUi.stored());

  constructor() {
    effect(() => {
      const on = this.open();
      try {
        if (on) localStorage.setItem(STORAGE_KEY, '1');
        else localStorage.removeItem(STORAGE_KEY);
      } catch {
        // storage unavailable (private mode): the switch still works for this session
      }
    });
  }

  private static stored(): boolean {
    try {
      return localStorage.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }
}
