import { APP_VERSION } from '../../core/app-version';
import type { DatabaseLike } from '../../data/database';
import type { Company } from '../../data/models';
import { CajaRepo } from '../../data/repos/caja-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SyncRepo } from '../../data/repos/sync-repo';
import type { LiveStatus } from './live-messages';

/**
 * This register's live state, as its `have` carries it every 5 seconds (spec "Live panel"): the open caja of the
 * company's environment (null while it has no comprobante), its latest own authorized invoice, the own changes not in
 * the mailbox yet, and the app version. Reads only. Never log it: it names the register and its takings.
 */
export async function readLiveStatus(
  db: DatabaseLike,
  company: Company,
  registerName: string,
  puntoVenta: number | null,
  visible: boolean,
): Promise<LiveStatus> {
  const [caja, last, pending] = await Promise.all([
    new CajaRepo(db).open(company.environment),
    new InvoiceRepo(db).lastAuthorized(company.environment),
    new SyncRepo(db).pendingCount(),
  ]);
  return {
    name: registerName,
    puntoVenta,
    caja: caja.totals.count === 0 ? null : { comprobantes: caja.totals.count, total: caja.totals.total, efectivoEnCaja: caja.efectivo.enCaja },
    lastInvoice: last === null ? null : { ptoVta: last.ptoVta, nro: last.nro, at: last.createdAt },
    pending,
    environment: company.environment,
    visible,
    version: APP_VERSION,
  };
}
