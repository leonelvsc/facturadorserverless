import { AfipRequest, AfipResponse, AfipTransport } from './transport';

/** Test double: records requests, replays queued responses (or throws queued errors). */
export class FakeTransport implements AfipTransport {
  readonly requests: AfipRequest[] = [];
  private readonly queue: (AfipResponse | Error)[] = [];

  reply(body: string, status = 200): this {
    this.queue.push({ status, body, durationMs: 1 });
    return this;
  }
  fail(e: Error): this {
    this.queue.push(e);
    return this;
  }
  async send(req: AfipRequest): Promise<AfipResponse> {
    this.requests.push(req);
    const next = this.queue.shift();
    if (!next) throw new Error('FakeTransport: no reply queued');
    if (next instanceof Error) throw next;
    return next;
  }
}
