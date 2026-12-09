import { verifyCms } from '../../crypto/cms';
import { parseCertificate } from '../../crypto/certificates';
import { fromBase64, toBase64 } from '../../crypto/pem';
import { CONDICIONES_IVA_RECEPTOR } from '../../domain/afip-codes';
import { PadronPersona } from '../../domain/afip/padron-codec';
import { formatAfipDateTime } from '../../domain/afip/tra';
import { extractLoginCmsIn0 } from '../../domain/afip/wsaa-codec';
import { elementsOf, parseXml, textOf } from '../../domain/afip/xml';
import { CONSUMIDOR_FINAL_ID_THRESHOLD } from '../../domain/invoice-rules';
import { fromAfipAmount, toAfipAmount } from '../../domain/money';
import { AfipRequest, AfipResponse, AfipTransport, AfipTransportError } from '../transport';
import {
  caeResponse, compConsultarResponse, condicionIvaResponse, dummyResponse, loginTicketResponse, personaResponse,
  ptosVentaResponse, soapFault, ultimoAutorizadoResponse, wsfeErrors,
} from './sim-responses';

export interface SimIssued {
  cae: string;
  caeFchVto: string;
  docTipo: number;
  docNro: string;
  impTotal: string;
  cbteFch: string;
}

/** Keys: `"<pv>-<tipo>"` in `last`, `"<pv>-<tipo>-<nro>"` in `issued`. */
export interface SimState {
  last: Record<string, number>;
  issued: Record<string, SimIssued>;
  tokens: string[];
}

export interface SimStateStore {
  load(): Promise<SimState | null>;
  save(s: SimState): Promise<void>;
}

export interface SimulatedAfipOptions {
  store: SimStateStore;
  padron?: Record<string, PadronPersona>;
  latencyMs?: [number, number];
  random?: () => number;
  clock?: () => Date;
}

const MAX_TOKENS = 50;
const TA_LIFETIME_MS = 12 * 3600_000;
const TRA_FUTURE_SKEW_MS = 5 * 60_000;
const WSFE_OPS = new Set([
  'FEDummy', 'FECompUltimoAutorizado', 'FECAESolicitar', 'FECompConsultar', 'FEParamGetPtosVenta', 'FEParamGetCondicionIvaReceptor',
]);
const CLASE_A = new Set([1, 6, 13, 16]);
const CLASE_B = new Set([4, 5, 7, 8, 9, 10, 15]);

const MSG = {
  10016: 'El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.',
  10048: "El campo 'Importe Total' ImpTotal, debe ser igual a la suma de ImpTotConc + ImpNeto + ImpOpEx + ImpTrib + ImpIVA.",
  10242: 'El campo Condicion Frente al IVA del receptor resulta obligatorio conforme lo reglamentado por la Resolución General N° 5616.',
  10071: 'Para comprobantes tipo C el objeto IVA no debe informarse.',
  10015: 'Para comprobantes clase B con importe total igual o superior al tope, DocTipo y DocNro deben identificar al receptor.',
} as const;

/**
 * Ruling 18, a simulator rule: a tipo C comprobante carries its whole amount in ImpNeto, so ImpTotConc, ImpOpEx and
 * ImpIVA must be 0. The code is the simulator's own generic one (as in "simular rechazo"), not a verified AFIP code.
 */
const SIM_C_AMOUNTS = {
  code: 10000,
  msg: 'Para comprobantes tipo C, ImpTotConc, ImpOpEx e ImpIVA deben ser 0 y el importe va completo en ImpNeto (validación del simulador).',
} as const;
const TIPO_C = new Set([11, 13]);

const ok = (body: string): AfipResponse => ({ status: 200, body, durationMs: 0 });
const fault = (code: string, msg: string): AfipResponse => ({ status: 500, body: soapFault(code, msg), durationMs: 0 });

function emptyState(): SimState {
  return { last: {}, issued: {}, tokens: [] };
}

/** In-browser stand-in for AFIP: parses the real SOAP and answers with real-shaped responses. */
export class SimulatedAfip implements AfipTransport {
  private readonly store: SimStateStore;
  private readonly padron: Record<string, PadronPersona>;
  private readonly latency: [number, number];
  private readonly random: () => number;
  private readonly clock: () => Date;

  private state: SimState = emptyState();
  private chain: Promise<unknown> = Promise.resolve();
  private rejectCode: number | null = null;
  private rejectOp = 'FECAESolicitar';
  private failMode: 'before' | 'after' | null = null;
  private failOp = 'FECAESolicitar';

  constructor(opts: SimulatedAfipOptions) {
    this.store = opts.store;
    this.padron = opts.padron ?? {};
    this.latency = opts.latencyMs ?? [150, 600];
    this.random = opts.random ?? Math.random;
    this.clock = opts.clock ?? (() => new Date());
  }

  /**
   * The next request of `operation` (FECAESolicitar by default) is rejected with this code: Resultado R for
   * FECAESolicitar, an Err for the other WSFE operations. Other operations pass through untouched.
   */
  rejectNext(code = 10000, operation = 'FECAESolicitar'): void {
    this.rejectCode = code;
    this.rejectOp = operation;
  }

