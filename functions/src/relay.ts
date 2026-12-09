import type { RelayAuthFailure, VerifyInput, VerifyResult } from './signature';

export const RELAY_TARGETS: Record<string, string> = {
  'wsaa-homo': 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
  'wsaa-prod': 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
  'wsfe-homo': 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx',
  'wsfe-prod': 'https://servicios1.afip.gov.ar/wsfev1/service.asmx',
  'padron-homo': 'https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5',
  'padron-prod': 'https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA5',
};

export const ALLOWED_ORIGINS = [
  'https://facturador.franchelli.dev',
  'http://localhost:4200',
];

export const ALLOWED_WSFE_METHODS = [
  'FEDummy',
  'FECompUltimoAutorizado',
  'FECAESolicitar',
  'FECompConsultar',
  'FEParamGetPtosVenta',
  'FEParamGetCondicionIvaReceptor',
];

const MAX_BODY_BYTES = 65_536;
const WSFE_ACTION_PREFIX = 'http://ar.gov.afip.dif.FEV1/';
const PATH_PREFIX = '/api/afip/';
const WINDOW_MS = 60_000;
const MAX_TRACKED_SIGNERS = 5_000;
const PRUNE_EVERY = 100;
const XML = 'text/xml; charset=utf-8';

export interface RelayRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface RelayResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface RelayDeps {
  fetchFn: typeof fetch;
  now: () => number;
  log: (entry: { target: string; status: number; ms: number; bytes: number; reason?: RelayAuthFailure }) => void;
  /** The certificate gate (signature.ts). Only requests it accepts are forwarded or count against the limits. */
  verify: (input: VerifyInput) => VerifyResult;
  timeoutMs?: number;
  /** Requests per minute per signing certificate (default 60). */
  ratePerMinute?: number;
  /** Requests per minute per AFIP environment across all clients on this instance (default 60). */
  globalPerMinute?: number;
}

const reply = (status: number, body = ''): RelayResponse => ({
  status,
  headers: { 'Content-Type': XML, 'Cache-Control': 'no-store' },
  body,
});

const refuse = (reason: RelayAuthFailure): RelayResponse => ({
  status: 401,
  headers: { 'Content-Type': XML, 'Cache-Control': 'no-store', 'X-Relay-Error': reason },
  body: `<relayError code="${reason}"/>`,
});

function soapActionAllowed(target: string, action: string | undefined): action is string {
  if (action === undefined) return false;
  if (!target.startsWith('wsfe-')) return action === '""';
  const m = /^"http:\/\/ar\.gov\.afip\.dif\.FEV1\/([A-Za-z]+)"$/.exec(action);
  return m !== null && ALLOWED_WSFE_METHODS.includes(m[1]);
}

export type Relay = ((r: RelayRequest) => Promise<RelayResponse>) & { trackedSigners: () => number };

export function createRelay(deps: RelayDeps): Relay {
  const timeoutMs = deps.timeoutMs ?? 25_000;
  const limit = deps.ratePerMinute !== undefined && deps.ratePerMinute > 0 ? deps.ratePerMinute : 60;
  const globalLimit = deps.globalPerMinute !== undefined && deps.globalPerMinute > 0 ? deps.globalPerMinute : 60;

  // Global caps (Ruling 20), one per AFIP environment so that homologación certificates (self-service through
  // WSASS) cannot use up producción's budget. They are per instance and in memory: with maxInstances 2 the relay
  // forwards at most 120 requests a minute per environment, and a cold start resets the window. Requests refused
  // before them (404, 405, 403, 413, 415, 400, 401) still bill an invocation; the caps bound forwarding, not billing.
  const globalHits: Record<'homo' | 'prod', number[]> = { homo: [], prod: [] };
  function globalLimited(env: 'homo' | 'prod'): boolean {
    const now = deps.now();
    const window = globalHits[env];
    while (window.length > 0 && now - window[0] >= WINDOW_MS) window.shift();
    if (window.length >= globalLimit) return true;
    window.push(now);
    return false;
  }

  // Per-certificate rolling window, keyed by the signer's fingerprint from the certificate gate: unlike an IP
  // header, a caller cannot rotate it without another AFIP-issued certificate and its key. The map is bounded
  // (MAX_TRACKED_SIGNERS, oldest insertion evicted, expired entries pruned every PRUNE_EVERY requests).
  const hits = new Map<string, number[]>();
  let sincePrune = 0;

  function rateLimited(signer: string): boolean {
    const now = deps.now();
    if (++sincePrune >= PRUNE_EVERY) {
      sincePrune = 0;
      for (const [k, v] of hits) if (now - v[v.length - 1] >= WINDOW_MS) hits.delete(k);
    }
    const existing = hits.get(signer);
    if (existing === undefined && hits.size >= MAX_TRACKED_SIGNERS) {
      const oldest = hits.keys().next();
      if (!oldest.done) hits.delete(oldest.value);
    }
    const recent = (existing ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= limit) {
      hits.set(signer, recent);
      return true;
    }
    recent.push(now);
    hits.set(signer, recent);
    return false;
  }

  const relay = async (r: RelayRequest): Promise<RelayResponse> => {
    const target = r.path.startsWith(PATH_PREFIX) ? r.path.slice(PATH_PREFIX.length) : '';
    if (!Object.hasOwn(RELAY_TARGETS, target)) return reply(404);
    if (r.method !== 'POST') return reply(405);
    const origin = r.headers['origin'];
    if (origin !== undefined && !ALLOWED_ORIGINS.includes(origin)) return reply(403);
    if (Buffer.byteLength(r.body, 'utf8') > MAX_BODY_BYTES) return reply(413);
    // Spec §10: SOAP 1.1 is text/xml (RelayTransport sends text/xml; charset=utf-8).
    if (!/^text\/xml\s*(;|$)/i.test(r.headers['content-type'] ?? '')) return reply(415);
    if (!r.body.trimStart().startsWith('<')) return reply(400);
    const soapAction = r.headers['soapaction'];
    if (!soapActionAllowed(target, soapAction)) return reply(400);
    // Certificate gate: only a request signed with an AFIP-issued certificate goes further. It runs before the
    // limiters so unsigned traffic cannot use up the forwarding budget of real users.
    const auth = deps.verify({ target, soapAction, body: r.body, headers: r.headers, now: deps.now() });
    if (!auth.ok) {
      deps.log({ target, status: 401, ms: 0, bytes: 0, reason: auth.reason });
      return refuse(auth.reason);
    }
    if (rateLimited(auth.signer) || globalLimited(target.endsWith('-prod') ? 'prod' : 'homo')) return reply(429);

    const started = deps.now();
    const done = (res: RelayResponse): RelayResponse => {
      deps.log({ target, status: res.status, ms: deps.now() - started, bytes: Buffer.byteLength(res.body, 'utf8') });
      return res;
    };
    try {
      const upstream = await deps.fetchFn(RELAY_TARGETS[target], {
        method: 'POST',
        headers: { 'Content-Type': XML, SOAPAction: soapAction },
        body: r.body,
        // A 3xx must never carry the SOAP body (and token) to a host outside the six allowed URLs.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return done(reply(upstream.status, await upstream.text()));
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return done(timedOut ? reply(504, '<error>timeout</error>') : reply(502));
    }
  };
  return Object.assign(relay, { trackedSigners: () => hits.size });
}
