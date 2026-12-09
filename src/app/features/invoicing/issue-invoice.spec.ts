import { SimState, SimStateStore, SimulatedAfip } from '../../afip/simulated/simulated-afip';
import { AfipRequest, AfipResponse, AfipTransport, AfipTransportError } from '../../afip/transport';
import { SigningIdentity, WsaaClient } from '../../afip/wsaa-client';
import { WsfeClient } from '../../afip/wsfe-client';
import { createSelfSignedCertificate } from '../../crypto/certificates';
import { exportPkcs8, generateExtractableKeyPair, importSigningKey } from '../../crypto/keys';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Invoice, SaleLine } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { SaleRepo } from '../../data/repos/sale-repo';
import { SimStateRepo } from '../../data/repos/sim-state-repo';
import { TicketCacheRepo } from '../../data/repos/ticket-cache-repo';
import { DEMO_COMPANY } from '../../data/seed-demo';
import { CONSUMIDOR_FINAL_ID_THRESHOLD } from '../../domain/invoice-rules';
import {
  type IssueDeps,
  type IssueInput,
  type IssueStep,
  IssueUnknownError,
  ReceiverIdRequiredError,
  dismissReview,
  issueInvoice,
  retryInvoice,
} from './issue-invoice';

type Hook = (forward: () => Promise<AfipResponse>, req: AfipRequest) => Promise<AfipResponse>;

/** Sits between the clients and the simulator: logs every operation and lets a test intercept one. */
class Wiretap implements AfipTransport {
  readonly log: AfipRequest[] = [];
  private readonly once = new Map<string, Hook[]>();
  private readonly always = new Map<string, Hook>();

  constructor(private readonly inner: AfipTransport) {}

  /** The next request for this operation goes through `hook`. */
  next(op: string, hook: Hook): void {
    this.once.set(op, [...(this.once.get(op) ?? []), hook]);
  }

  every(op: string, hook: Hook): void {
    this.always.set(op, hook);
  }

  count(op: string): number {
    return this.log.filter((r) => r.operation === op).length;
  }

  bodies(op: string): string[] {
    return this.log.filter((r) => r.operation === op).map((r) => r.body);
  }

  async send(req: AfipRequest): Promise<AfipResponse> {
    this.log.push(req);
    const hook = this.once.get(req.operation)?.shift() ?? this.always.get(req.operation);
    const forward = () => this.inner.send(req);
    return hook ? hook(forward, req) : forward();
  }
}

const IVA_21 = { kind: 'gravado', ivaId: 5 } as const;

/** Spec §6 worked example: total 50.550,00. */
const LINES: SaleLine[] = [
  { productId: null, code: '7790001', description: 'Yerba mate 1 kg', qtyMilli: 2000, unitPrice: 485000, iva: IVA_21 },
  { productId: null, code: '7790204', description: 'Lámpara LED 9 W luz fría', qtyMilli: 1000, unitPrice: 235000, iva: IVA_21 },
  { productId: null, code: '7790118', description: 'Termo acero inoxidable 1 L', qtyMilli: 1000, unitPrice: 3850000, iva: IVA_21 },
];

const ANONYMOUS = { docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, name: 'Consumidor final' };

/** 12:00 in Argentina. */
const NOW = new Date('2026-12-05T15:00:00Z');

/** A second, independent AFIP (another environment's servers). */
class MemSimStore implements SimStateStore {
  private state: SimState | null = null;
  async load() {
    return this.state ? structuredClone(this.state) : null;
  }
  async save(s: SimState) {
    this.state = structuredClone(s);
  }
}

const timeout = (): never => {
  throw new AfipTransportError('timeout', 'Tiempo de espera agotado');
};

