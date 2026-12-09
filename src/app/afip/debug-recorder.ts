import { signal } from '@angular/core';
import { extractLoginCmsIn0 } from '../domain/afip/wsaa-codec';
import { AfipRequest, AfipResponse, AfipTarget, AfipTransport } from './transport';

export interface AfipExchange {
  id: number;
  startedAt: Date;
  operation: string;
  target: AfipTarget;
  soapAction: string;
  destination: string;
  requestBody: string;
  responseBody: string | null;
  status: number | null;
  durationMs: number | null;
  error: string | null;
  bytesSent: number;
  bytesReceived: number;
  cmsBase64: string | null;
  /** Extra headers sent with the request: the relay's certificate signature (X-Relay-*), or null. */
  requestHeaders: Readonly<Record<string, string>> | null;
  /**
   * True only for the in-browser simulator. Anything else may carry a real WSAA token and sign, so the debug
   * drawer masks it whatever workspace is open when it is shown.
   */
  simulated: boolean;
}

const MAX_EXCHANGES = 200;
const enc = new TextEncoder();

export class DebugRecorder {
  private readonly _exchanges = signal<readonly AfipExchange[]>([]);
  readonly exchanges = this._exchanges.asReadonly();
  private nextId = 1;

  wrap(inner: AfipTransport, destination: (req: AfipRequest) => string, opts: { simulated?: boolean } = {}): AfipTransport {
    const simulated = opts.simulated ?? false;
    return {
      send: async (req) => {
        const started = Date.now();
        const base: AfipExchange = {
          id: this.nextId++,
          startedAt: new Date(started),
          operation: req.operation,
          target: req.target,
          soapAction: req.soapAction,
          destination: destination(req),
          requestBody: req.body,
          responseBody: null,
          status: null,
          durationMs: null,
          error: null,
          bytesSent: enc.encode(req.body).length,
          bytesReceived: 0,
          cmsBase64: req.operation === 'loginCms' ? extractLoginCmsIn0(req.body) : null,
          requestHeaders: req.headers ?? null,
          simulated,
        };
        let res: AfipResponse;
        try {
          res = await inner.send(req);
        } catch (e) {
          this.push({ ...base, durationMs: Date.now() - started, error: e instanceof Error ? e.message : String(e) });
          throw e;
        }
        this.push({
          ...base,
          responseBody: res.body,
          status: res.status,
          durationMs: res.durationMs,
          bytesReceived: enc.encode(res.body).length,
        });
        return res;
      },
    };
  }

  clear(): void {
    this._exchanges.set([]);
  }

  private push(x: AfipExchange): void {
    this._exchanges.update((list) => [...list, x].slice(-MAX_EXCHANGES));
  }
}
