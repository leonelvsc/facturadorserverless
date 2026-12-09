import * as pkijs from 'pkijs';

let installed = false;

/** Points PKI.js at the platform WebCrypto (works with non-extractable keys). Idempotent. */
export function ensurePkiEngine(): void {
  if (installed) return;
  pkijs.setEngine(
    'facturador',
    new pkijs.CryptoEngine({ name: 'facturador', crypto: globalThis.crypto }),
  );
  installed = true;
}
