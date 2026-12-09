import { tr } from '../core/i18n/tr';
import { buildTra } from '../domain/afip/tra';
import { AfipSoapFault } from '../domain/afip/errors';
import { buildLoginCms, parseLoginCmsResponse } from '../domain/afip/wsaa-codec';
import { signCms } from '../crypto/cms';
import { toBase64 } from '../crypto/pem';
import { invoke } from './call';
import { AfipEnv, AfipTransport, targetFor } from './transport';

export interface AccessTicket {
  token: string;
  sign: string;
  expiresAt: string;
}

export interface TicketCache {
  get(env: AfipEnv, cuit: string, service: string): Promise<AccessTicket | null>;
  put(env: AfipEnv, cuit: string, service: string, t: AccessTicket): Promise<void>;
}

export interface SigningIdentity {
  cuit: string;
  privateKey: CryptoKey;
  certificatePem: string;
}

export class TicketAlreadyIssuedError extends Error {
  constructor(message = tr('AFIP ya emitió un ticket de acceso vigente para este certificado y servicio')) {
    super(message);
    this.name = 'TicketAlreadyIssuedError';
  }
}

const MARGIN_MS = 5 * 60_000;

export class WsaaClient {
  constructor(
    private readonly transport: AfipTransport,
    private readonly cache: TicketCache,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  // In-flight dedupe within this tab only: WSAA issues one TA per cert+service, so concurrent logins
  // would make the second fail with coe.alreadyAuthenticated. Two browser tabs are NOT covered.
  private readonly inflight = new Map<string, Promise<AccessTicket>>();

  getTicket(env: AfipEnv, id: SigningIdentity, service: 'wsfe' | 'ws_sr_constancia_inscripcion'): Promise<AccessTicket> {
    const key = `${env}|${id.cuit}|${service}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.fetchTicket(env, id, service).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async fetchTicket(env: AfipEnv, id: SigningIdentity, service: 'wsfe' | 'ws_sr_constancia_inscripcion'): Promise<AccessTicket> {
    const cached = await this.cache.get(env, id.cuit, service);
    if (cached && Date.parse(cached.expiresAt) - MARGIN_MS > this.clock().getTime()) return cached;

    const tra = buildTra(service, this.clock());
    const cms = await signCms(new TextEncoder().encode(tra), id.privateKey, id.certificatePem);
    const call = buildLoginCms(toBase64(cms));
    try {
      const t = await invoke(this.transport, targetFor('wsaa', env), call, parseLoginCmsResponse);
      const ticket: AccessTicket = { token: t.token, sign: t.sign, expiresAt: t.expirationTime };
      await this.cache.put(env, id.cuit, service, ticket);
      return ticket;
    } catch (e) {
      if (e instanceof AfipSoapFault && e.faultCode.endsWith('coe.alreadyAuthenticated')) {
        throw new TicketAlreadyIssuedError();
      }
      throw e;
    }
  }
}
