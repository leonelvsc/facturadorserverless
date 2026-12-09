export type AfipEnv = 'homo' | 'prod';
export type AfipTarget = 'wsaa-homo' | 'wsaa-prod' | 'wsfe-homo' | 'wsfe-prod' | 'padron-homo' | 'padron-prod';

export const AFIP_TARGET_URLS: Record<AfipTarget, string> = {
  'wsaa-homo': 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
  'wsaa-prod': 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
  'wsfe-homo': 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx',
  'wsfe-prod': 'https://servicios1.afip.gov.ar/wsfev1/service.asmx',
  'padron-homo': 'https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5',
  'padron-prod': 'https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA5',
};

export function targetFor(service: 'wsaa' | 'wsfe' | 'padron', env: AfipEnv): AfipTarget {
  return `${service}-${env}`;
}

export interface AfipRequest {
  target: AfipTarget;
  operation: string;
  soapAction: string;
  body: string;
  /** Extra HTTP headers for the relay (the certificate gate's X-Relay-*); the simulator ignores them. */
  headers?: Readonly<Record<string, string>>;
}

export interface AfipResponse {
  status: number;
  body: string;
  durationMs: number;
}

export interface AfipTransport {
  send(req: AfipRequest): Promise<AfipResponse>;
}

export class AfipTransportError extends Error {
  constructor(
    /** relay_refused: the relay's certificate gate refused it, or it could not be signed; AFIP never saw it. */
    readonly kind: 'network' | 'timeout' | 'bad_response' | 'relay_refused',
    message: string,
  ) {
    super(message);
    this.name = 'AfipTransportError';
  }
}
