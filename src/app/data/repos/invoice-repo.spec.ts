// @vitest-environment node
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { PendingInvoice } from '../models';
import { InvoiceRepo, InvoiceStateError } from './invoice-repo';
import { SaleRepo } from './sale-repo';

const pending: PendingInvoice = {
  saleId: null,
  kind: 'factura',
  letter: 'B',
  cbteTipo: 6,
  ptoVta: 3,
  cbteFch: '2026-12-05',
  environment: 'demo',
  docTipo: 99,
  docNro: '0',
  condicionIvaReceptorId: 5,
  receiverName: 'Consumidor final',
  totals: {
    total: 5055000,
    neto: 4177686,
    iva: 877314,
    exento: 0,
    noGravado: 0,
    alicuotas: [{ ivaId: 5, base: 4177686, importe: 877314 }],
  },
  associatedInvoiceId: null,
};

const authorized = { cae: '76123456789012', caeVto: '2026-12-15', observations: [], qrUrl: 'https://www.afip.gob.ar/fe/qr/?p=x' };

describe('InvoiceRepo', () => {
  let mem: MemoryDb;
  let repo: InvoiceRepo;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(async () => {
    await mem.reset();
    repo = new InvoiceRepo(mem.db);
  });

  it("list({ own: true }) keeps this register's invoices of every punto de venta, never copies synced from another", async () => {
    const first = await repo.insertPending(pending);
    // The punto de venta changed since: still this register's invoice.
    const later = await repo.insertPending({ ...pending, ptoVta: 5 });
    const copy = await repo.insertPending({ ...pending, ptoVta: 4 });
    const other = '6f1c1b8e-0000-4000-8000-000000000004';
    await mem.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', [other, copy.id]));

    expect((await repo.list({ own: true })).map((i) => i.id).sort()).toEqual([first.id, later.id].sort());
    expect((await repo.list({ own: false })).map((i) => i.id)).toEqual([copy.id]);
    expect(await repo.list()).toHaveLength(3);
    expect((await repo.get(first.id))?.syncedFrom).toBeNull();
    expect((await repo.get(copy.id))?.syncedFrom).toBe(other);
  });

  it('lastAuthorized gives the latest own authorized invoice of the environment, never a copy, a pending one or another environment', async () => {
    expect(await repo.lastAuthorized('demo')).toBeNull();
    const authorize = async (p: PendingInvoice, nro: number) => {
      const inv = await repo.insertPending(p);
      await repo.setNumber(inv.id, nro);
      await repo.markAuthorized(inv.id, { ...authorized, cae: `7612345678${String(nro).padStart(4, '0')}` });
      return inv;
    };
    const first = await authorize(pending, 1);
    const second = await authorize(pending, 2);
    // Later ones that do not count: a pending invoice, another environment's, a copy synced from another register.
    await repo.insertPending(pending);
    await authorize({ ...pending, environment: 'homo' }, 1);
    const copy = await authorize({ ...pending, ptoVta: 4 }, 9);
    await mem.db.save((tx) => tx.query('update invoice set synced_from = $1 where id = $2', ['6f1c1b8e-0000-4000-8000-000000000004', copy.id]));

    expect(await repo.lastAuthorized('demo')).toEqual({ ptoVta: 3, nro: 2, createdAt: (await repo.get(second.id))!.createdAt });
    expect((await repo.lastAuthorized('homo'))?.nro).toBe(1);
    expect(await repo.lastAuthorized('prod')).toBeNull();
    expect((await repo.get(first.id))?.status).toBe('authorized');
  });

  it('insertPending stores the computed amounts with no number', async () => {
    const inv = await repo.insertPending(pending);
    expect(inv).toEqual({
      ...pending,
      id: inv.id,
      nro: null,
      status: 'pending',
      cae: null,
      caeVto: null,
      observations: [],
      errors: [],
      qrUrl: null,
      reviewNote: null,
      syncedFrom: null,
      createdAt: inv.createdAt,
    });
    expect(await repo.get(inv.id)).toEqual(inv);
  });

  it('setNumber then markAuthorized persists the CAE', async () => {
    const inv = await repo.insertPending(pending);
    await repo.setNumber(inv.id, 142);
    await repo.markAuthorized(inv.id, { ...authorized, observations: [{ code: 10217, msg: 'Obs' }] });
    expect(await repo.get(inv.id)).toMatchObject({
      nro: 142, status: 'authorized', cae: '76123456789012', caeVto: '2026-12-15',
      observations: [{ code: 10217, msg: 'Obs' }], qrUrl: authorized.qrUrl,
    });
  });

  it('rejects a second invoice with the same environment, point of sale, type and number', async () => {
    const a = await repo.insertPending(pending);
    await repo.setNumber(a.id, 1);
    await repo.markAuthorized(a.id, authorized);
    const b = await repo.insertPending(pending);
    await expect(repo.setNumber(b.id, 1)).rejects.toThrow(/unique|duplicate/i);

    const nc = await repo.insertPending({ ...pending, kind: 'nc', cbteTipo: 8, associatedInvoiceId: a.id });
    await repo.setNumber(nc.id, 1);
    await expect(repo.markAuthorized(nc.id, { ...authorized, cae: '76123456789013' })).resolves.toBeUndefined();
  });

  it('markRejected releases the number and keeps the errors and observations', async () => {
    const inv = await repo.insertPending(pending);
    await repo.setNumber(inv.id, 1);
    await repo.markRejected(inv.id, { observations: [{ code: 1, msg: "o'k \"x\"" }], errors: [{ code: 10016, msg: 'Nro' }] });
    expect(await repo.get(inv.id)).toMatchObject({
      status: 'rejected', nro: null, observations: [{ code: 1, msg: "o'k \"x\"" }], errors: [{ code: 10016, msg: 'Nro' }],
    });
  });

  it('markUnknown and markNeedsReview record the state and the note', async () => {
    const inv = await repo.insertPending(pending);
    await repo.setNumber(inv.id, 7);
    await repo.markUnknown(inv.id);
    expect((await repo.get(inv.id))!.status).toBe('unknown');
    await repo.markNeedsReview(inv.id, 'AFIP tiene el 7 con otro importe');
    expect(await repo.get(inv.id)).toMatchObject({ status: 'needs_review', nro: 7, reviewNote: 'AFIP tiene el 7 con otro importe' });
  });

  it('never lets an authorized invoice go back or change its CAE', async () => {
    const inv = await repo.insertPending(pending);
    await repo.setNumber(inv.id, 1);
    await repo.markAuthorized(inv.id, authorized);
    await expect(repo.markAuthorized(inv.id, authorized)).resolves.toBeUndefined();
    await expect(repo.markAuthorized(inv.id, { ...authorized, cae: '99999999999999' })).rejects.toBeInstanceOf(InvoiceStateError);
    await expect(repo.markRejected(inv.id, { observations: [], errors: [] })).rejects.toBeInstanceOf(InvoiceStateError);
    await expect(repo.markUnknown(inv.id)).rejects.toBeInstanceOf(InvoiceStateError);
    await expect(repo.markNeedsReview(inv.id, 'x')).rejects.toBeInstanceOf(InvoiceStateError);
    await expect(repo.setNumber(inv.id, 2)).rejects.toBeInstanceOf(InvoiceStateError);
    expect(await repo.get(inv.id)).toMatchObject({ status: 'authorized', nro: 1, cae: authorized.cae });
  });

  it('accepts AFIP yyyymmdd dates and stores them as yyyy-mm-dd', async () => {
    const inv = await repo.insertPending({ ...pending, cbteFch: '20261205' });
    await repo.setNumber(inv.id, 1);
    await repo.markAuthorized(inv.id, { ...authorized, caeVto: '20261215' });
    expect(await repo.get(inv.id)).toMatchObject({ cbteFch: '2026-12-05', caeVto: '2026-12-15' });
  });

  it('list filters by status and date range; forSale finds the invoices of a sale', async () => {
    const sale = await new SaleRepo(mem.db).create();
    const a = await repo.insertPending({ ...pending, saleId: sale.id, cbteFch: '2026-12-01' });
    const b = await repo.insertPending({ ...pending, cbteFch: '2026-12-05' });
    await repo.setNumber(b.id, 1);
    await repo.markAuthorized(b.id, authorized);

    expect((await repo.list()).map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect((await repo.list({ status: ['authorized'] })).map((i) => i.id)).toEqual([b.id]);
    expect((await repo.list({ from: '2026-12-02' })).map((i) => i.id)).toEqual([b.id]);
    expect((await repo.list({ to: '2026-12-01' })).map((i) => i.id)).toEqual([a.id]);
    expect((await repo.forSale(sale.id)).map((i) => i.id)).toEqual([a.id]);
  });

  it('hasAny tells whether any invoice exists', async () => {
    expect(await repo.hasAny()).toBe(false);
    await repo.insertPending(pending);
    expect(await repo.hasAny()).toBe(true);
  });

  it('list filters by environment', async () => {
    const homo = await repo.insertPending({ ...pending, environment: 'homo' });
    const prod = await repo.insertPending({ ...pending, environment: 'prod' });
    expect((await repo.list({ environment: 'homo' })).map((i) => i.id)).toEqual([homo.id]);
    expect((await repo.list({ environment: 'prod', status: ['pending'] })).map((i) => i.id)).toEqual([prod.id]);
    expect(await repo.list({ environment: 'demo' })).toEqual([]);
  });
});
