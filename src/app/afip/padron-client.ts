import { buildGetPersonaV2, PadronPersona, parseGetPersonaV2 } from '../domain/afip/padron-codec';
import { invoke } from './call';
import { AccessTicket } from './wsaa-client';
import { AfipEnv, AfipTransport, targetFor } from './transport';

export class PadronClient {
  private readonly target;

  constructor(
    private readonly transport: AfipTransport,
    env: AfipEnv,
  ) {
    this.target = targetFor('padron', env);
  }

  getPersona(t: AccessTicket, cuitRepresentada: string, idPersona: string): Promise<PadronPersona> {
    return invoke(this.transport, this.target, buildGetPersonaV2(t.token, t.sign, cuitRepresentada, idPersona), parseGetPersonaV2);
  }
}
