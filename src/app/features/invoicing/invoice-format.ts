import { type Source, tr } from '../../core/i18n/tr';
import { TicketAlreadyIssuedError } from '../../afip/wsaa-client';
import { AfipTransportError } from '../../afip/transport';
import { AfipServiceError, AfipSoapFault } from '../../domain/afip/errors';
import type { Invoice } from '../../data/models';
import { TICKET_WAIT_ADVICE } from '../setup/connection-messages';
import { type IssueOutcome, IssueUnknownError, LOCAL_NOTE_CODE, ReceiverIdRequiredError } from './issue-invoice';

export type PaymentMethod = 'efectivo' | 'debito' | 'credito' | 'transferencia' | 'qr';

/** Payment methods offered at checkout; the id is what SaleRepo.setPayment stores. */
export const PAYMENT_METHODS: readonly { id: PaymentMethod; label: Source }[] = [
  { id: 'efectivo', label: 'Efectivo' },
  { id: 'debito', label: 'Débito' },
  { id: 'credito', label: 'Crédito' },
  { id: 'transferencia', label: 'Transferencia' },
  { id: 'qr', label: 'QR' },
];

/** "0003-00000142" (the number part is "nº a asignar" until AFIP assigns one). */
export function formatInvoiceNumber(ptoVta: number, nro: number | null): string {
  return `${String(ptoVta).padStart(4, '0')}-${nro === null ? tr('a asignar') : String(nro).padStart(8, '0')}`;
}

/** yyyy-mm-dd → dd/mm/yyyy */
export function formatIsoDate(iso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

export function invoiceTitle(i: Pick<Invoice, 'kind' | 'letter'>): string {
  return i.kind === 'nc' ? tr('Nota de crédito {0}', i.letter) : tr('Factura {0}', i.letter);
}

/** What went wrong, for the checkout dialog: AFIP codes when there are any. */
export interface IssueProblem {
  title: string;
  messages: { code: number | null; msg: string }[];
  /** False when retrying cannot help (the invoice needs a person to look at it). */
  canRetry: boolean;
}

const fromAfip = (list: { code: number; msg: string }[]) =>
  list.map((m) => ({ code: m.code === LOCAL_NOTE_CODE ? null : m.code, msg: m.msg }));

/** An outcome that is not authorized. */
export function problemForOutcome(out: IssueOutcome): IssueProblem {
  const inv = out.invoice;
  if (out.status === 'needs_review') {
    return {
      title:
        tr('AFIP ya tiene el nº {0} con otros datos, así que esta venta no quedó facturada. Revisalo en Comprobantes: si no es esta venta, marcalo como revisado y volvé a facturarla.', formatInvoiceNumber(inv.ptoVta, inv.nro)),
      messages: inv.reviewNote ? [{ code: null, msg: inv.reviewNote }] : [],
      canRetry: false,
    };
  }
  const messages = fromAfip([...inv.errors, ...inv.observations]);
  return {
    title: tr('AFIP rechazó el comprobante. Corregí el problema y reintentá.'),
    messages: messages.length ? messages : [{ code: null, msg: tr('AFIP no indicó el motivo.') }],
    canRetry: true,
  };
}

export function problemForError(e: unknown): IssueProblem {
  if (e instanceof IssueUnknownError) {
    const nro = formatInvoiceNumber(e.invoice.ptoVta, e.invoice.nro);
    // When the relay refused the check, its advice (clock, certificate) is what fixes it.
    const refused = e.cause instanceof AfipTransportError && e.cause.kind === 'relay_refused' ? [{ code: null, msg: e.cause.message }] : [];
    return {
      title: tr('AFIP no confirmó el comprobante {0}. Reintentá: primero se consulta si quedó autorizado, nunca se pide dos veces.', nro),
      messages: [{ code: null, msg: e.message }, ...refused],
      canRetry: true,
    };
  }
  if (e instanceof ReceiverIdRequiredError) {
    return { title: e.message, messages: [], canRetry: true };
  }
  if (e instanceof AfipServiceError) {
    return { title: tr('AFIP devolvió un error.'), messages: fromAfip(e.errors), canRetry: true };
  }
  if (e instanceof AfipSoapFault) {
    return { title: tr('AFIP devolvió un error.'), messages: [{ code: null, msg: `${e.faultString} (${e.faultCode})` }], canRetry: true };
  }
  if (e instanceof AfipTransportError && e.kind === 'relay_refused') {
    return { title: tr('El relay no envió el pedido a AFIP.'), messages: [{ code: null, msg: e.message }], canRetry: true };
  }
  if (e instanceof AfipTransportError) {
    return { title: tr('No hubo respuesta de AFIP. Revisá la conexión y reintentá.'), messages: [{ code: null, msg: e.message }], canRetry: true };
  }
  if (e instanceof TicketAlreadyIssuedError) {
    return {
      title: tr('AFIP no dio acceso todavía.'),
      messages: [
        { code: null, msg: `${e.message}.` },
        { code: null, msg: tr(TICKET_WAIT_ADVICE) },
      ],
      canRetry: true,
    };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return { title: tr('No se pudo facturar.'), messages: [{ code: null, msg }], canRetry: true };
}
