import { tr } from '../core/i18n/tr';
import type { RelaySigner } from '../afip/relay-signature';
import type { ClockSample } from './server-clock';
import { RELAY_REQUEST_TIMEOUT_MS, SignedFetch } from './signed-fetch';
import type { IncomingBundle, Mailbox, OutgoingBundle, PullResult } from './sync-types';
import { BAD_RESPONSE, SyncTransportError } from './transport-error';

export { SyncTransportError, type SyncTransportErrorKind } from './transport-error';

/** Each request (answer and body) gives up after this long. */
export const RELAY_MAILBOX_TIMEOUT_MS = RELAY_REQUEST_TIMEOUT_MS;

function isIncomingBundle(v: unknown): v is IncomingBundle {
  if (typeof v !== 'object' || v === null) return false;
  const b = v as Record<string, unknown>;
  return (
    typeof b['id'] === 'string' &&
    typeof b['registerId'] === 'string' &&
    Number.isInteger(b['fromSeq']) &&
    Number.isInteger(b['toSeq']) &&
    typeof b['iv'] === 'string' &&
    typeof b['ct'] === 'string' &&
    typeof b['at'] === 'string'
  );
}

function isPullResult(v: unknown): v is PullResult {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    Array.isArray(r['bundles']) &&
    r['bundles'].every(isIncomingBundle) &&
    (r['cursor'] === null || typeof r['cursor'] === 'string') &&
    typeof r['more'] === 'boolean'
  );
}

/** The signed HTTP mailbox (`/api/sync/<env>/<cuit>/bundles`); every request carries the relay's three headers. */
export class RelayMailbox implements Mailbox {
  private readonly fetcher: SignedFetch;
  private readonly path: string;

  constructor(opts: {
    env: 'homo' | 'prod';
    cuit: string;
    signer: () => Promise<RelaySigner | null>;
    fetchFn?: typeof fetch;
    baseUrl?: string;
    clock?: () => Date;
    timeoutMs?: number;
    serverClock?: { observe(s: ClockSample): void };
  }) {
    this.fetcher = new SignedFetch(opts);
    this.path = `${opts.baseUrl ?? '/api/sync'}/${opts.env}/${opts.cuit}/bundles`;
  }

  async push(bundle: OutgoingBundle): Promise<void> {
    await this.fetcher.call('POST', this.path, JSON.stringify(bundle));
  }

  /** The query is `after`, then `limit`, then `overlap=1`, in that order: the signature covers it as sent. */
  async pull(after: string | null, limit?: number, opts: { overlap?: boolean } = {}): Promise<PullResult> {
    const query: string[] = [];
    if (after !== null) query.push(`after=${encodeURIComponent(after)}`);
    if (limit !== undefined) query.push(`limit=${limit}`);
    if (opts.overlap) query.push('overlap=1');
    const text = await this.fetcher.call('GET', query.length ? `${this.path}?${query.join('&')}` : this.path, '');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SyncTransportError('bad_response', tr(BAD_RESPONSE));
    }
    if (!isPullResult(parsed)) throw new SyncTransportError('bad_response', tr(BAD_RESPONSE));
    return parsed;
  }
}
