import { tr } from '../../core/i18n/tr';
import type { Cierre } from '../../data/models';
import { NO_PAYMENT_KEY } from '../../domain/caja';
import { formatArs } from '../../domain/money';
import { PAYMENT_METHODS } from '../invoicing/invoice-format';

/** The label of a `byPayment` key: the payment method's name, "Sin medio de pago", or the key itself if unknown. */
export function paymentLabel(key: string): string {
  if (key === NO_PAYMENT_KEY) return tr('Sin medio de pago');
  const method = PAYMENT_METHODS.find((m) => m.id === key);
  return method ? tr(method.label) : key;
}

const DATE_TIME = new Intl.DateTimeFormat('es-AR', {
  timeZone: 'America/Argentina/Buenos_Aires',
  dateStyle: 'short',
  timeStyle: 'short',
  hourCycle: 'h23',
});

/** An ISO 8601 instant as an Argentine date and time on a 24-hour clock, such as "7/12/26, 23:05". */
export function formatDateTimeAr(iso: string): string {
  return DATE_TIME.format(new Date(iso));
}

/**
 * The status line after closing, on every screen that hosts the closing dialog. `changed`: the saved totals differ
 * from what the dialog showed, so the saved total and efectivo are spelled out.
 */
export function cajaClosedMessage({ cierre, changed }: { cierre: Cierre; changed: boolean }): string {
  const done = tr('Caja cerrada: cierre nº {0}.', cierre.numero);
  if (!changed) return done;
  return tr('{0} Los totales cambiaron mientras confirmabas: se guardó un total de {1} y quedaron {2} de efectivo.', done, formatArs(cierre.totals.total), formatArs(cierre.efectivoFinal));
}
