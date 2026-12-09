import { todayArgentina } from './argentina-day';

describe('todayArgentina', () => {
  it('uses the Argentina calendar day, not the UTC one', () => {
    expect(todayArgentina(new Date('2026-12-06T01:30:00Z'))).toBe('2026-12-05');
    expect(todayArgentina(new Date('2026-12-05T12:00:00Z'))).toBe('2026-12-05');
  });
});
