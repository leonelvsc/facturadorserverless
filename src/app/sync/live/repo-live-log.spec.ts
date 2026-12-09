import type { SyncRepo } from '../../data/repos/sync-repo';
import type { HaveVector } from '../sync-types';
import { repoLiveLog } from './live-service';

const SELF = '6f1c1b8e-0000-4000-8000-00000000000a';
const OTHER = '6f1c1b8e-0000-4000-8000-00000000000b';

describe('repoLiveLog.replaced', () => {
  it('reads the replaced registers again only when the coverage changed, not at every call', async () => {
    let coverage: HaveVector = { [SELF]: 3 };
    let scans = 0;
    let replacedNow = ['6f1c1b8e-0000-4000-8000-0000000000c1'];
    const repo = {
      have: async () => coverage,
      replacedRegisters: async () => {
        scans++;
        return replacedNow;
      },
    } as unknown as SyncRepo;
    const log = repoLiveLog(repo, SELF);
    expect(await log.replaced()).toEqual(['6f1c1b8e-0000-4000-8000-0000000000c1']);
    for (let i = 0; i < 10; i++) await log.replaced();
    expect(scans).toBe(1);

    // An event arrived (an announcement that replaces another register, say): the coverage moved, so it is read again.
    coverage = { [SELF]: 3, [OTHER]: 1 };
    replacedNow = ['6f1c1b8e-0000-4000-8000-0000000000c1', '6f1c1b8e-0000-4000-8000-0000000000c2'];
    expect(await log.replaced()).toEqual(replacedNow);
    await log.replaced();
    expect(scans).toBe(2);
  });
});
