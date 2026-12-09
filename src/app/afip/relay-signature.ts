import { tr } from '../core/i18n/tr';
import { SIGNING_ALGORITHM } from '../crypto/keys';
import { pemToDer, toBase64, toHex } from '../crypto/pem';
import { AfipRequest, AfipTransport, AfipTransportError } from './transport';

/**
 * The relay's certificate gate, browser side. Every request to
 * the relay is signed with the workspace's non-extractable key; the relay forwards it only if the certificate was
 * issued by AFIP for the target's environment. Keep RELAY_SIGNATURE_VERSION and the input in step with
 * functions/src/signature.ts (both test suites share one test vector).
 */
export const RELAY_SIGNATURE_VERSION = 'facturador-relay-v2';

export interface RelaySigner {
  privateKey: CryptoKey;
  certificatePem: string;
}

export type RelayAuthHeaders = Record<'X-Relay-Cert' | 'X-Relay-Time' | 'X-Relay-Signature', string>;

const enc = new TextEncoder();

/** `target` is an AfipTarget, or `sync-<env>` for the sync mailbox; `action` is the SOAPAction, or `METHOD pathWithQuery`. */
export async function relaySigningInput(target: string, soapAction: string, time: string, body: string): Promise<string> {
  const hash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(body))));
  return `${RELAY_SIGNATURE_VERSION}\n${target}\n${soapAction}\n${time}\n${hash}`;
}

export async function signRequest(target: string, action: string, body: string, signer: RelaySigner, now: Date): Promise<RelayAuthHeaders> {
  const time = String(now.getTime());
  const input = enc.encode(await relaySigningInput(target, action, time, body));
  const signature = new Uint8Array(await crypto.subtle.sign(SIGNING_ALGORITHM, signer.privateKey, input));
  return {
    'X-Relay-Cert': toBase64(pemToDer(signer.certificatePem)),
    'X-Relay-Time': time,
    'X-Relay-Signature': toBase64(signature),
  };
}

export function signRelayRequest(req: AfipRequest, signer: RelaySigner, now: Date): Promise<RelayAuthHeaders> {
  return signRequest(req.target, req.soapAction, req.body, signer, now);
}

const NO_CERTIFICATE =
  'Para hablar con AFIP hace falta el certificado de este espacio de trabajo. Completá el asistente en Configuración.';

/**
 * Signs each request before `inner` sends it. Wrap the recorded transport so the debug drawer shows the headers.
 * Without a signer nothing is sent (relay_refused), unless `optional` (the demo, whose simulator ignores them).
 */
export function withRelaySignature(
  inner: AfipTransport,
  signer: () => Promise<RelaySigner | null>,
  opts: { optional?: boolean; clock?: () => Date } = {},
): AfipTransport {
  const clock = opts.clock ?? (() => new Date());
  return {
    send: async (req) => {
      const s = await signer();
      if (!s) {
        if (opts.optional) return inner.send(req);
        throw new AfipTransportError('relay_refused', tr(NO_CERTIFICATE));
      }
      let headers: RelayAuthHeaders;
      try {
        headers = await signRelayRequest(req, s, clock());
      } catch (e) {
        throw new AfipTransportError(
          'relay_refused',
          tr('No se pudo firmar el pedido con el certificado: {0}', e instanceof Error ? e.message : String(e)),
        );
      }
      return inner.send({ ...req, headers: { ...req.headers, ...headers } });
    },
  };
}

/** Spanish guidance for the relay's X-Relay-Error codes (functions/src/signature.ts). */
export function relayRefusalMessage(code: string): string {
  switch (code) {
    case 'clock_skew':
      return tr('La hora de este dispositivo difiere en más de 10 minutos de la hora real. Corregí la fecha y la hora del dispositivo y reintentá.');
    case 'certificate_expired':
      return tr('El certificado venció o todavía no es válido. Generá uno nuevo en la sección Certificado de Configuración.');
    case 'untrusted_certificate':
    case 'bad_certificate':
      return tr('El relay solo reenvía pedidos firmados con un certificado emitido por AFIP para este entorno (homologación o producción). Revisá que el certificado sea el que te dio AFIP.');
    case 'cuit_mismatch':
      return tr('El CUIT del certificado no es el CUIT de este espacio de trabajo. Usá el certificado emitido para el CUIT de este espacio.');
    default:
      return tr('El relay rechazó la firma del pedido ({0}). Recargá la página y reintentá.', code);
  }
}
