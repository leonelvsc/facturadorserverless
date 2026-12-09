import { tr } from '../core/i18n/tr';
import { type RelayAuthHeaders, type RelaySigner, relayRefusalMessage, signRequest } from '../afip/relay-signature';
import {
  CONFLICT,
  HISTORY_EXPIRED,
  NETWORK,
  NOT_FOUND,
  NO_CERTIFICATE,
  RATE_LIMITED,
  SIGN_FAILED,
  SyncTransportError,
  TIMEOUT,
  TOO_LARGE,
  httpErrorMessage,
} from './transport-error';
import { type ClockSample, httpDateSample } from './server-clock';

/** Each request to the sync function (its answer and its body) gives up after this long. */
export const RELAY_REQUEST_TIMEOUT_MS = 20_000;

export type SyncMethod = 'GET' | 'POST' | 'DELETE';

/**
 * The error an answer of the sync function stands for, or null when it is OK:
 * - 401 with `X-Relay-Error`: the certificate gate refused (`refused`, its own Spanish text per code); a 401 without it
 *   is Cloud Run's IAM, an ordinary `http` error;
 * - 410 with `X-Relay-Error: cursor_expired`: `cursor_expired` (HISTORY_EXPIRED);
 * - 404 `not_found`, 409 `conflict` (`room_taken`, `room_full`), 413 `too_large`, 429 `rate_limited`;
 * - any other status that is not OK: `http`.
 */
export function transportErrorFor(res: Response): SyncTransportError | null {
  if (res.ok) return null;
  const relayError = res.headers.get('X-Relay-Error');
  if (res.status === 401 && relayError) return new SyncTransportError('refused', relayRefusalMessage(relayError));
  if (res.status === 410 && relayError === 'cursor_expired') return new SyncTransportError('cursor_expired', tr(HISTORY_EXPIRED));
  switch (res.status) {
    case 404:
      return new SyncTransportError('not_found', tr(NOT_FOUND));
    case 409:
      return new SyncTransportError('conflict', tr(CONFLICT));
    case 413:
      return new SyncTransportError('too_large', tr(TOO_LARGE));
    case 429:
      return new SyncTransportError('rate_limited', tr(RATE_LIMITED));
    default:
      return new SyncTransportError('http', httpErrorMessage(res.status));
  }
}

/**
 * One request to the sync function and the text of its answer. A POST carries `body` as JSON; GET and DELETE carry
 * none. The whole request, answer and body, gives up after `timeoutMs` (raced against the signal too, so a fetch that
 * ignores it still gives up). Failures are SyncTransportErrors with fixed Spanish messages (transportErrorFor).
 */
export async function fetchText(
  fetchFn: typeof fetch,
  method: SyncMethod,
  url: string,
  body: string,
  extraHeaders: Record<string, string>,
  timeoutMs: number,
  /** Called with every answer (refusals too) and this clock's time before the request and when its answer came. */
  onAnswer?: (res: Response, sentAt: number, receivedAt: number) => void,
): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> = { ...extraHeaders };
  const init: RequestInit = { method, headers, signal };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    init.body = body;
  }
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new SyncTransportError('network', tr(TIMEOUT))), { once: true });
  });
  timedOut.catch(() => undefined);
  const failed = (e: unknown): SyncTransportError =>
    e instanceof SyncTransportError ? e : new SyncTransportError('network', tr(signal.aborted ? TIMEOUT : NETWORK));
  let res: Response;
  const sentAt = Date.now();
  try {
    res = await Promise.race([fetchFn(url, init), timedOut]);
  } catch (e) {
    throw failed(e);
  }
  onAnswer?.(res, sentAt, Date.now());
  const error = transportErrorFor(res);
  if (error) throw error;
  try {
    return await Promise.race([res.text(), timedOut]);
  } catch (e) {
    throw failed(e);
  }
}

/**
 * Requests to the sync function signed with this workspace's AFIP certificate: the relay's three headers over
 * `sync-<env>` and `<METHOD> <path with query>`, and the body (empty for GET and DELETE). The mailbox, the signals
 * route and the member's side of a pairing room all go through it. Paths are absolute (`/api/sync/...`).
 */
export class SignedFetch {
  private readonly env: 'homo' | 'prod';
  private readonly signer: () => Promise<RelaySigner | null>;
  private readonly fetchFn: typeof fetch;
  private readonly clock: () => Date;
  private readonly timeoutMs: number;
  private readonly serverClock: { observe(s: ClockSample): void } | null;

  constructor(opts: {
    env: 'homo' | 'prod';
    signer: () => Promise<RelaySigner | null>;
    fetchFn?: typeof fetch;
    clock?: () => Date;
    timeoutMs?: number;
    /** Fed with each answer's HTTP Date header (ServerClock). */
    serverClock?: { observe(s: ClockSample): void };
  }) {
    this.env = opts.env;
    this.signer = opts.signer;
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.clock = opts.clock ?? (() => new Date());
    this.timeoutMs = opts.timeoutMs ?? RELAY_REQUEST_TIMEOUT_MS;
    this.serverClock = opts.serverClock ?? null;
  }

  /** The answer's text. Without a certificate (`no_certificate`) or a signature (`sign_failed`) nothing is sent. */
  async call(method: SyncMethod, pathWithQuery: string, body: string): Promise<string> {
    const signer = await this.signer();
    if (!signer) throw new SyncTransportError('no_certificate', tr(NO_CERTIFICATE));
    const signed = method === 'POST' ? body : '';
    let auth: RelayAuthHeaders;
    try {
      auth = await signRequest(`sync-${this.env}`, `${method} ${pathWithQuery}`, signed, signer, this.clock());
    } catch {
      throw new SyncTransportError('sign_failed', tr(SIGN_FAILED));
    }
    const clock = this.serverClock;
    const onAnswer =
      clock === null
        ? undefined
        : (res: Response, sentAt: number, receivedAt: number) => {
            const sample = httpDateSample(res.headers.get('date'), sentAt, receivedAt);
            if (sample !== null) clock.observe(sample);
          };
    return fetchText(this.fetchFn, method, pathWithQuery, signed, auth, this.timeoutMs, onAnswer);
  }
}
