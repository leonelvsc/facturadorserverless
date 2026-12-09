import { tr } from '../core/i18n/tr';
import { relayRefusalMessage } from './relay-signature';
import { AfipRequest, AfipResponse, AfipTransport, AfipTransportError } from './transport';

export class RelayTransport implements AfipTransport {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: { baseUrl?: string; fetchFn?: typeof fetch; timeoutMs?: number } = {}) {
    this.baseUrl = opts.baseUrl ?? '/api/afip';
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.timeoutMs = opts.timeoutMs ?? 30000;
  }

  async send(req: AfipRequest): Promise<AfipResponse> {
    const started = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      // Race against the abort so a fetch that ignores the signal still times out.
      const aborted = new Promise<never>((_, reject) => {
        ctrl.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
      const call = async (): Promise<{ status: number; body: string; refused: string | null }> => {
        const res = await this.fetchFn(`${this.baseUrl}/${req.target}`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: req.soapAction, ...req.headers },
          body: req.body,
          signal: ctrl.signal,
        });
        const refused = res.status === 401 ? res.headers.get('X-Relay-Error') : null;
        return { status: res.status, body: await res.text(), refused };
      };
      const { status, body, refused } = await Promise.race([call(), aborted]);
      // The certificate gate refused it: AFIP never saw this request.
      if (refused) throw new AfipTransportError('relay_refused', relayRefusalMessage(refused));
      return { status, body, durationMs: Math.round(performance.now() - started) };
    } catch (e) {
      if (e instanceof AfipTransportError) throw e;
      if ((e as { name?: string } | null)?.name === 'AbortError') {
        throw new AfipTransportError('timeout', tr('AFIP no respondió en {0} ms', this.timeoutMs));
      }
      throw new AfipTransportError('network', e instanceof Error ? e.message : tr('Error de red'));
    } finally {
      clearTimeout(timer);
    }
  }
}
