// @vitest-environment node
import type { CompanyEnvironment, PendingInvoice } from '../models';
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { CajaRepo, CajaYaCerradaError, RetiroError } from './caja-repo';
import { InvoiceRepo } from './invoice-repo';

const base: PendingInvoice = {
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta: 3,
  cbteFch: '2026-12-05',
  environment: 'homo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: { total: 0, neto: 0, iva: 0, exento: 0, noGravado: 0, alicuotas: [] },
  associatedInvoiceId: null,
};
const OTHER_REGISTER = '6f1c1b8e-0000-4000-8000-000000000004';

describe('CajaRepo', () => {
  let mem: MemoryDb;
  let repo: CajaRepo;
  let invoices: InvoiceRepo;
  let nro = 0;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(async () => {
    await mem.reset();
    repo = new CajaRepo(mem.db);
    invoices = new InvoiceRepo(mem.db);
    nro = 0;
  });

  async function sale(paymentMethod: string | null): Promise<string> {
    const [row] = await mem.db.save((tx) =>
      tx.query<{ id: string }>('insert into sale (payment_method) values ($1) returning id', [paymentMethod]),
    );
    return row.id;
  }

  async function add(
    p: { total: number; env?: CompanyEnvironment; kind?: 'factura' | 'nc'; payment?: string | null; saleId?: string | null },
    status: 'authorized' | 'pending' | 'unknown' | 'needs_review' | 'rejected' = 'authorized',
  ) {
    const saleId = p.saleId !== undefined ? p.saleId : p.payment === undefined ? null : await sale(p.payment);
    const inv = await invoices.insertPending({
      ...base,
      saleId,
      kind: p.kind ?? 'factura',
      environment: p.env ?? 'homo',
      totals: { ...base.totals, total: p.total },
    });
    await authorize(inv.id, status);
    return inv;
  }

  async function authorize(id: string, status: string) {
    const n = ++nro;
    if (status === 'authorized') {
      await invoices.setNumber(id, n);
      await invoices.markAuthorized(id, { cae: `7612345678${String(n).padStart(4, '0')}`, caeVto: '2026-12-15', observations: [], qrUrl: null });
    } else if (status === 'unknown') {
      await invoices.setNumber(id, n);
      await invoices.markUnknown(id);
    } else if (status === 'rejected') {
      await invoices.markRejected(id, { observations: [], errors: [] });
    } else if (status === 'needs_review') {
      await mem.db.save((tx) => tx.query("update invoice set status = 'needs_review' where id = $1", [id]));
    }
  }

  it('open counts only own authorized invoices of the environment without a cierre', async () => {
    await add({ total: 1000_00, payment: 'efectivo' });
    const copy = await add({ total: 9_00 });
    await mem.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', [OTHER_REGISTER, copy.id]));
    await add({ total: 7_00, env: 'prod' });
    await add({ total: 1_00 }, 'pending');
    await add({ total: 2_00 }, 'unknown');
    await add({ total: 3_00 }, 'needs_review');
    await add({ total: 4_00 }, 'rejected');

    const open = await repo.open('homo');
    expect(open).toMatchObject({ environment: 'homo', numero: 1, since: null });
    expect(open.totals).toMatchObject({ count: 1, total: 1000_00 });
    expect(open.efectivo).toEqual({ inicial: 0, caja: 1000_00, enCaja: 1000_00 });
    expect(open.firstInvoiceAt).not.toBeNull();
  });

  it('close saves cierre 1, marks exactly the open invoices and starts an empty caja', async () => {
    await add({ total: 45300_00, payment: 'efectivo' });
    // Not in the caja, so never marked: a copy from another register, another environment's invoice, a pending one.
    const copy = await add({ total: 9_00 });
    await mem.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', [OTHER_REGISTER, copy.id]));
    const prod = await add({ total: 7_00, env: 'prod' });
    const pending = await add({ total: 1_00 }, 'pending');
    const cierre = await repo.close('homo', 40000_00, 1);
    expect(cierre).toMatchObject({
      environment: 'homo',
      numero: 1,
      efectivoInicial: 0,
      efectivoCaja: 4530000,
      efectivoRetirado: 4000000,
      efectivoFinal: 530000,
      totals: { count: 1, total: 4530000, byPayment: { efectivo: 4530000 } },
    });
    const untouched = await mem.db.query<{ id: string; cierre_id: string | null }>(
      'select id, cierre_id from invoice where id = any($1::uuid[]) order by id',
      [[copy.id, prod.id, pending.id]],
    );
    expect(untouched).toHaveLength(3);
    expect(untouched.map((r) => r.cierre_id)).toEqual([null, null, null]);
    const marked = await mem.db.query<{ n: string }>('select count(*) as n from invoice where cierre_id = $1', [cierre.id]);
    expect(Number(marked[0].n)).toBe(1);

    const open = await repo.open('homo');
    expect(open.totals.count).toBe(0);
    expect(open.efectivo.inicial).toBe(530000);
    expect(open.numero).toBe(2);
    expect(open.since).toBe(cierre.closedAt);
    expect(await repo.cierres('homo')).toEqual([cierre]);
  });

  it('a late invoice joins the caja open when it is authorized; the closed cierre never changes', async () => {
    await add({ total: 100_00, payment: 'efectivo' });
    const late = await add({ total: 50_00, payment: 'efectivo' }, 'pending');
    const cierre = await repo.close('homo', 0, 1);
    expect(cierre.totals.count).toBe(1);

    await invoices.setNumber(late.id, 99);
    await invoices.markAuthorized(late.id, { cae: '76123456789099', caeVto: '2026-12-15', observations: [], qrUrl: null });
    const open = await repo.open('homo');
    expect(open.totals).toMatchObject({ count: 1, total: 50_00 });
    expect(await repo.get(cierre.id)).toEqual(cierre);
  });

  it('a credit note in a later caja subtracts there', async () => {
    const s = await sale('efectivo');
    await add({ total: 100_00, saleId: s });
    const cierre = await repo.close('homo', 0, 1);
    await add({ total: 30_00, kind: 'nc', saleId: s });

    const open = await repo.open('homo');
    expect(open.totals).toMatchObject({ count: 1, total: -30_00, creditNotes: 30_00 });
    expect(open.efectivo).toEqual({ inicial: 100_00, caja: -30_00, enCaja: 70_00 });
    expect(await repo.get(cierre.id)).toEqual(cierre);
  });

  it('environments keep their own numbering and efectivo', async () => {
    await add({ total: 100_00, payment: 'efectivo' });
    await repo.close('homo', 0, 1);
    await add({ total: 10_00, payment: 'efectivo' });
    const second = await repo.close('homo', 0, 2);
    await add({ total: 5_00, env: 'prod', payment: 'efectivo' });
    const prod = await repo.close('prod', 0, 1);

    expect(second).toMatchObject({ numero: 2, efectivoInicial: 100_00 });
    expect(prod).toMatchObject({ numero: 1, efectivoInicial: 0 });
    expect((await repo.cierres('homo')).map((c) => c.numero)).toEqual([2, 1]);
    expect(await repo.get('6f1c1b8e-0000-4000-8000-0000000000ff')).toBeNull();
  });

  it('retirado out of range throws RetiroError and writes nothing', async () => {
    await add({ total: 100_00, payment: 'efectivo' });
    for (const retirado of [-1, 100_00 + 1]) {
      const err = await repo.close('homo', retirado, 1).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RetiroError);
      expect((err as RetiroError).max).toBe(100_00);
      expect((err as RetiroError).message).toContain('$ 0,00');
    }
    expect(await repo.cierres('homo')).toEqual([]);
    expect((await repo.open('homo')).totals.count).toBe(1);
  });

  it('negative efectivo carries negative', async () => {
    const s = await sale('efectivo');
    await add({ total: 100_00, saleId: s });
    await repo.close('homo', 100_00, 1);
    await add({ total: 150_00, kind: 'nc', saleId: s });
    const cierre = await repo.close('homo', 0, 2);
    expect(cierre.efectivoFinal).toBe(-150_00);

    const open = await repo.open('homo');
    expect(open.efectivo.inicial).toBe(-150_00);
    const err = await repo.close('homo', 1, 3).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetiroError);
    expect((err as RetiroError).max).toBe(0);
  });

  it('an empty caja can be closed', async () => {
    const cierre = await repo.close('demo', 0, 1);
    expect(cierre).toMatchObject({ numero: 1, totals: { count: 0, total: 0 }, efectivoFinal: 0 });
  });

  it('close counts an invoice authorized after open() was read', async () => {
    await add({ total: 10_00, payment: 'efectivo' });
    const seen = await repo.open('homo');
    await add({ total: 20_00, payment: 'efectivo' });
    const cierre = await repo.close('homo', 0, seen.numero);
    expect(cierre.totals.count).toBe(seen.totals.count + 1);
    expect(cierre.efectivoFinal).toBe(30_00);
  });

  const STALE_1 =
    'Esta caja ya se cerró (cierre nº 1), quizás en otra pestaña. Revisá los totales y confirmá de nuevo.';

  it('a second close with the same expected numero throws CajaYaCerradaError and saves nothing', async () => {
    await add({ total: 100_00, payment: 'efectivo' });
    const first = await repo.close('homo', 0, 1);
    await add({ total: 20_00, payment: 'efectivo' });

    const err = await repo.close('homo', 0, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CajaYaCerradaError);
    expect((err as CajaYaCerradaError).message).toBe(STALE_1);
    expect(await repo.cierres('homo')).toEqual([first]);
    // The invoice authorized since stays in the open caja, cierre nº 2.
    const open = await repo.open('homo');
    expect(open).toMatchObject({ numero: 2, totals: { count: 1, total: 20_00 } });
    expect(await mem.db.query('select 1 from invoice where cierre_id is null')).toHaveLength(1);
  });

  it('two tabs confirming cierre nº 1 at once save one cierre', async () => {
    await add({ total: 100_00, payment: 'efectivo' });
    const results = await Promise.allSettled([repo.close('homo', 0, 1), repo.close('homo', 0, 1)]);
    const saved = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(saved).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(CajaYaCerradaError);
    expect((refused[0] as PromiseRejectedResult).reason.message).toBe(STALE_1);
    expect((await repo.cierres('homo')).map((c) => c.numero)).toEqual([1]);
  });

  it('a stale close is refused before the efectivo retirado is checked', async () => {
    await add({ total: 100_00, payment: 'efectivo' });
    await repo.close('homo', 100_00, 1);
    const err = await repo.close('homo', 100_00, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CajaYaCerradaError);
    expect(await repo.cierres('homo')).toHaveLength(1);
  });
});
