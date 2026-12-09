import { tr } from '../../core/i18n/tr';
import type { Invoice } from '../../data/models';

/**
 * The "Caja" column: "Esta caja" for this register's own invoices (whatever their punto de venta); a copy is named
 * by the register that wrote it, else by the other registers announcing its punto de venta, else by that number.
 */
export function registerLabel(
  i: Pick<Invoice, 'ptoVta' | 'syncedFrom'>,
  registers: readonly { registerId: string; name: string; puntoVenta: number | null; self: boolean }[],
): string {
  if (i.syncedFrom === null) return tr('Esta caja');
  const writer = registers.find((r) => r.registerId === i.syncedFrom);
  if (writer) return writer.name;
  const names = registers.filter((r) => !r.self && r.puntoVenta === i.ptoVta).map((r) => r.name);
  return names.length ? names.join(', ') : tr('Punto de venta {0}', String(i.ptoVta).padStart(4, '0'));
}
