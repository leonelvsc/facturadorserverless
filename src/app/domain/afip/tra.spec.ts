import { buildTra, formatAfipDateTime } from './tra';

describe('tra', () => {
  it('formats Argentina time with a fixed -03:00 offset', () => {
    expect(formatAfipDateTime(new Date('2026-12-05T15:00:00Z'))).toBe('2026-12-05T12:00:00-03:00');
    expect(formatAfipDateTime(new Date('2026-12-05T01:00:00Z'))).toBe('2026-12-04T22:00:00-03:00');
  });

  it('builds the login ticket request', () => {
    const tra = buildTra('wsfe', new Date('2026-12-05T15:00:00Z'));
    expect(tra.startsWith('<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0">')).toBe(true);
    expect(tra).toContain('<uniqueId>1796482800</uniqueId>');
    expect(tra).toContain('<generationTime>2026-12-05T11:50:00-03:00</generationTime>');
    expect(tra).toContain('<expirationTime>2026-12-05T12:10:00-03:00</expirationTime>');
    expect(tra).toContain('<service>wsfe</service>');
  });
});