describe('issueInvoice (spec §5.6, exactly once)', () => {
  let mem: MemoryDb;
  let identity: SigningIdentity;

  beforeAll(async () => {
    mem = await openMemoryDb();
    const keys = await generateExtractableKeyPair();
    const certificatePem = await createSelfSignedCertificate(keys, {
      cuit: DEMO_COMPANY.cuit,
      razonSocial: DEMO_COMPANY.razonSocial,
      alias: 'facturador-demo',
    });
    identity = { cuit: DEMO_COMPANY.cuit, privateKey: await importSigningKey(await exportPkcs8(keys.privateKey)), certificatePem };
  });
  afterAll(() => mem.close());

  let sim: SimulatedAfip;
  let tap: Wiretap;
  let invoices: InvoiceRepo;
  let sales: SaleRepo;
  let steps: IssueStep[];
  let deps: IssueDeps;

  beforeEach(async () => {
    await mem.reset();
    sim = new SimulatedAfip({ store: new SimStateRepo(mem.db), latencyMs: [0, 0], clock: () => NOW });
    tap = new Wiretap(sim);
    invoices = new InvoiceRepo(mem.db);
    sales = new SaleRepo(mem.db);
    steps = [];
    deps = {
      wsaa: new WsaaClient(tap, new TicketCacheRepo(mem.db), () => NOW),
      wsfe: new WsfeClient(tap, 'homo'),
      identity,
      env: 'homo',
      company: DEMO_COMPANY,
      invoices,
      sales,
      clock: () => NOW,
      onStep: (s) => steps.push(s),
      recoveryDelayMs: 0,
    };
  });

  async function saleWith(lines: SaleLine[] = LINES): Promise<string> {
    const sale = await sales.create();
    await sales.saveDraft({ ...sale, lines });
    return sale.id;
  }

  async function factura(over: Partial<IssueInput> = {}): Promise<IssueInput> {
    return { saleId: await saleWith(over.lines), kind: 'factura', letter: 'B', lines: LINES, receiver: ANONYMOUS, ...over };
  }

  const OTHER_REGISTER = '6f1c1b8e-0000-4000-8000-000000000004';

  /** Turns a row into a copy synced from another register, as the sync applier marks it. */
  async function markCopy(id: string): Promise<void> {
    await mem.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', [OTHER_REGISTER, id]));
  }

  /** The PendingInvoice fields of a stored invoice. */
  function pendingOf(i: Invoice) {
    const { saleId, kind, letter, cbteTipo, ptoVta, cbteFch, environment, docTipo, docNro, condicionIvaReceptorId, receiverName, totals, associatedInvoiceId } = i;
    return { saleId, kind, letter, cbteTipo, ptoVta, cbteFch, environment, docTipo, docNro, condicionIvaReceptorId, receiverName, totals, associatedInvoiceId };
  }

  it('authorizes nº 1 with a CAE and the AFIP QR, and marks the sale invoiced', async () => {
    const input = await factura();
    const out = await issueInvoice(deps, input);

    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({
      status: 'authorized', nro: 1, cbteTipo: 6, ptoVta: 3, cbteFch: '2026-12-05', caeVto: '2026-12-15',
      saleId: input.saleId, receiverName: 'Consumidor final',
    });
    expect(out.invoice.totals.total).toBe(5055000);
    expect(out.invoice.cae).toMatch(/^7\d{13}$/);
    expect(out.invoice.qrUrl).toMatch(/^https:\/\/www\.afip\.gob\.ar\/fe\/qr\/\?p=/);
    const qr = JSON.parse(atob(out.invoice.qrUrl!.split('?p=')[1]));
    expect(qr).toMatchObject({ fecha: '2026-12-05', cuit: 30712345671, ptoVta: 3, tipoCmp: 6, nroCmp: 1, importe: 50550 });
    expect(qr.codAut).toBe(Number(out.invoice.cae));

    expect(await invoices.get(out.invoice.id)).toEqual(out.invoice);
    expect((await sales.get(input.saleId!))!.status).toBe('invoiced');
    expect(steps).toEqual(['login', 'numbering', 'authorizing', 'saving']);
    expect(tap.count('FECAESolicitar')).toBe(1);
  });

  it('dates the comprobante in Argentina time (CbteFch yyyymmdd)', async () => {
    const late = new Date('2026-12-06T02:30:00Z'); // 23:30 on the 5th in Argentina
    sim = new SimulatedAfip({ store: new SimStateRepo(mem.db), latencyMs: [0, 0], clock: () => late });
    tap = new Wiretap(sim);
    deps = { ...deps, wsaa: new WsaaClient(tap, new TicketCacheRepo(mem.db), () => late), wsfe: new WsfeClient(tap, 'homo'), clock: () => late };
    const out = await issueInvoice(deps, await factura());
    expect(out.invoice.cbteFch).toBe('2026-12-05');
    expect(tap.bodies('FECAESolicitar')[0]).toContain('<ar:CbteFch>20261205</ar:CbteFch>');
  });

  it('runs inside the sale lock fac-sale-<saleId>, then the Web Lock fac-issue-<env>-<cuit>-<pv>-<tipo>', async () => {
    const names: string[] = [];
    deps.locks = { request: (name, fn) => (names.push(name), fn()) };
    const input = await factura();
    const { invoice } = await issueInvoice(deps, input);
    expect(names).toEqual([`fac-sale-${input.saleId}`, 'fac-issue-homo-30712345671-3-6']);

    names.length = 0;
    await retryInvoice(deps, invoice.id);
    expect(names).toEqual([`fac-sale-${input.saleId}`, 'fac-issue-homo-30712345671-3-6']);

    names.length = 0;
    const nc = await issueInvoice(deps, { ...input, kind: 'nc', associated: invoice });
    expect(names).toEqual([`fac-nc-${invoice.id}`, 'fac-issue-homo-30712345671-3-8']);
    names.length = 0;
    await retryInvoice(deps, nc.invoice.id);
    expect(names).toEqual([`fac-nc-${invoice.id}`, 'fac-issue-homo-30712345671-3-8']);
  });

  it('M1: two concurrent runs for one sale with different letters (two tabs, two clients) get one CAE', async () => {
    const input = await factura();
    const asA = { ...input, letter: 'A' as const, receiver: { docTipo: 80, docNro: '30700000016', condicionIvaReceptorId: 1, name: 'Ferretería Los Andes S.A.' } };
    const [b, a] = await Promise.all([issueInvoice(deps, input), issueInvoice(deps, asA)]);
    expect(tap.count('FECAESolicitar')).toBe(1);
    expect(a.invoice.id).toBe(b.invoice.id);
    const authorized = (await invoices.forSale(input.saleId!)).filter((i) => i.status === 'authorized');
    expect(authorized).toHaveLength(1);
  });

  it('Resultado R: rejected, the number is released, the observations are kept; a retry gets nº 1', async () => {
    sim.rejectNext(10016);
    const input = await factura();
    const out = await issueInvoice(deps, input);

    expect(out.status).toBe('rejected');
    expect(out.invoice).toMatchObject({ status: 'rejected', nro: null, cae: null });
    expect(out.invoice.observations).toEqual([{ code: 10016, msg: 'Rechazo simulado' }]);
    expect((await sales.get(input.saleId!))!.status).toBe('open');

    const again = await issueInvoice(deps, { ...input, existingInvoiceId: out.invoice.id });
    expect(again.status).toBe('authorized');
    expect(again.invoice).toMatchObject({ id: out.invoice.id, nro: 1, status: 'authorized' });
    expect((await sales.get(input.saleId!))!.status).toBe('invoiced');
  });

  it("failNext('after'): AFIP authorized but the answer was lost → recovered by FECompConsultar, ONE FECAESolicitar", async () => {
    tap.next('FECAESolicitar', (forward) => {
      sim.failNext('after');
      return forward();
    });
    const out = await issueInvoice(deps, await factura());

    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ nro: 1, status: 'authorized' });
    expect(out.invoice.cae).toMatch(/^7\d{13}$/);
    expect(out.invoice.qrUrl).toMatch(/^https:\/\/www\.afip\.gob\.ar\/fe\/qr\/\?p=/);
    expect(tap.count('FECAESolicitar')).toBe(1);
    expect(tap.count('FECompConsultar')).toBe(1);
    expect(steps).toContain('recovering');
    expect(steps).toEqual(['login', 'numbering', 'authorizing', 'recovering', 'saving']);
  });

  it("failNext('before'): AFIP never saw it → FECompConsultar says 602 → retried automatically, still nº 1", async () => {
    tap.next('FECAESolicitar', (forward) => {
      sim.failNext('before');
      return forward();
    });
    const out = await issueInvoice(deps, await factura());

    expect(out.status).toBe('authorized');
    expect(out.invoice.nro).toBe(1);
    expect(tap.count('FECAESolicitar')).toBe(2);
    expect(tap.count('FECompConsultar')).toBe(1);
    expect(steps).toEqual(['login', 'numbering', 'authorizing', 'recovering', 'numbering', 'authorizing', 'saving']);
  });

  it('an unparseable FECAESolicitar answer is an unknown outcome (recovered), never a rejection', async () => {
    tap.next('FECAESolicitar', async (forward) => {
      await forward(); // AFIP processed it…
      return { status: 502, body: 'upstream connect error', durationMs: 0 }; // …but the answer is garbage
    });
    const out = await issueInvoice(deps, await factura());

    expect(out.status).toBe('authorized');
    expect(out.invoice.nro).toBe(1);
    expect(tap.count('FECAESolicitar')).toBe(1);
  });

  it('when FECompConsultar fails too: stays unknown holding its number; the retry recovers it with no second FECAESolicitar', async () => {
    tap.next('FECAESolicitar', (forward) => {
      sim.failNext('after');
      return forward();
    });
    tap.next('FECompConsultar', async () => timeout());
    const input = await factura();

    const err = await issueInvoice(deps, input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IssueUnknownError);
    const held = (err as IssueUnknownError).invoice;
    expect(held).toMatchObject({ status: 'unknown', nro: 1, cae: null });
    expect((await invoices.get(held.id))!.status).toBe('unknown');
    expect((await sales.get(input.saleId!))!.status).toBe('open');

    steps.length = 0;
    const out = await retryInvoice(deps, held.id);
    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ id: held.id, nro: 1 });
    expect(steps).toEqual(['login', 'recovering', 'saving']);
    expect(tap.count('FECAESolicitar')).toBe(1);
    expect((await sales.get(input.saleId!))!.status).toBe('invoiced');
  });

  it('issuing the same sale again recovers its unresolved invoice instead of requesting a new CAE', async () => {
    tap.next('FECAESolicitar', (forward) => {
      sim.failNext('after');
      return forward();
    });
    tap.next('FECompConsultar', async () => timeout());
    const input = await factura();
    await expect(issueInvoice(deps, input)).rejects.toBeInstanceOf(IssueUnknownError);

    const out = await issueInvoice(deps, input);
    expect(out.status).toBe('authorized');
    expect(out.invoice.nro).toBe(1);
    expect(tap.count('FECAESolicitar')).toBe(1);
    expect(await invoices.forSale(input.saleId!)).toHaveLength(1);
  });

  it('issuing an invoiced sale again returns its invoice and asks AFIP for nothing', async () => {
    const input = await factura();
    const first = await issueInvoice(deps, input);
    const calls = tap.log.length;

    const second = await issueInvoice(deps, input);
    expect(second.status).toBe('authorized');
    expect(second.invoice.id).toBe(first.invoice.id);
    expect(tap.log.length).toBe(calls);
  });

  /** What the simulator holds for point of sale 3, Factura B (6). */
  async function atAfip(): Promise<{ last: number; issued: string[]; cae: (nro: number) => string | undefined }> {
    const state = await new SimStateRepo(mem.db).load();
    return {
      last: state?.last['3-6'] ?? 0,
      issued: Object.keys(state?.issued ?? {}).filter((k) => k.startsWith('3-6-')),
      cae: (nro) => state?.issued[`3-6-${nro}`]?.cae,
    };
  }

  it('Ruling 13: AFIP commits the timed-out nº 1 after the consult said 602 → nº 1 is adopted, never a nº 2', async () => {
    let commitLate!: () => Promise<AfipResponse>;
    tap.next('FECAESolicitar', async (forward) => {
      commitLate = forward; // AFIP is still processing it…
      return timeout(); // …but our side gave up
    });
    tap.next('FECompConsultar', async (forward) => {
      const res = await forward(); // 602: not there yet
      await commitLate(); // then the late commit lands
      return res;
    });
    const out = await issueInvoice(deps, await factura());

    const afip = await atAfip();
    expect(afip.issued).toEqual(['3-6-1']);
    expect(afip.last).toBe(1);
    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ status: 'authorized', nro: 1, cae: afip.cae(1) });
    expect(tap.count('FECAESolicitar')).toBe(1);
  });

  it('Ruling 13: the late commit lands between numbering and the retry → R 10016 is reconciled, not a rejection', async () => {
    let commitLate!: () => Promise<AfipResponse>;
    tap.next('FECAESolicitar', async (forward) => {
      commitLate = forward;
      return timeout();
    });
    tap.next('FECAESolicitar', async (forward) => {
      await commitLate(); // nº 1 lands at AFIP right before the retry asks for nº 1 again
      return forward(); // → R 10016
    });
    const input = await factura();
    const out = await issueInvoice(deps, input);

    const afip = await atAfip();
    expect(afip.issued).toEqual(['3-6-1']);
    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ status: 'authorized', nro: 1, cae: afip.cae(1) });
    expect(tap.count('FECAESolicitar')).toBe(2);
    expect((await sales.get(input.saleId!))!.status).toBe('invoiced');
  });

  it('Ruling 13: a tried number that someone else took meanwhile is skipped and the next one is requested', async () => {
    tap.next('FECAESolicitar', async () => timeout()); // never reached AFIP
    tap.next('FECompConsultar', async (forward) => {
      const res = await forward(); // 602
      // another system (or tab without our lock) takes nº 1 with other data
      const store = new SimStateRepo(mem.db);
      const state = (await store.load())!;
      state.last['3-6'] = 1;
      state.issued['3-6-1'] = { cae: '70000000000009', caeFchVto: '20261215', docTipo: 96, docNro: '22333444', impTotal: '100.00', cbteFch: '20261205' };
      await store.save(state);
      return res;
    });
    const out = await issueInvoice(deps, await factura());

    const afip = await atAfip();
    expect(afip.issued.sort()).toEqual(['3-6-1', '3-6-2']);
    expect(out.invoice).toMatchObject({ status: 'authorized', nro: 2, cae: afip.cae(2) });
    expect(tap.count('FECompConsultar')).toBe(2); // the 602, then nº 1 again (someone else's)
  });

  it('waits recoveryDelayMs before consulting after a lost answer', async () => {
    deps.recoveryDelayMs = 60;
    let failedAt = 0;
    let consultedAt = 0;
    tap.next('FECAESolicitar', async (forward) => {
      sim.failNext('after');
      return forward().catch((e: unknown) => {
        failedAt = performance.now();
        throw e;
      });
    });
    tap.next('FECompConsultar', (forward) => {
      consultedAt = performance.now();
      return forward();
    });
    const out = await issueInvoice(deps, await factura());
    expect(out.status).toBe('authorized');
    expect(consultedAt - failedAt).toBeGreaterThanOrEqual(55);
  });

  it('two concurrent issues of the same sale (a double click) get one CAE', async () => {
    const input = await factura();
    const [a, b] = await Promise.all([issueInvoice(deps, input), issueInvoice(deps, input)]);
    expect(a.invoice.id).toBe(b.invoice.id);
    expect(a.status).toBe('authorized');
    expect(tap.count('FECAESolicitar')).toBe(1);
  });

  it('AFIP holds the number with different data → needs_review, never authorized', async () => {
    await new SimStateRepo(mem.db).save({
      last: {},
      issued: {
        '3-6-1': { cae: '70000000000001', caeFchVto: '20261215', docTipo: 96, docNro: '12345678', impTotal: '999.00', cbteFch: '20261205' },
      },
      tokens: [],
    });
    tap.next('FECAESolicitar', async () => timeout());
    const out = await issueInvoice(deps, await factura());

    expect(out.status).toBe('needs_review');
    expect(out.invoice).toMatchObject({ status: 'needs_review', nro: 1, cae: null });
    expect(out.invoice.reviewNote).toContain('999,00');
    expect(tap.count('FECAESolicitar')).toBe(1);
  });

  it('I1: needs_review → "Revisado: no es esta venta" → the sale is issued again and authorized with a new number', async () => {
    const someoneElse = { cae: '70000000000001', caeFchVto: '20261215', docTipo: 96, docNro: '12345678', impTotal: '999.00', cbteFch: '20261205' };
    await new SimStateRepo(mem.db).save({ last: {}, issued: { '3-6-1': someoneElse }, tokens: [] });
    tap.next('FECAESolicitar', async () => timeout());
    const input = await factura();
    const review = await issueInvoice(deps, input);
    expect(review.invoice).toMatchObject({ status: 'needs_review', nro: 1 });
    // AFIP's own numbering is past the number someone else used.
    const store = new SimStateRepo(mem.db);
    await store.save({ ...(await store.load())!, last: { '3-6': 1 }, issued: { '3-6-1': someoneElse } });
    // Still locked: issuing again only reports the review.
    expect((await issueInvoice(deps, input)).status).toBe('needs_review');

    await dismissReview(invoices, review.invoice.id);
    const released = (await invoices.get(review.invoice.id))!;
    expect(released).toMatchObject({ status: 'rejected', nro: null, cae: null });
    expect(released.errors.at(-1)).toEqual({ code: 0, msg: expect.stringContaining('(nº probados: 1)') as string });

    const out = await issueInvoice(deps, input);
    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ status: 'authorized', nro: 2 });
    expect((await atAfip()).issued.sort()).toEqual(['3-6-1', '3-6-2']);
    expect((await atAfip()).cae(1)).toBe(someoneElse.cae);
    expect((await sales.get(input.saleId!))!.status).toBe('invoiced');
  });

  it('dismissReview only releases a needs_review invoice', async () => {
    const { invoice } = await issueInvoice(deps, await factura());
    await expect(dismissReview(invoices, invoice.id)).rejects.toThrow(/revisar/);
    expect((await invoices.get(invoice.id))!.status).toBe('authorized');
  });

  it("a copy synced from another register is never an attempt, a recovery or a review of this run", async () => {
    const input = await factura();
    // As the sync applier writes it: no sale, marked with the register that wrote it.
    const copy = await invoices.insertPending({
      saleId: null,
      kind: 'factura',
      letter: 'B',
      cbteTipo: 6,
      ptoVta: 4,
      cbteFch: '2026-12-05',
      environment: deps.company.environment,
      docTipo: 99,
      docNro: '0',
      condicionIvaReceptorId: 5,
      receiverName: 'Consumidor final',
      totals: { total: 100, neto: 83, iva: 17, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 83, importe: 17 }] },
      associatedInvoiceId: null,
    });
    await invoices.setNumber(copy.id, 7);
    await invoices.markUnknown(copy.id);
    await markCopy(copy.id);
    const out = await issueInvoice(deps, input);
    expect(out.status).toBe('authorized');
    expect(out.invoice.id).not.toBe(copy.id);
    expect(await invoices.get(copy.id)).toMatchObject({ status: 'unknown', nro: 7, ptoVta: 4, syncedFrom: OTHER_REGISTER });
    expect(tap.count('FECompConsultar')).toBe(0);
  });

  it('refuses to retry, cancel or dismiss a copy synced from another register, even one under this punto de venta', async () => {
    const { invoice } = await issueInvoice(deps, await factura());
    await markCopy(invoice.id);
    const copy = (await invoices.get(invoice.id))!;
    await expect(retryInvoice(deps, copy.id)).rejects.toThrow(/otra caja/);
    await expect(
      issueInvoice(deps, { saleId: null, kind: 'nc', letter: 'B', lines: LINES, receiver: ANONYMOUS, associated: copy }),
    ).rejects.toThrow(/otra caja/);

    const review = await invoices.insertPending({ ...pendingOf(copy), cbteFch: '2026-12-05' });
    await invoices.setNumber(review.id, 9);
    await invoices.markNeedsReview(review.id, 'otros datos');
    await markCopy(review.id);
    await expect(dismissReview(invoices, review.id)).rejects.toThrow(/otra caja/);
    expect((await invoices.get(review.id))!.status).toBe('needs_review');
  });

  describe('after the punto de venta changed with sync off (3 → 5), the invoices of 3 are still this register\'s', () => {
    const moved = (): IssueDeps => ({ ...deps, company: { ...deps.company, puntoVenta: 5 } });

    /** A factura AFIP authorized under 3 whose answer was lost, and the consult failed too: unknown, holding nº 1. */
    async function lostUnder3(): Promise<{ input: IssueInput; lost: Invoice }> {
      const input = await factura();
      tap.next('FECAESolicitar', async (forward) => {
        await forward();
        return timeout();
      });
      tap.next('FECompConsultar', async () => timeout());
      await expect(issueInvoice(deps, input)).rejects.toBeInstanceOf(IssueUnknownError);
      const [lost] = await invoices.forSale(input.saleId!);
      expect(lost).toMatchObject({ status: 'unknown', nro: 1, ptoVta: 3 });
      return { input, lost };
    }

    it('issuing the sale again recovers its unknown invoice of 3 instead of requesting a second CAE', async () => {
      const { input, lost } = await lostUnder3();
      const out = await issueInvoice(moved(), input);
      expect(out.status).toBe('authorized');
      expect(out.invoice).toMatchObject({ id: lost.id, ptoVta: 3, nro: 1, status: 'authorized' });
      expect(tap.count('FECAESolicitar')).toBe(1);
      expect(await invoices.forSale(input.saleId!)).toHaveLength(1);
    });

    it('"Reintentar" settles the unknown invoice of 3 with AFIP', async () => {
      const { lost } = await lostUnder3();
      const out = await retryInvoice(moved(), lost.id);
      expect(out.status).toBe('authorized');
      expect(out.invoice).toMatchObject({ id: lost.id, ptoVta: 3, nro: 1 });
      expect(tap.count('FECAESolicitar')).toBe(1);
    });

    it('"Anular con nota de crédito" credits an authorized factura of 3 (the credit note goes out under 5)', async () => {
      const { invoice } = await issueInvoice(deps, await factura());
      const nc = await issueInvoice(moved(), {
        saleId: invoice.saleId, kind: 'nc', letter: 'B', lines: LINES, receiver: ANONYMOUS, associated: invoice,
      });
      expect(nc.status).toBe('authorized');
      expect(nc.invoice).toMatchObject({ kind: 'nc', ptoVta: 5, associatedInvoiceId: invoice.id });
    });

    it('"Revisado: no es esta venta" releases a needs_review invoice of 3', async () => {
      const { invoice } = await issueInvoice(deps, await factura());
      const review = await invoices.insertPending({ ...pendingOf(invoice), saleId: null });
      await invoices.setNumber(review.id, 9);
      await invoices.markNeedsReview(review.id, 'otros datos');
      expect(await dismissReview(invoices, review.id)).toMatchObject({ status: 'rejected', nro: null });
    });
  });

  it('gives up after two automatic retries and leaves the invoice unknown with a clear error', async () => {
    tap.every('FECAESolicitar', async () => timeout());
    const err = await issueInvoice(deps, await factura()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(IssueUnknownError);
    expect((err as Error).message).toMatch(/AFIP/);
    expect((err as IssueUnknownError).invoice).toMatchObject({ status: 'unknown', nro: 1 });
    expect(tap.count('FECAESolicitar')).toBe(3);
    expect(tap.count('FECompConsultar')).toBe(3);
  });

  it("frees a number held by another sale's unresolved invoice once AFIP confirms it does not have it", async () => {
    tap.next('FECAESolicitar', async () => timeout());
    tap.next('FECompConsultar', async () => timeout());
    const stuck = await factura();
    const err = (await issueInvoice(deps, stuck).catch((e: unknown) => e)) as IssueUnknownError;
    expect(err.invoice).toMatchObject({ status: 'unknown', nro: 1 });

    const other = await factura();
    const out = await issueInvoice(deps, other);
    expect(out.invoice).toMatchObject({ status: 'authorized', nro: 1, saleId: other.saleId });
    const released = (await invoices.get(err.invoice.id))!;
    expect(released).toMatchObject({ status: 'rejected', nro: null });
    expect(released.errors.at(-1)).toEqual({ code: 0, msg: expect.stringContaining('(nº probados: 1)') as string });

    const later = await issueInvoice(deps, stuck);
    expect(later.invoice).toMatchObject({ id: err.invoice.id, status: 'authorized', nro: 2 });
  });

  it('never recovers or releases a copy holding the number here: the run stops and says which register resolves it', async () => {
    // Another register's unresolved nº 1 under punto de venta 3, which this register now uses too.
    const copy = await invoices.insertPending({
      saleId: null, kind: 'factura', letter: 'B', cbteTipo: 6, ptoVta: 3, cbteFch: '2026-12-05',
      environment: deps.company.environment, docTipo: 99, docNro: '0', condicionIvaReceptorId: 5,
      receiverName: 'Consumidor final',
      totals: { total: 100, neto: 83, iva: 17, exento: 0, noGravado: 0, alicuotas: [{ ivaId: 5, base: 83, importe: 17 }] },
      associatedInvoiceId: null,
    });
    await invoices.setNumber(copy.id, 1);
    await invoices.markUnknown(copy.id);
    await markCopy(copy.id);
    const input = await factura();

    await expect(issueInvoice(deps, input)).rejects.toThrow(/nº 1 .*otra caja/);
    expect(await invoices.get(copy.id)).toMatchObject({ status: 'unknown', nro: 1, ptoVta: 3, syncedFrom: OTHER_REGISTER });
    expect(tap.count('FECompConsultar')).toBe(0);
    expect(tap.count('FECAESolicitar')).toBe(0);
    const [mine] = await invoices.forSale(input.saleId!);
    expect(mine).toMatchObject({ status: 'pending', nro: null, syncedFrom: null });
  });

  it('credit note for an authorized B: Nota de crédito B (8) with CbtesAsoc pointing at the original', async () => {
    const input = await factura();
    const original = (await issueInvoice(deps, input)).invoice;
    steps.length = 0;

    const nc = await issueInvoice(deps, {
      saleId: original.saleId, kind: 'nc', letter: original.letter, lines: LINES, receiver: ANONYMOUS, associated: original,
    });

    expect(nc.status).toBe('authorized');
    expect(nc.invoice).toMatchObject({ kind: 'nc', cbteTipo: 8, nro: 1, associatedInvoiceId: original.id, letter: 'B' });
    expect(nc.invoice.totals).toEqual(original.totals);
    const body = tap.bodies('FECAESolicitar').at(-1)!;
    expect(body).toContain('<ar:CbteTipo>8</ar:CbteTipo>');
    expect(body).toContain('<ar:CbtesAsoc>');
    expect(body).toContain(
      '<ar:CbteAsoc><ar:Tipo>6</ar:Tipo><ar:PtoVta>3</ar:PtoVta><ar:Nro>1</ar:Nro><ar:Cuit>30712345671</ar:Cuit><ar:CbteFch>20261205</ar:CbteFch></ar:CbteAsoc>',
    );
    expect(body).toContain('<ar:Nro>1</ar:Nro>');

    // a second request for the same original returns the same credit note
    const again = await issueInvoice(deps, {
      saleId: original.saleId, kind: 'nc', letter: original.letter, lines: LINES, receiver: ANONYMOUS, associated: original,
    });
    expect(again.invoice.id).toBe(nc.invoice.id);
    expect(tap.count('FECAESolicitar')).toBe(2);
  });

  it('Ruling 18: a Factura C with an exento line (Monotributo emitter) is authorized with everything in ImpNeto', async () => {
    deps.company = { ...DEMO_COMPANY, condicionIva: 'MONO' };
    const lines: SaleLine[] = [...LINES, { productId: null, code: 'EX1', description: 'Libro', qtyMilli: 1000, unitPrice: 30000, iva: { kind: 'exento' } }];
    const out = await issueInvoice(deps, await factura({ letter: 'C', lines }));
    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ cbteTipo: 11, letter: 'C' });
    expect(out.invoice.totals).toEqual({ total: 5085000, neto: 5085000, iva: 0, exento: 0, noGravado: 0, alicuotas: [] });
    const body = tap.bodies('FECAESolicitar')[0];
    expect(body).toContain('<ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>50850.00</ar:ImpNeto><ar:ImpOpEx>0.00</ar:ImpOpEx>');
    expect(body).not.toContain('<ar:Iva>');
  });

  it('consumidor final at or above the threshold with no document: ReceiverIdRequiredError before any AFIP call', async () => {
    const big: SaleLine[] = [
      { productId: null, code: 'X1', description: 'Heladera', qtyMilli: 1000, unitPrice: CONSUMIDOR_FINAL_ID_THRESHOLD, iva: IVA_21 },
    ];
    const input = await factura({ lines: big });
    await expect(issueInvoice(deps, input)).rejects.toBeInstanceOf(ReceiverIdRequiredError);
    expect(tap.log).toHaveLength(0);
    expect(await invoices.list()).toEqual([]);

    // with a DNI it goes through
    const out = await issueInvoice(deps, { ...input, receiver: { ...ANONYMOUS, docTipo: 96, docNro: '30111222' } });
    expect(out.status).toBe('authorized');
    expect(out.invoice).toMatchObject({ docTipo: 96, docNro: '30111222' });
  });

  describe('C1: the AFIP environment is part of the issue scope', () => {
    const HOMO = { ...DEMO_COMPANY, environment: 'homo' as const };
    const PROD = { ...DEMO_COMPANY, environment: 'prod' as const };
    let prodTap: Wiretap;

    /** Producción: its own servers (a separate simulator) and the company switched to prod. */
    function prodDeps(): IssueDeps {
      const prodSim = new SimulatedAfip({ store: new MemSimStore(), latencyMs: [0, 0], clock: () => NOW });
      prodTap = new Wiretap(prodSim);
      return {
        ...deps,
        wsaa: new WsaaClient(prodTap, new TicketCacheRepo(mem.db), () => NOW),
        wsfe: new WsfeClient(prodTap, 'prod'),
        env: 'prod',
        company: PROD,
      };
    }

    beforeEach(() => {
      deps.company = HOMO;
    });

    it('a credit note for a homologación invoice is refused in producción, before any AFIP call', async () => {
      const original = (await issueInvoice(deps, await factura())).invoice;
      expect(original.environment).toBe('homo');
      const prod = prodDeps();

      await expect(
        issueInvoice(prod, {
          saleId: original.saleId, kind: 'nc', letter: original.letter, lines: LINES, receiver: ANONYMOUS, associated: original,
        }),
      ).rejects.toThrow(/Homologación/);
      expect(prodTap.log).toHaveLength(0);
      expect((await invoices.list()).filter((i) => i.kind === 'nc')).toEqual([]);
    });

    it('an unknown homologación attempt is never consulted from producción: the sale is refused', async () => {
      tap.next('FECAESolicitar', (forward) => {
        sim.failNext('after');
        return forward();
      });
      tap.next('FECompConsultar', async () => timeout());
      const input = await factura();
      const err = (await issueInvoice(deps, input).catch((e: unknown) => e)) as IssueUnknownError;
      expect(err.invoice).toMatchObject({ status: 'unknown', nro: 1, environment: 'homo' });
      const prod = prodDeps();

      await expect(issueInvoice(prod, input)).rejects.toThrow(
        'Esta venta tiene un comprobante sin resolver en Homologación: volvé a ese entorno para resolverlo.',
      );
      await expect(retryInvoice(prod, err.invoice.id)).rejects.toThrow(/otro entorno/);
      expect(prodTap.log).toHaveLength(0);
      expect(await invoices.get(err.invoice.id)).toMatchObject({ status: 'unknown', nro: 1, environment: 'homo', cae: null });
      expect(await invoices.forSale(input.saleId!)).toHaveLength(1);
    });

    it('a rejected homologación row is not reused in producción: a new prod row is issued', async () => {
      sim.rejectNext(10016);
      const input = await factura();
      const rejected = (await issueInvoice(deps, input)).invoice;
      expect(rejected).toMatchObject({ status: 'rejected', environment: 'homo' });

      const out = await issueInvoice(prodDeps(), input);
      expect(out.status).toBe('authorized');
      expect(out.invoice.id).not.toBe(rejected.id);
      expect(out.invoice).toMatchObject({ environment: 'prod', nro: 1 });
      expect(await invoices.get(rejected.id)).toMatchObject({ status: 'rejected', environment: 'homo' });
    });
  });

  it('retryInvoice of an authorized invoice changes nothing', async () => {
    const { invoice } = await issueInvoice(deps, await factura());
    const calls = tap.log.length;
    const out = await retryInvoice(deps, invoice.id);
    expect(out).toEqual({ status: 'authorized', invoice: expect.objectContaining({ id: invoice.id, cae: invoice.cae }) as Invoice });
    expect(tap.log.length).toBe(calls);
  });
});
