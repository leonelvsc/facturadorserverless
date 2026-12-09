import { EnvironmentInjector, createEnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { WorkspaceService } from '../../core/workspace';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import type { Client, Product } from '../../data/models';
import { ClientRepo } from '../../data/repos/client-repo';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import { ProductRepo } from '../../data/repos/product-repo';
import { SaleRepo } from '../../data/repos/sale-repo';
import { DEMO_COMPANY, seedDemo } from '../../data/seed-demo';
import { computeInvoiceTotals } from '../../domain/invoice-rules';
import { SaleStore } from './sale-store';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SaleStore', () => {
  let mem: MemoryDb;
  let products: ProductRepo;
  let clients: ClientRepo;
  let sales: SaleRepo;
  let injector: EnvironmentInjector;
  let destroyed: boolean;
  let store: SaleStore;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());

  beforeEach(async () => {
    await mem.reset();
    await seedDemo(mem.db);
    products = new ProductRepo(mem.db);
    clients = new ClientRepo(mem.db);
    sales = new SaleRepo(mem.db);
    TestBed.configureTestingModule({
      providers: [{ provide: WorkspaceService, useValue: { company: signal(DEMO_COMPANY), puntoVentaPending: signal(false) } }],
    });
    TestBed.inject(Database).openWith(mem.db);
    injector = createEnvironmentInjector([SaleStore], TestBed.inject(EnvironmentInjector));
    destroyed = false;
    store = injector.get(SaleStore);
    await store.load();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (!destroyed) {
      await store.flush();
      injector.destroy();
    }
  });

  async function byCode(code: string): Promise<Product> {
    const found = (await products.search(code)).find((p) => p.code === code);
    if (!found) throw new Error(`no product ${code}`);
    return found;
  }

  async function clientNamed(name: string): Promise<Client> {
    const [c] = await clients.search(name);
    if (!c) throw new Error(`no client ${name}`);
    return c;
  }

  it('starts an unsaved draft for the default client (Consumidor final → B, Factura 6)', async () => {
    expect(store.sale()).not.toBeNull();
    expect(store.client()?.razonSocial).toBe('Consumidor final');
    expect(store.lines()).toEqual([]);
    expect(store.letter()).toBe('B');
    expect(store.cbteTipo()).toBe(6);
    expect(store.canInvoice()).toBe(false);
    expect(await sales.list(['open', 'quote'])).toEqual([]);
  });

  it('worked example: Yerba ×2, Lámpara and Termo total 50.550,00 as a B', async () => {
    store.addProduct(await byCode('7790001'), 2000);
    store.addProduct(await byCode('7790204'));
    store.addProduct(await byCode('7790118'));
    expect(store.totals().total).toBe(5055000);
    expect(store.totals().neto).toBe(4177686);
    expect(store.totals().iva).toBe(877314);
    expect(store.letter()).toBe('B');
    expect(store.itemCount()).toBe(4);
    expect(store.canInvoice()).toBe(true);
  });

  it('setClient(Ferretería Los Andes) switches to A, Factura 1', async () => {
    store.addProduct(await byCode('7790001'));
    store.setClient(await clientNamed('Ferretería Los Andes'));
    expect(store.client()?.condicionIvaReceptorId).toBe(1);
    expect(store.letter()).toBe('A');
    expect(store.cbteTipo()).toBe(1);
    expect(store.totals().alicuotas).toEqual([{ ivaId: 5, base: 400826, importe: 84174 }]);
  });

  it('adding the same product twice merges it into one line', async () => {
    const yerba = await byCode('7790001');
    store.addProduct(yerba);
    store.addProduct(yerba);
    expect(store.lines()).toHaveLength(1);
    expect(store.lines()[0]).toMatchObject({ productId: yerba.id, code: '7790001', qtyMilli: 2000, unitPrice: 485000 });
  });

  it('setQty changes a quantity, and setQty(i, 0) removes the line', async () => {
    store.addProduct(await byCode('7790001'));
    store.addProduct(await byCode('7790204'));
    store.setQty(1, 1500);
    expect(store.lines()[1].qtyMilli).toBe(1500);
    store.setQty(0, 0);
    expect(store.lines().map((l) => l.code)).toEqual(['7790204']);
    store.remove(0);
    expect(store.lines()).toEqual([]);
  });

  it('persists a burst of changes once, 300 ms after the last one', async () => {
    const saveDraft = vi.spyOn(SaleRepo.prototype, 'saveDraft');
    const yerba = await byCode('7790001');
    store.addProduct(yerba);
    store.addProduct(yerba);
    store.setQty(0, 5000);
    await sleep(150);
    expect(saveDraft).not.toHaveBeenCalled();
    await sleep(300);
    await store.flush();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    const saved = await sales.get(store.sale()!.id);
    expect(saved?.status).toBe('open');
    expect(saved?.lines).toEqual([expect.objectContaining({ code: '7790001', qtyMilli: 5000 })]);
    expect(saved?.client?.razonSocial).toBe('Consumidor final');
    expect(saved?.total).toBe(2425000);
  });

  it('flushes a pending change when it is destroyed', async () => {
    store.addProduct(await byCode('7790204'));
    injector.destroy();
    destroyed = true;
    await vi.waitFor(async () => {
      const [saved] = await sales.list(['open']);
      expect(saved?.lines.map((l) => l.code)).toEqual(['7790204']);
    });
  });

  it('saveAs(quote) stores the status, load(id) reopens it, and reset() starts a new empty draft', async () => {
    store.addProduct(await byCode('7790118'));
    store.setClient(await clientNamed('Juana Pérez'));
    await store.saveAs('quote');
    const id = store.sale()!.id;
    expect((await sales.get(id))?.status).toBe('quote');

    await store.reset();
    expect(store.sale()!.id).toBe('');
    expect(store.lines()).toEqual([]);
    expect(store.client()?.razonSocial).toBe('Consumidor final');

    await store.load(id);
    expect(store.sale()?.id).toBe(id);
    expect(store.sale()?.status).toBe('quote');
    expect(store.client()?.razonSocial).toBe('Juana Pérez');
    expect(store.letter()).toBe('A');
    expect(store.lines().map((l) => l.code)).toEqual(['7790118']);
  });

  it('load() of an invoiced or unknown sale starts a new draft instead', async () => {
    const invoiced = await sales.create();
    await sales.setStatus(invoiced.id, 'invoiced');
    await store.load(invoiced.id);
    expect(store.sale()?.id).toBe('');
    await store.load('00000000-0000-4000-8000-000000000000');
    expect(store.sale()?.id).toBe('');
  });

  describe('read-only while an invoice outcome is unresolved (Ruling 14)', () => {
    async function pendingInvoiceFor(saleId: string, nro: number | null, environment: 'demo' | 'homo' = 'demo', ptoVta = 3) {
      const repo = new InvoiceRepo(mem.db);
      const inv = await repo.insertPending({
        saleId, kind: 'factura', letter: 'B', cbteTipo: 6, ptoVta, cbteFch: '2026-12-05', environment,
        docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, receiverName: 'Consumidor final',
        totals: computeInvoiceTotals([], 'B'), associatedInvoiceId: null,
      });
      if (nro !== null) await repo.setNumber(inv.id, nro);
      return { repo, inv };
    }

    async function savedSale(): Promise<string> {
      store.addProduct(await byCode('7790001'));
      await store.flush();
      return store.sale()!.id;
    }

    it('locks on load when a numbered invoice is pending, unknown or needs_review, and mutations do nothing', async () => {
      const id = await savedSale();
      const { repo, inv } = await pendingInvoiceFor(id, 142);
      for (const mark of [async () => undefined, () => repo.markUnknown(inv.id), () => repo.markNeedsReview(inv.id, 'otros datos')]) {
        await mark();
        await store.load(id);
        expect(store.readOnly()).toBe(true);
        store.addProduct(await byCode('7790204'));
        store.setQty(0, 5000);
        store.setClient(await clientNamed('Ferretería Los Andes'));
        store.remove(0);
        expect(store.lines().map((l) => [l.code, l.qtyMilli])).toEqual([['7790001', 1000]]);
        expect(store.client()?.razonSocial).toBe('Consumidor final');
        expect(store.canInvoice()).toBe(true); // the checkout dialog can still retry
      }
    });

    it('says why it is locked: retry here, review in Comprobantes, or settle it in its own environment', async () => {
      const id = await savedSale();
      const { repo, inv } = await pendingInvoiceFor(id, 142);
      await store.refreshLock();
      expect(store.lock()).toEqual({ kind: 'retry' });
      await repo.markUnknown(inv.id);
      await store.refreshLock();
      expect(store.lock()).toEqual({ kind: 'retry' });
      await repo.markNeedsReview(inv.id, 'otros datos');
      await store.refreshLock();
      expect(store.lock()).toEqual({ kind: 'review' });
      await repo.markRejected(inv.id, { observations: [], errors: [] });
      await store.refreshLock();
      expect(store.lock()).toBeNull();
      await pendingInvoiceFor(id, 7, 'homo');
      await store.refreshLock();
      expect(store.lock()).toEqual({ kind: 'elsewhere', environment: 'homo' });
      expect(store.readOnly()).toBe(true);
    });

    it('an unresolved invoice issued under an earlier punto de venta still locks its sale (sync off, 7 → 3)', async () => {
      const id = await savedSale();
      const { repo, inv } = await pendingInvoiceFor(id, 142, 'demo', 7);
      await repo.markUnknown(inv.id);
      await store.load(id);
      expect(store.lock()).toEqual({ kind: 'retry' });
      expect(store.readOnly()).toBe(true);
    });

    it('stays editable for an invoice without a number or a rejected one', async () => {
      const id = await savedSale();
      const { repo, inv } = await pendingInvoiceFor(id, null);
      await store.load(id);
      expect(store.readOnly()).toBe(false);
      await repo.setNumber(inv.id, 7);
      await repo.markRejected(inv.id, { observations: [], errors: [{ code: 10016, msg: 'x' }] });
      await store.load(id);
      expect(store.readOnly()).toBe(false);
      store.addProduct(await byCode('7790204'));
      expect(store.lines()).toHaveLength(2);
    });

    it('refreshLock re-evaluates after the dialog closes, and a new sale is never locked', async () => {
      const id = await savedSale();
      expect(store.readOnly()).toBe(false);
      await pendingInvoiceFor(id, 9);
      await store.refreshLock();
      expect(store.readOnly()).toBe(true);
      await store.reset();
      expect(store.readOnly()).toBe(false);
    });
  });
});
