// @vitest-environment node
import { isValidCuit } from '../domain/cuit';
import { MemoryDb, openMemoryDb } from './memory-db.spec-util';
import { ClientRepo } from './repos/client-repo';
import { CompanyRepo } from './repos/company-repo';
import { ProductRepo } from './repos/product-repo';
import { DEMO_COMPANY, seedDemo } from './seed-demo';

describe('seedDemo', () => {
  let mem: MemoryDb;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(() => mem.reset());

  it('pins the demo company (spec §7)', () => {
    expect(DEMO_COMPANY).toEqual({
      cuit: '30712345671',
      razonSocial: 'Almacén El Faro S.R.L.',
      condicionIva: 'RI',
      domicilio: 'Calle 7 nº 1234, La Plata',
      inicioActividades: '2019-07-01',
      iibb: '30-71234567-1',
      environment: 'demo',
      puntoVenta: 3,
    });
    expect(isValidCuit(DEMO_COMPANY.cuit)).toBe(true);
  });

  it('is idempotent: seeding twice leaves exactly 4 clients and one copy of each product', async () => {
    await seedDemo(mem.db);
    const productsAfterFirst = (await new ProductRepo(mem.db).list()).length;
    await seedDemo(mem.db);
    expect(await new ClientRepo(mem.db).list()).toHaveLength(4);
    expect(await new ProductRepo(mem.db).list()).toHaveLength(productsAfterFirst);
    expect(await new CompanyRepo(mem.db).get()).toEqual(DEMO_COMPANY);
  });

  it('does not clobber edits made after the first seed', async () => {
    await seedDemo(mem.db);
    const products = new ProductRepo(mem.db);
    const yerba = (await products.search('7790001'))[0];
    await products.upsert({ ...yerba, price: 500000 });
    await seedDemo(mem.db);
    expect((await products.get(yerba.id))!.price).toBe(500000);
  });

  it('seeds about 30 products across Almacén, Bazar and Electricidad, with the pinned ones', async () => {
    await seedDemo(mem.db);
    const products = await new ProductRepo(mem.db).list();
    expect(products.length).toBeGreaterThanOrEqual(28);
    expect(products.length).toBeLessThanOrEqual(32);
    expect(new Set(products.map((p) => p.category))).toEqual(new Set(['Almacén', 'Bazar', 'Electricidad']));
    const byCode = new Map(products.map((p) => [p.code, p]));
    const pinned = (code: string) => {
      const p = byCode.get(code)!;
      return { description: p.description, price: p.price, iva: p.iva };
    };
    expect(pinned('7790001')).toEqual({ description: 'Yerba mate 1 kg', price: 485000, iva: { kind: 'gravado', ivaId: 5 } });
    expect(pinned('7790204')).toEqual({ description: 'Lámpara LED 9 W luz fría', price: 235000, iva: { kind: 'gravado', ivaId: 5 } });
    expect(pinned('7790118')).toEqual({ description: 'Termo acero inoxidable 1 L', price: 3850000, iva: { kind: 'gravado', ivaId: 5 } });
    expect(pinned('7790310')).toEqual({ description: 'Leche entera 1 L', price: 169000, iva: { kind: 'gravado', ivaId: 4 } });
    expect(pinned('7790311')).toEqual({ description: 'Pan lactal grande', price: 315000, iva: { kind: 'gravado', ivaId: 4 } });
  });

  it('seeds the four clients with the default consumidor final', async () => {
    await seedDemo(mem.db);
    const clients = new ClientRepo(mem.db);
    const shape = (await clients.list()).map((c) => [c.razonSocial, c.docTipo, c.docNro, c.condicionIvaReceptorId, c.isDefault]);
    expect(shape).toEqual(expect.arrayContaining([
      ['Consumidor final', 99, '0', 5, true],
      ['Ferretería Los Andes S.A.', 80, '30700000016', 1, false],
      ['Juana Pérez', 80, '27123456780', 6, false],
      ['Carlos Gómez', 96, '30111222', 5, false],
    ]));
    expect((await clients.defaultClient())!.razonSocial).toBe('Consumidor final');
    expect(isValidCuit('30700000016') && isValidCuit('27123456780')).toBe(true);
  });
});
