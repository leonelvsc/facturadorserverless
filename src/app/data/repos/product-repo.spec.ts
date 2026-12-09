// @vitest-environment node
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { ProductInput } from '../models';
import { seedDemo } from '../seed-demo';
import { ProductRepo } from './product-repo';

const base: ProductInput = {
  code: 'T-1',
  barcode: null,
  description: 'Producto de prueba',
  price: 100000,
  iva: { kind: 'gravado', ivaId: 5 },
  category: null,
};

describe('ProductRepo', () => {
  let mem: MemoryDb;
  let repo: ProductRepo;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(async () => {
    await mem.reset();
    repo = new ProductRepo(mem.db);
  });

  const codes = async (q: string) => (await repo.search(q)).map((p) => p.code);

  it('search is accent- and case-insensitive over the description', async () => {
    await seedDemo(mem.db);
    expect(await codes('lampara')).toContain('7790204');
    expect(await codes('YERBA')).toContain('7790001');
    expect(await codes('LÁMPARA  fría')).toEqual(['7790204']);
  });

  it('search matches the code and the barcode, exact matches first', async () => {
    await seedDemo(mem.db);
    await repo.upsert({ ...base, code: 'X-9', barcode: '7791234567890', description: 'Con código de barras' });
    expect(await codes('4567')).toEqual(['X-9']);
    expect((await codes('7790118'))[0]).toBe('7790118');
  });

  it('search treats % and _ in the query literally', async () => {
    await repo.upsert({ ...base, code: 'A', description: 'Descuento 50%' });
    await repo.upsert({ ...base, code: 'B', description: 'Sin comodines' });
    expect(await codes('%')).toEqual(['A']);
    expect(await codes('_')).toEqual([]);
  });

  it('round-trips money exactly (4177686 cents)', async () => {
    const p = await repo.upsert({ ...base, price: 4177686 });
    expect(p.price).toBe(4177686);
    expect((await repo.get(p.id))!.price).toBe(4177686);
  });

  it('round-trips every IVA treatment', async () => {
    const ex = await repo.upsert({ ...base, code: 'EX', iva: { kind: 'exento' } });
    const ng = await repo.upsert({ ...base, code: 'NG', iva: { kind: 'no_gravado' } });
    const r105 = await repo.upsert({ ...base, code: 'R105', iva: { kind: 'gravado', ivaId: 4 } });
    expect((await repo.get(ex.id))!.iva).toEqual({ kind: 'exento' });
    expect((await repo.get(ng.id))!.iva).toEqual({ kind: 'no_gravado' });
    expect((await repo.get(r105.id))!.iva).toEqual({ kind: 'gravado', ivaId: 4 });
  });

  it('upsert by id updates the product and keeps search in sync', async () => {
    const p = await repo.upsert(base);
    expect(p).toEqual({ ...base, id: p.id, tileSlot: null, active: true });
    await repo.upsert({ ...p, description: 'Ñandú de peluche' });
    expect(await repo.list()).toHaveLength(1);
    expect(await codes('nandu')).toEqual(['T-1']);
    expect(await codes('prueba')).toEqual([]);
  });

  it('upsert without an id on an existing code updates that product', async () => {
    const p = await repo.upsert(base);
    const again = await repo.upsert({ ...base, price: 123456 });
    expect(again.id).toBe(p.id);
    expect((await repo.get(p.id))!.price).toBe(123456);
  });

  it('remove is a soft delete: hidden from search, list and tiles, still readable by id', async () => {
    const p = await repo.upsert({ ...base, tileSlot: 2 });
    await repo.remove(p.id);
    expect(await repo.search('prueba')).toEqual([]);
    expect(await repo.list()).toEqual([]);
    expect(await repo.tiles()).toEqual([]);
    expect(await repo.get(p.id)).toMatchObject({ active: false, tileSlot: null });
    expect(await repo.list({ includeInactive: true })).toHaveLength(1);
  });

  it('tiles() returns the six seeded products in slot order', async () => {
    await seedDemo(mem.db);
    const tiles = await repo.tiles();
    expect(tiles.map((t) => t.tileSlot)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(tiles.map((t) => t.description)).toEqual([
      'Yerba mate 1 kg',
      'Café molido 500 g',
      'Lámpara LED 9 W luz fría',
      'Pilas AA x4',
      'Termo acero inoxidable 1 L',
      'Bombilla alpaca',
    ]);
  });

  it('assignTile moves a slot from its previous product, and null clears it', async () => {
    const a = await repo.upsert({ ...base, code: 'A', tileSlot: 1 });
    const b = await repo.upsert({ ...base, code: 'B' });
    await repo.assignTile(b.id, 1);
    expect((await repo.tiles()).map((t) => t.code)).toEqual(['B']);
    expect((await repo.get(a.id))!.tileSlot).toBeNull();
    await repo.assignTile(b.id, null);
    expect(await repo.tiles()).toEqual([]);
  });

  it('get returns null for unknown or malformed ids', async () => {
    expect(await repo.get('00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(await repo.get('not-a-uuid')).toBeNull();
  });
});
