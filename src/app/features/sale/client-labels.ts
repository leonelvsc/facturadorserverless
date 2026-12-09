import { type Source, tr } from '../../core/i18n/tr';
import type { Client } from '../../data/models';
import { CONDICIONES_IVA_RECEPTOR, DOC_TIPO } from '../../domain/afip-codes';
import { formatCuit } from '../../domain/cuit';

/** "CUIT 30-70000001-6", "DNI 30.111.222", or null for an anonymous consumidor final. */
export function documentLabel(c: Pick<Client, 'docTipo' | 'docNro'>): string | null {
  if (c.docTipo === DOC_TIPO.CUIT) return `CUIT ${formatCuit(c.docNro)}`;
  if (c.docTipo === DOC_TIPO.CUIL) return `CUIL ${formatCuit(c.docNro)}`;
  if (c.docTipo === DOC_TIPO.DNI) return `DNI ${c.docNro.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
  return null;
}

/** AFIP's name for a receiver condition (CondicionIVAReceptorId): as it is on an invoice, tr() it on screen. */
export function conditionLabel(id: number | undefined): Source {
  return CONDICIONES_IVA_RECEPTOR.find((c) => c.id === id)?.label ?? 'Consumidor Final';
}

/** The name an anonymous buyer has in the database and on an invoice, in either language. */
export const ANONYMOUS_NAME = 'Consumidor final';

/** A client's name on screen: an anonymous buyer (or none) in the current language, anyone else as written. */
export function clientName(razonSocial: string | undefined): string {
  return razonSocial === undefined || razonSocial === ANONYMOUS_NAME ? tr(ANONYMOUS_NAME) : razonSocial;
}