  /**
   * The next request of `operation` (FECAESolicitar by default) times out: 'before' without processing,
   * 'after' once AFIP has processed it. Other operations pass through untouched.
   */
  failNext(mode: 'before' | 'after' = 'after', operation = 'FECAESolicitar'): void {
    this.failMode = mode;
    this.failOp = operation;
  }

  async send(req: AfipRequest): Promise<AfipResponse> {
    const mode = this.failMode !== null && req.operation === this.failOp ? this.failMode : null;
    if (mode) this.failMode = null;
    const started = Date.now();
    await this.delay();
    if (mode === 'before') throw new AfipTransportError('timeout', 'Tiempo de espera agotado (simulado)');

    const res = await this.serialized(() => this.process(req));
    if (mode === 'after') throw new AfipTransportError('timeout', 'Tiempo de espera agotado (simulado, AFIP procesó la solicitud)');
    return { ...res, durationMs: Date.now() - started };
  }

  private delay(): Promise<void> {
    const [lo, hi] = this.latency;
    const ms = lo + this.random() * Math.max(0, hi - lo);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** State is re-read from the store at the start of every call, so tabs sharing a store never diverge. */
  private async process(req: AfipRequest): Promise<AfipResponse> {
    this.state = (await this.store.load()) ?? emptyState();
    switch (req.operation) {
      case 'loginCms':
        return this.loginCms(req.body);
      case 'getPersona_v2':
        return this.getPersona(req.body);
      default:
        if (WSFE_OPS.has(req.operation)) return this.wsfe(req);
        return fault('soap:Client', `Operación no soportada: ${req.operation}`);
    }
  }

  private bytes(n: number): Uint8Array {
    return Uint8Array.from({ length: n }, () => Math.floor(this.random() * 256));
  }

  private async loginCms(body: string): Promise<AfipResponse> {
    const in0 = extractLoginCmsIn0(body);
    if (!in0) return fault('soap:Client', 'Solicitud loginCms inválida');
    const signFault = fault('ns1:cms.sign.invalid', 'Firma inválida o algoritmo no soportado');

    let v;
    try {
      v = await verifyCms(fromBase64(in0));
    } catch {
      return signFault;
    }
    if (!v.valid || !v.signerCertificatePem) return signFault;
    const cuit = (await parseCertificate(v.signerCertificatePem)).subject.cuit;
    if (!cuit) return signFault;

    const now = this.clock();
    const badTicket = fault('ns1:cms.bad', 'Ticket de acceso vencido o no válido');
    try {
      const tra = parseXml(new TextDecoder().decode(v.content));
      const gen = Date.parse(textOf(tra, 'generationTime') ?? '');
      const exp = Date.parse(textOf(tra, 'expirationTime') ?? '');
      if (Number.isNaN(gen) || Number.isNaN(exp) || exp < now.getTime() || gen > now.getTime() + TRA_FUTURE_SKEW_MS) {
        return badTicket;
      }
    } catch {
      return badTicket;
    }

    const token = toBase64(this.bytes(48));
    const sign = toBase64(this.bytes(48));
    const state = this.state;
    state.tokens = [...state.tokens, token].slice(-MAX_TOKENS);
    await this.store.save(state);
    return ok(
      loginTicketResponse({
        token, sign, cuit, now, expiresAt: new Date(now.getTime() + TA_LIFETIME_MS), uniqueId: Math.floor(now.getTime() / 1000),
      }),
    );
  }

  private getPersona(body: string): AfipResponse {
    let id: string | null;
    try {
      id = textOf(parseXml(body), 'idPersona');
    } catch {
      return fault('soap:Client', 'Solicitud inválida');
    }
    const persona = id ? this.padron[id] : undefined;
    if (!persona) return fault('soap:Server', 'No existe persona con ese Id');
    return ok(personaResponse(persona, this.clock()));
  }

  private async wsfe(req: AfipRequest): Promise<AfipResponse> {
    const op = req.operation;
    let doc: Document;
    try {
      doc = parseXml(req.body);
    } catch {
      return fault('soap:Client', 'Solicitud SOAP inválida');
    }
    const bodyEl = elementsOf(doc, 'Body')[0];
    const opEl = bodyEl ? Array.from(bodyEl.children)[0] : undefined;
    if (!opEl || opEl.localName !== op) return fault('soap:Client', `El cuerpo SOAP no corresponde a la operación ${op}`);

    const now = this.clock();
    if (op === 'FEDummy') return ok(dummyResponse(now));

    const state = this.state;
    const token = textOf(opEl, 'Token');
    if (!token || !state.tokens.includes(token)) {
      return ok(wsfeErrors(op, now, 600, 'ValidacionDeToken: No validaron las firmas digitales'));
    }

    if (this.rejectCode !== null && this.rejectOp === op && op !== 'FECAESolicitar') {
      const code = this.rejectCode;
      this.rejectCode = null;
      return ok(wsfeErrors(op, now, code, 'Rechazo simulado'));
    }

    switch (op) {
      case 'FECompUltimoAutorizado': {
        const pv = Number(textOf(opEl, 'PtoVta'));
        const tipo = Number(textOf(opEl, 'CbteTipo'));
        return ok(ultimoAutorizadoResponse(now, pv, tipo, state.last[`${pv}-${tipo}`] ?? 0));
      }
      case 'FECAESolicitar':
        return this.solicitarCae(opEl, state, now);
      case 'FECompConsultar': {
        const tipo = Number(textOf(opEl, 'CbteTipo'));
        const nro = Number(textOf(opEl, 'CbteNro'));
        const pv = Number(textOf(opEl, 'PtoVta'));
        const rec = state.issued[`${pv}-${tipo}-${nro}`];
        if (!rec) return ok(wsfeErrors(op, now, 602, 'No existen datos en nuestros registros para los parametros ingresados.'));
        return ok(compConsultarResponse(now, { ptoVta: pv, cbteTipo: tipo, cbteNro: nro, ...rec }));
      }
      case 'FEParamGetPtosVenta':
        return ok(ptosVentaResponse(now));
      default: {
        const clase = textOf(opEl, 'ClaseCmp');
        const natural = (id: number): string => (CLASE_A.has(id) ? 'A' : CLASE_B.has(id) ? 'B' : 'C');
        const items = CONDICIONES_IVA_RECEPTOR.filter((c) => clase !== 'A' && clase !== 'B' ? true : natural(c.id) === clase).map(
          (c) => ({ id: c.id, desc: c.label, clase: natural(c.id) }),
        );
        return ok(condicionIvaResponse(now, items));
      }
    }
  }

  private async solicitarCae(opEl: Element, state: SimState, now: Date): Promise<AfipResponse> {
    const pv = Number(textOf(opEl, 'PtoVta'));
    const tipo = Number(textOf(opEl, 'CbteTipo'));
    const det = elementsOf(opEl, 'FECAEDetRequest')[0];
    if (!det) return fault('soap:Client', 'FECAEDetRequest ausente');
    const f = (name: string): string => textOf(det, name) ?? '';

    const nro = Number(f('CbteDesde'));
    const cbteFch = f('CbteFch');
    const detail = {
      cuit: textOf(opEl, 'Cuit') ?? '', ptoVta: pv, cbteTipo: tipo, concepto: f('Concepto'), docTipo: f('DocTipo'),
      docNro: f('DocNro'), cbteDesde: f('CbteDesde'), cbteHasta: f('CbteHasta') || f('CbteDesde'), cbteFch,
    };
    const reject = (code: number, msg: string): AfipResponse =>
      ok(caeResponse(now, detail, { resultado: 'R', obs: { code, msg } }));

    const lastKey = `${pv}-${tipo}`;
    const total = fromAfipAmount(f('ImpTotal'));
    const parts = ['ImpTotConc', 'ImpNeto', 'ImpOpEx', 'ImpTrib', 'ImpIVA'].reduce((s, n) => s + fromAfipAmount(f(n) || '0'), 0);

    if (this.rejectCode !== null && this.rejectOp === 'FECAESolicitar') {
      const code = this.rejectCode;
      this.rejectCode = null;
      return reject(code, 'Rechazo simulado');
    }
    if (nro !== (state.last[lastKey] ?? 0) + 1) return reject(10016, MSG[10016]);
    if (total !== parts) return reject(10048, MSG[10048]);
    if (!/^\d+$/.test(f('CondicionIVAReceptorId'))) return reject(10242, MSG[10242]);
    if (TIPO_C.has(tipo) && elementsOf(det, 'Iva').length > 0) return reject(10071, MSG[10071]);
    if (TIPO_C.has(tipo) && ['ImpTotConc', 'ImpOpEx', 'ImpIVA'].some((n) => fromAfipAmount(f(n) || '0') !== 0)) {
      return reject(SIM_C_AMOUNTS.code, SIM_C_AMOUNTS.msg);
    }
    if (f('DocTipo') === '99' && total >= CONSUMIDOR_FINAL_ID_THRESHOLD) return reject(10015, MSG[10015]);

    const cae = '7' + Array.from({ length: 13 }, () => Math.floor(this.random() * 10)).join('');
    const caeFchVto = addDays(cbteFch, 10, now);
    state.last[lastKey] = nro;
    state.issued[`${lastKey}-${nro}`] = {
      cae, caeFchVto, docTipo: Number(f('DocTipo')), docNro: f('DocNro'), impTotal: toAfipAmount(total), cbteFch,
    };
    await this.store.save(state);
    return ok(caeResponse(now, detail, { resultado: 'A', cae, caeFchVto }));
  }
}

/** yyyymmdd + calendar days, falling back to today (Argentina time) if the input is malformed. */
function addDays(yyyymmdd: string, days: number, now: Date): string {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(yyyymmdd);
  const base = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : Date.parse(formatAfipDateTime(now).slice(0, 10) + 'T00:00:00Z');
  const d = new Date(base + days * 86_400_000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}
