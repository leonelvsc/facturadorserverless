import {
  buildCaeSolicitar, buildCompConsultar, buildCondicionIvaReceptor, buildDummy, buildPtosVenta,
  buildUltimoAutorizado, CaeRequest, CaeResult, CompConsulta, parseCaeSolicitar, parseCompConsultar,
  parseCondicionIvaReceptor, parseDummy, parsePtosVenta, parseUltimoAutorizado, WsfeAuth,
} from '../domain/afip/wsfe-codec';
import { invoke } from './call';
import { AfipEnv, AfipTransport, targetFor } from './transport';

export class WsfeClient {
  private readonly target;

  constructor(
    private readonly transport: AfipTransport,
    env: AfipEnv,
  ) {
    this.target = targetFor('wsfe', env);
  }

  dummy() {
    return invoke(this.transport, this.target, buildDummy(), parseDummy);
  }

  ultimoAutorizado(a: WsfeAuth, ptoVta: number, cbteTipo: number): Promise<number> {
    return invoke(this.transport, this.target, buildUltimoAutorizado(a, ptoVta, cbteTipo), parseUltimoAutorizado);
  }

  solicitarCae(a: WsfeAuth, r: CaeRequest): Promise<CaeResult> {
    return invoke(this.transport, this.target, buildCaeSolicitar(a, r), parseCaeSolicitar);
  }

  consultar(a: WsfeAuth, cbteTipo: number, cbteNro: number, ptoVta: number): Promise<CompConsulta> {
    return invoke(this.transport, this.target, buildCompConsultar(a, cbteTipo, cbteNro, ptoVta), parseCompConsultar);
  }

  puntosDeVenta(a: WsfeAuth) {
    return invoke(this.transport, this.target, buildPtosVenta(a), parsePtosVenta);
  }

  condicionesIvaReceptor(a: WsfeAuth, clase: 'A' | 'B' | 'C') {
    return invoke(this.transport, this.target, buildCondicionIvaReceptor(a, clase), parseCondicionIvaReceptor);
  }
}
