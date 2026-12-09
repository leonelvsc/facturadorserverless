// @vitest-environment node
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { seedDemo } from '../seed-demo';
import { ClientRepo } from './client-repo';

describe('ClientRepo', () => {
  let mem: MemoryDb;
  let repo: ClientRepo;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(async () => {
    await mem.reset();
    repo = new ClientRepo(mem.db);
    await seedDemo(mem.db);
  });

  it('search is accent- and case-insensitive over the name and the document number', async () => {
    expect((await repo.search('PEREZ')).map((c) => c.razonSocial)).toEqual(['Juana Pérez']);
    expect((await repo.search('30700000016')).map((c) => c.razonSocial)).toEqual(['Ferretería Los Andes S.A.']);
  });

  it('defaultClient() is the seeded consumidor final, and a new default replaces it', async () => {
    const first = await repo.defaultClient();
    expect(first).toMatchObject({ docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, isDefault: true });
    const juana = (await repo.search('juana'))[0];
    await repo.upsert({ ...juana, isDefault: true });
    expect((await repo.defaultClient())!.id).toBe(juana.id);
    expect((await repo.get(first!.id))!.isDefault).toBe(false);
  });

  it('upsert inserts, updates by id, and merges by document when there is no id', async () => {
    const c = await repo.upsert({
      docTipo: 80, docNro: '20301112220', razonSocial: 'Nuevo SRL', condicionIvaReceptorId: 1, domicilio: null, email: 'a@b.ar',
    });
    expect(c).toMatchObject({ razonSocial: 'Nuevo SRL', email: 'a@b.ar', isDefault: false });
    await repo.upsert({ ...c, razonSocial: 'Nuevo S.R.L.' });
    const merged = await repo.upsert({
      docTipo: 80, docNro: '20301112220', razonSocial: 'Desde el padrón', condicionIvaReceptorId: 1, domicilio: 'Calle 1', email: null,
    });
    expect(merged.id).toBe(c.id);
    expect(await repo.get(c.id)).toMatchObject({ razonSocial: 'Desde el padrón', domicilio: 'Calle 1' });
    expect(await repo.list()).toHaveLength(5);
  });
});
