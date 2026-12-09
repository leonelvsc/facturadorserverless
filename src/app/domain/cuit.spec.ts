import { cuitCheckDigit, formatCuit, isValidCuit, normalizeCuit } from './cuit';

describe('cuit', () => {
  it('computes check digits', () => {
    expect(cuitCheckDigit('3071234567')).toBe(1);
    expect(cuitCheckDigit('3070000001')).toBe(6);
    expect(cuitCheckDigit('2712345678')).toBe(0);
    expect(cuitCheckDigit('12')).toBeNull();
  });
  it('validates and formats', () => {
    expect(isValidCuit('30-71234567-1')).toBe(true);
    expect(isValidCuit('30-71234567-2')).toBe(false);
    expect(normalizeCuit('30-71234567-1')).toBe('30712345671');
    expect(formatCuit('30712345671')).toBe('30-71234567-1');
  });
});
