// @vitest-environment node
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { SaleLine } from '../models';
import { seedDemo } from '../seed-demo';
import { ClientRepo } from './client-repo';
import { ProductRepo } from './product-repo';
import { SaleNotEditableError, SaleRepo } from './sale-repo';

describe('SaleRepo', () => {
  let mem: MemoryDb;
  let repo: SaleRepo;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(async () => {
    await mem.reset();
    repo = new SaleRepo(mem.db);
  });

  it('create() opens an empty sale', async () => {
    const s = await repo.create();
    expect(s).toMatchObject({ status: 'open', clientId: null, client: null, paymentMethod: null, lines: [], total: 0 });
    expect(s.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(s.createdAt)).not.toBeNaN();
  });

  it('saveDraft then get round-trips fractional quantities and prices', async () => {
    const s = await repo.create();
    const lines: SaleLine[] = [
      { productId: null, code: 'A', description: 'Fraccionado', qtyMilli: 1500, unitPrice: 100000, iva: { kind: 'gravado', ivaId: 5 } },
      { productId: null, code: 'B', description: 'Exento', qtyMilli: 1000, unitPrice: 30000, iva: { kind: 'exento' } },
    ];
    await repo.saveDraft({ ...s, lines });
    const got = (await repo.get(s.id))!;
    expect(got.lines).toEqual(lines);
    expect(got.total).toBe(180000);
  });

  it('saveDraft replaces the lines and stores the client snapshot', async () => {
    await seedDemo(mem.db);
    const yerba = (await new ProductRepo(mem.db).search('7790001'))[0];
    const juana = (await new ClientRepo(mem.db).search('juana'))[0];
    const s = await repo.create();
    const line: SaleLine = { productId: yerba.id, code: yerba.code, description: yerba.description, qtyMilli: 2000, unitPrice: yerba.price, iva: yerba.iva };
    await repo.saveDraft({ ...s, lines: [line, { ...line, qtyMilli: 1000 }] });
    await repo.saveDraft({ ...s, client: juana, clientId: juana.id, lines: [line] });
    const got = (await repo.get(s.id))!;
    expect(got.lines).toEqual([line]);
    expect(got.total).toBe(970000);
    expect(got.clientId).toBe(juana.id);
    expect(got.client).toEqual(juana);
  });

  it('list filters by status; setStatus and setPayment persist', async () => {
    const a = await repo.create();
    const b = await repo.create();
    await repo.setStatus(b.id, 'quote');
    await repo.setPayment(b.id, 'Efectivo');
    expect((await repo.list(['open'])).map((s) => s.id)).toEqual([a.id]);
    expect(await repo.list(['quote'])).toEqual([expect.objectContaining({ id: b.id, status: 'quote', paymentMethod: 'Efectivo' })]);
    expect(await repo.list(['open', 'quote'])).toHaveLength(2);
  });

  it('an invoiced sale can no longer be edited or reopened', async () => {
    const s = await repo.create();
    await repo.setStatus(s.id, 'invoiced');
    await expect(repo.saveDraft({ ...s, lines: [] })).rejects.toBeInstanceOf(SaleNotEditableError);
    await expect(repo.setStatus(s.id, 'open')).rejects.toBeInstanceOf(SaleNotEditableError);
  });

  it('get returns null for unknown or malformed ids', async () => {
    expect(await repo.get('00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(await repo.get('abc')).toBeNull();
  });
});
