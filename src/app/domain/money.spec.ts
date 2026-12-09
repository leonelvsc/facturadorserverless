import { formatAmount, formatArs, fromAfipAmount, parseArs, toAfipAmount } from './money';

describe('money', () => {
  it('parses es-AR input', () => {
    expect(parseArs('4.850,00')).toBe(485000);
    expect(parseArs('$ 4.850')).toBe(485000);
    expect(parseArs('4850')).toBe(485000);
    expect(parseArs('4850,5')).toBe(485050);
    expect(parseArs('abc')).toBeNull();
    expect(parseArs('')).toBeNull();
    expect(parseArs('1,234,5')).toBeNull();
    expect(parseArs('1,234')).toBeNull();
  });
  it('treats a lone dot before 1-2 digits as the decimal separator (ruling 3)', () => {
    expect(parseArs('4.85')).toBe(485);
    expect(parseArs('4.8')).toBe(480);
    expect(parseArs('4.850')).toBe(485000);
    expect(parseArs('12.345.678,9')).toBe(1234567890);
    expect(parseArs('1.234.567,89')).toBe(123456789);
    expect(parseArs('1.2.3')).toBeNull();
    expect(parseArs('4.8500')).toBeNull();
  });
  it('formats', () => {
    expect(formatArs(5055000)).toBe('$ 50.550,00');
    expect(formatAmount(5055000)).toBe('50.550,00');
    expect(formatAmount(5)).toBe('0,05');
  });
  it('converts AFIP amounts', () => {
    expect(toAfipAmount(5055000)).toBe('50550.00');
    expect(toAfipAmount(0)).toBe('0.00');
    expect(fromAfipAmount('41776.86')).toBe(4177686);
    expect(() => fromAfipAmount('abc')).toThrow();
  });
});
