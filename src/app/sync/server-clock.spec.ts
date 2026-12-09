import { CLOCK_OFF_MS, SAMPLE_TTL_MS, ServerClock, httpDateSample } from './server-clock';

describe('ServerClock', () => {
  let local = 1_000_000;
  const make = () => new ServerClock(() => local);

  beforeEach(() => {
    local = 1_000_000;
  });

  it('knows nothing before a sample: now() is the local clock and skewed() is null', () => {
    const c = make();
    expect(c.offset()).toBeNull();
    expect(c.uncertainty()).toBeNull();
    expect(c.now()).toBe(local);
    expect(c.skewed()).toBeNull();
  });

  it('estimates the offset from the round trip midpoint, NTP style', () => {
    const c = make();
    // Sent at 1_000_000, answered at 1_000_200 (local), the server said 1_090_100: the midpoint is 1_000_100.
    c.observe({ serverMs: 1_090_100, sentAt: 1_000_000, receivedAt: 1_000_200, resolutionMs: 0 });
    expect(c.offset()).toBe(90_000);
    expect(c.uncertainty()).toBe(100);
    local = 1_005_000;
    expect(c.now()).toBe(1_095_000);
  });

  it('a 1 s resolution sample (HTTP Date) counts the second it truncated', () => {
    const c = make();
    c.observe({ serverMs: 1_000_000, sentAt: 1_000_000, receivedAt: 1_000_100, resolutionMs: 1_000 });
    expect(c.offset()).toBe(450);
    expect(c.uncertainty()).toBe(550);
  });

  it('keeps the sample with the shortest round trip among recent ones', () => {
    const c = make();
    c.observe({ serverMs: 1_000_600, sentAt: 1_000_000, receivedAt: 1_001_000, resolutionMs: 0 });
    c.observe({ serverMs: 1_002_020, sentAt: 1_002_000, receivedAt: 1_002_040, resolutionMs: 0 });
    expect(c.uncertainty()).toBe(20);
    expect(c.offset()).toBe(0);
    // A slower one later does not replace it.
    c.observe({ serverMs: 1_003_900, sentAt: 1_003_000, receivedAt: 1_004_000, resolutionMs: 0 });
    expect(c.uncertainty()).toBe(20);
  });

  it('a best sample older than SAMPLE_TTL_MS gives way to the next one', () => {
    const c = make();
    c.observe({ serverMs: 1_000_010, sentAt: 1_000_000, receivedAt: 1_000_020, resolutionMs: 0 });
    local = 1_000_000 + SAMPLE_TTL_MS + 1;
    c.observe({ serverMs: local + 5_000, sentAt: local - 400, receivedAt: local, resolutionMs: 0 });
    expect(c.uncertainty()).toBe(200);
    expect(c.offset()).toBe(5_200);
  });

  it('a sample that disagrees with the best beyond both uncertainties replaces it at once (the clock was changed)', () => {
    const c = make();
    c.observe({ serverMs: 1_180_010, sentAt: 1_000_000, receivedAt: 1_000_020, resolutionMs: 0 });
    expect(c.skewed()).toBe(true);
    // The cashier fixed the clock: the next sample, however slow, says so.
    c.observe({ serverMs: 1_010_500, sentAt: 1_010_000, receivedAt: 1_011_000, resolutionMs: 0 });
    expect(c.offset()).toBe(0);
    expect(c.skewed()).toBe(false);
  });

  it(`skewed() only when the offset is surely over ${CLOCK_OFF_MS / 1000} s, either way`, () => {
    const c = make();
    c.observe({ serverMs: 1_000_100 + CLOCK_OFF_MS + 50, sentAt: 1_000_000, receivedAt: 1_000_200, resolutionMs: 0 });
    // 30.05 s off, ± 0.1 s: not surely over 30 s.
    expect(c.skewed()).toBe(false);
    const behind = make();
    behind.observe({ serverMs: 1_000_100 - CLOCK_OFF_MS - 500, sentAt: 1_000_000, receivedAt: 1_000_200, resolutionMs: 0 });
    expect(behind.skewed()).toBe(true);
  });

  it('ignores a sample with a negative round trip or a time that is not finite', () => {
    const c = make();
    c.observe({ serverMs: Number.NaN, sentAt: 1_000_000, receivedAt: 1_000_100, resolutionMs: 0 });
    c.observe({ serverMs: 1_000_000, sentAt: 1_000_100, receivedAt: 1_000_000, resolutionMs: 0 });
    expect(c.offset()).toBeNull();
  });

  it('tells its listener when skewed() changes, and only then', () => {
    const c = make();
    const changes: (boolean | null)[] = [];
    c.onSkewChange(() => changes.push(c.skewed()));
    c.observe({ serverMs: 1_000_050, sentAt: 1_000_000, receivedAt: 1_000_100, resolutionMs: 0 });
    c.observe({ serverMs: 1_000_060, sentAt: 1_000_010, receivedAt: 1_000_110, resolutionMs: 0 });
    c.observe({ serverMs: 1_300_000, sentAt: 1_000_200, receivedAt: 1_000_300, resolutionMs: 0 });
    expect(changes).toEqual([false, true]);
  });
});

describe('httpDateSample', () => {
  it("reads an HTTP Date header as a 1 s resolution sample, null when there is none or it does not parse", () => {
    expect(httpDateSample('Tue, 08 Dec 2026 15:04:12 GMT', 10, 20)).toEqual({ serverMs: Date.UTC(2026, 11, 8, 15, 4, 12), sentAt: 10, receivedAt: 20, resolutionMs: 1_000 });
    expect(httpDateSample(null, 10, 20)).toBeNull();
    expect(httpDateSample('yesterday', 10, 20)).toBeNull();
  });
});
