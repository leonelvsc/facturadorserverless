// @vitest-environment node
import { AccessTicket } from '../../afip/wsaa-client';
import { MemoryDb, openMemoryDb } from '../memory-db.spec-util';
import { TicketCacheRepo } from './ticket-cache-repo';

describe('TicketCacheRepo', () => {
  let mem: MemoryDb;
  let repo: TicketCacheRepo;

  beforeAll(async () => {
    mem = await openMemoryDb();
  });
  afterAll(() => mem.close());
  beforeEach(async () => {
    await mem.reset();
    repo = new TicketCacheRepo(mem.db);
  });

  const ticket: AccessTicket = { token: 'PD94bWwg', sign: 'c2lnbg==', expiresAt: '2026-12-06T07:00:00.000Z' };

  it('returns null when nothing is cached, then round-trips put/get', async () => {
    expect(await repo.get('homo', '30712345671', 'wsfe')).toBeNull();
    await repo.put('homo', '30712345671', 'wsfe', ticket);
    expect(await repo.get('homo', '30712345671', 'wsfe')).toEqual(ticket);
  });

  it('keys by environment, CUIT and service, and put overwrites', async () => {
    await repo.put('homo', '30712345671', 'wsfe', ticket);
    expect(await repo.get('prod', '30712345671', 'wsfe')).toBeNull();
    expect(await repo.get('homo', '30712345671', 'ws_sr_constancia_inscripcion')).toBeNull();

    const next: AccessTicket = { token: 't2', sign: 's2', expiresAt: '2026-12-06T04:00:00.000-03:00' };
    await repo.put('homo', '30712345671', 'wsfe', next);
    const got = (await repo.get('homo', '30712345671', 'wsfe'))!;
    expect([got.token, got.sign]).toEqual(['t2', 's2']);
    expect(Date.parse(got.expiresAt)).toBe(Date.parse(next.expiresAt));
  });
});
