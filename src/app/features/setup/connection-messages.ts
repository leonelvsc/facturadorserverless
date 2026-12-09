import { tr } from '../../core/i18n/tr';
import { AfipEnv, AfipTransportError } from '../../afip/transport';
import { TicketAlreadyIssuedError } from '../../afip/wsaa-client';
import { AfipServiceError, AfipSoapFault } from '../../domain/afip/errors';

export interface ConnectionContext {
  env: AfipEnv;
  /** The certificate's alias (CN), when known. */
  alias: string | null;
}

/**
 * Ruling 9: what to do when AFIP refuses a new access ticket (coe.alreadyAuthenticated), for example right after
 * restoring a backup on another device. Shared by the connection test and the checkout.
 */
export const TICKET_WAIT_ADVICE =
  'Esperá a que venza (como máximo 12 h) o, para no esperar, generá un certificado nuevo con otro alias en la sección Certificado de Configuración.';

/** WSFE errors that mean the token's certificate may not act for the CUIT (missing delegation). */
const WSFE_AUTH_CODES = new Set([600, 601]);

function delegation({ env, alias }: ConnectionContext): string {
  const who = alias ? tr('al alias «{0}»', alias) : tr('al alias del certificado');
  return env === 'homo'
    ? tr('El certificado no tiene autorizado el servicio de facturación. En WSASS, usá «Crear autorización a servicio» para autorizar wsfe {0} y volvé a probar.', who)
    : tr('El certificado no tiene autorizado el servicio de facturación. En el «Administrador de Relaciones de Clave Fiscal», creá una nueva relación que delegue el servicio wsfe (Facturación electrónica) {0} y volvé a probar.', who);
}

/**
 * Spanish guidance for a failed connection step (Ruling 6). Known WSAA and WSFE faults say what to do;
 * anything else shows AFIP's code and message.
 */
export function explainConnectionError(e: unknown, ctx: ConnectionContext): string {
  if (
    e instanceof TicketAlreadyIssuedError ||
    (e instanceof AfipSoapFault && e.faultCode.endsWith('coe.alreadyAuthenticated'))
  ) {
    return tr('AFIP ya entregó un ticket de acceso para este certificado en las últimas horas y no da otro hasta que venza. {0}', tr(TICKET_WAIT_ADVICE));
  }
  if (e instanceof AfipSoapFault) {
    const code = `(${e.faultCode}: ${e.faultString})`;
    if (e.faultCode.endsWith('cms.cert.untrusted')) {
      return tr('AFIP no reconoce el certificado: no lo emitió AFIP. Subí el .crt que te dio AFIP para este alias, no un certificado autofirmado ni uno de otro entorno. {0}', code);
    }
    if (e.faultCode.endsWith('cms.cert.expired')) {
      return tr('El certificado venció. Generá uno nuevo desde este asistente. {0}', code);
    }
    if (e.faultCode.endsWith('coe.notAuthorized')) return `${delegation(ctx)} ${code}`;
    return tr('AFIP respondió {0}: {1}', e.faultCode, e.faultString);
  }
  if (e instanceof AfipServiceError) {
    const detail = e.errors.map((x) => `${x.code}: ${x.msg}`).join('; ');
    if (e.errors.some((x) => WSFE_AUTH_CODES.has(x.code))) return `${delegation(ctx)} (${detail})`;
    return tr('AFIP respondió {0}', detail || e.message);
  }
  if (e instanceof AfipTransportError) {
    // The relay's certificate gate refused it (or it could not be signed): its message already says what to do.
    if (e.kind === 'relay_refused') return e.message;
    return tr('No se pudo hablar con AFIP: {0}', e.message);
  }
  return e instanceof Error ? e.message : String(e);
}
