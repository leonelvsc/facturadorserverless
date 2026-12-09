// @vitest-environment node
import { SimState } from '../../afip/simulated/simulated-afip';
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { SimStateRepo } from './sim-state-repo';

describe('SimStateRepo', () => {
  let mem: MemoryDb;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(() => mem.reset());

  it('load returns null, then the saved state; save overwrites', async () => {
    const repo = new SimStateRepo(mem.db);
    expect(await repo.load()).toBeNull();

    const state: SimState = { last: { '3-6': 1 }, issued: {}, tokens: ['tok-1'] };
    await repo.save(state);
    expect(await repo.load()).toEqual(state);

    const next: SimState = { last: { '3-6': 2, '3-1': 1 }, issued: {}, tokens: [] };
    await repo.save(next);
    expect(await new SimStateRepo(mem.db).load()).toEqual(next);
  });
});
