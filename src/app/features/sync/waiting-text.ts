import { type Source } from '../../core/i18n/tr';
import type { SyncWaiting } from '../../sync/sync-service';

/** What Cajas and the live panel say while this register waits (SyncService.waiting) instead of syncing. */
export const WAITING_TEXT: Record<NonNullable<SyncWaiting>, Source> = {
  certificate: 'Esta caja espera su certificado para sincronizar.',
  punto_venta: 'Esta caja espera su punto de venta para sincronizar.',
};
