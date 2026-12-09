import { InjectionToken } from '@angular/core';
import { KeyStore } from '../crypto/key-store';

/** The app-wide KeyStore (IndexedDB `facturador-keys`); tests provide one over a throwaway database. */
export const KEY_STORE = new InjectionToken<KeyStore>('KEY_STORE', {
  providedIn: 'root',
  factory: () => new KeyStore(),
});
