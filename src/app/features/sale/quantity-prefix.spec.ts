import { formatQuantity, parseQuantity, parseQuantityPrefix } from './quantity-prefix';

describe('parseQuantityPrefix', () => {
  it('reads an integer quantity before the star', () => {
    expect(parseQuantityPrefix('3*yerba')).toEqual({ qtyMilli: 3000, query: 'yerba' });
    expect(parseQuantityPrefix('2*7790001')).toEqual({ qtyMilli: 2000, query: '7790001' });
  });

  it('reads a decimal-comma quantity with nothing after the star', () => {
    expect(parseQuantityPrefix('1,5*')).toEqual({ qtyMilli: 1500, query: '' });
  });

  it('defaults to one unit without a prefix', () => {
    expect(parseQuantityPrefix('yerba')).toEqual({ qtyMilli: 1000, query: 'yerba' });
    expect(parseQuantityPrefix('')).toEqual({ qtyMilli: 1000, query: '' });
  });

  it('accepts a dot as the decimal separator, up to 3 decimals, and spaces around the star', () => {
    expect(parseQuantityPrefix(' 0.250 * 7790314 ')).toEqual({ qtyMilli: 250, query: '7790314' });
  });

  it('keeps input without a valid numeric prefix as the query', () => {
    expect(parseQuantityPrefix('  lámpara led ')).toEqual({ qtyMilli: 1000, query: 'lámpara led' });
    expect(parseQuantityPrefix('*yerba')).toEqual({ qtyMilli: 1000, query: '*yerba' });
    expect(parseQuantityPrefix('1,2345*x')).toEqual({ qtyMilli: 1000, query: '1,2345*x' });
  });

  it('returns 0 for a zero prefix so the caller can refuse it', () => {
    expect(parseQuantityPrefix('0*yerba')).toEqual({ qtyMilli: 0, query: 'yerba' });
  });
});

describe('parseQuantity / formatQuantity', () => {
  it('parses es-AR quantities to milli-units and rejects garbage', () => {
    expect(parseQuantity('2')).toBe(2000);
    expect(parseQuantity(' 1,5 ')).toBe(1500);
    expect(parseQuantity('0.125')).toBe(125);
    expect(parseQuantity('0')).toBe(0);
    expect(parseQuantity('')).toBeNull();
    expect(parseQuantity('dos')).toBeNull();
    expect(parseQuantity('1,2345')).toBeNull();
  });

  it('formats milli-units without trailing zeros', () => {
    expect(formatQuantity(2000)).toBe('2');
    expect(formatQuantity(1500)).toBe('1,5');
    expect(formatQuantity(125)).toBe('0,125');
    expect(formatQuantity(12000)).toBe('12');
  });
});
