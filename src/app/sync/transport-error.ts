import { tr } from '../core/i18n/tr';
/**
 * The errors of the sync function's transports (the mailbox, signals and pairing rooms), with their fixed Spanish
 * messages. Never the browser's or the server's own text: a failed fetch says "Failed to fetch", and a server code is
 * not for the cashier.
 *
 * Loaded by the WebRTC browser test as is (memory-signals.ts throws these): no Angular, no imports at all.
 */

/**
 * `no_certificate`: the workspace has none, nothing was sent. `sign_failed`: this device could not sign, nothing was
 * sent. `network`: no answer, or not in time. `refused`: the certificate gate said no (401 with X-Relay-Error).
 * `too_large`: 413, over the server's limit (the engine pushes a bundle again in halves). `cursor_expired`: 410 with
 * X-Relay-Error, the mailbox no longer holds everything after the cursor (its retention is 180 days). `not_found`:
 * 404, a pairing room that is closed, expired or unknown (ROOM_NOT_FOUND), or a route the function does not have
 * (NOT_FOUND). `conflict`: 409, a room another box holds or a full room.
 * `rate_limited`: 429. `http`: any other error status (a 401 without X-Relay-Error is Cloud Run's IAM, not the gate).
 * `bad_response`: not an answer of the function.
 */
export type SyncTransportErrorKind =
  | 'no_certificate'
  | 'sign_failed'
  | 'network'
  | 'refused'
  | 'too_large'
  | 'http'
  | 'bad_response'
  | 'cursor_expired'
  | 'not_found'
  | 'conflict'
  | 'rate_limited';

export class SyncTransportError extends Error {
  constructor(
    readonly kind: SyncTransportErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'SyncTransportError';
  }
}

/** Cajas shows it while this register waits for a resync from another register of the group. */
export const HISTORY_EXPIRED = 'Faltan cambios de más de 180 días: abrí otra caja del grupo para completar la sincronización.';

export const NO_CERTIFICATE =
  'Para sincronizar las cajas hace falta el certificado de este espacio de trabajo. Completá el asistente en Configuración.';
export const SIGN_FAILED =
  'No se pudo firmar el pedido con la clave de este dispositivo. Recargá la página; si sigue pasando, revisá el certificado en Configuración.';
export const NETWORK = 'No se pudo conectar con el servidor de sincronización. Revisá la conexión a internet y probá de nuevo.';
export const TIMEOUT = 'El servidor de sincronización tardó demasiado en responder. Se vuelve a intentar en unos segundos.';
export const TOO_LARGE = 'Un cambio de esta caja es demasiado grande para el servidor de sincronización, así que no se pudo enviar.';
/** A 404 on the mailbox or signals route: the function does not have that route (an older deploy, say). */
export const NOT_FOUND = 'El servidor de sincronización respondió que no encontró lo pedido (error 404).';
/** A 404 from a pairing room, both sides: closed, expired, or never opened (a wrong code gives an unknown room). */
export const ROOM_NOT_FOUND = 'No hay un emparejamiento abierto con este código de vinculación.';
/** Only pairing rooms answer 409: a room another box holds (`room_taken`) or one that took its 20 signals (`room_full`). */
export const CONFLICT = 'El emparejamiento está en uso en otra caja o ya no admite más mensajes. Probá emparejar de nuevo en unos minutos.';
/** 429: the next cycle (or poll) tries again by itself, at its own pace. */
export const RATE_LIMITED = 'El servidor de sincronización recibió demasiados pedidos seguidos. La sincronización se vuelve a intentar sola.';
export const BAD_RESPONSE = 'La respuesta del servidor de sincronización no tiene el formato esperado.';

/** Any other error status. */
export function httpErrorMessage(status: number): string {
  return tr('El servidor de sincronización respondió con el error {0}.', status);
}