/**
 * The `setting` (true) a register that joined by pairing keeps until the cashier chooses its punto de venta: the company
 * row needs one (`not null`), so the pairing saves the company form's first-time default 1 with this mark, and the
 * punto de venta picker deletes it in the same transaction that saves the real one. While it exists, the register waits
 * (SyncService.waiting): no cycle, no live mesh, no punto de venta announced, and nothing is invoiced.
 *
 * Its own module, without imports: the workspace (in the initial bundle) reads it without pulling in the sync log.
 */
export const PV_PENDING_SETTING = 'sync.punto_venta_pending';
