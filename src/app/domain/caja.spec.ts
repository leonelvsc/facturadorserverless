import { type CajaLine, type CajaTotals, EFECTIVO_KEY, cajaTotals, efectivoOf, maxRetiro } from './caja';

const line = (p: Partial<CajaLine>): CajaLine => ({ kind: 'factura', letter: 'B', total: 0, paymentMethod: 'efectivo', ...p });

describe('cajaTotals', () => {
  it('nets credit notes against the letter and payment method of what they cancel', () => {
    expect(
      cajaTotals([
        line({ total: 100000 }),
        line({ letter: 'A', total: 50000, paymentMethod: 'debito' }),
        line({ kind: 'nc', total: 20000 }),
      ]),
    ).toEqual({
      count: 3,
      total: 130000,
      creditNotes: 20000,
      byLetter: { A: 50000, B: 80000, C: 0 },
      byPayment: { efectivo: 80000, debito: 50000 },
    });
  });

  it('keys a missing payment method as sin_medio and an unknown id as itself', () => {
    const t = cajaTotals([line({ total: 100, paymentMethod: null }), line({ total: 50, paymentMethod: 'cheque' })]);
    expect(t.byPayment).toEqual({ sin_medio: 100, cheque: 50 });
  });

  it('keeps a method at zero when a sale and its credit note cancel out', () => {
    const t = cajaTotals([line({ total: 700, paymentMethod: 'qr' }), line({ kind: 'nc', total: 700, paymentMethod: 'qr' })]);
    expect(t.byPayment).toEqual({ qr: 0 });
    expect(t).toMatchObject({ count: 2, total: 0, creditNotes: 700 });
  });

  it('is empty for no lines', () => {
    expect(cajaTotals([])).toEqual({ count: 0, total: 0, creditNotes: 0, byLetter: { A: 0, B: 0, C: 0 }, byPayment: {} });
  });
});

describe('efectivo', () => {
  const totals = (efectivo: number): CajaTotals => ({ ...cajaTotals([]), byPayment: { efectivo } });

  it('adds the efectivo of the caja to the initial one', () => {
    expect(efectivoOf(10000_00, totals(35300_00))).toEqual({ inicial: 1000000, caja: 3530000, enCaja: 4530000 });
  });

  it('reads the efectivo payment method, EFECTIVO_KEY, and no other', () => {
    expect(EFECTIVO_KEY).toBe('efectivo');
    expect(efectivoOf(0, { ...cajaTotals([]), byPayment: { [EFECTIVO_KEY]: 7_00, debito: 5_00 } }).caja).toBe(7_00);
  });

  it('counts no efectivo when none was used', () => {
    expect(efectivoOf(500, cajaTotals([]))).toEqual({ inicial: 500, caja: 0, enCaja: 500 });
  });

  it('maxRetiro is never negative', () => {
    expect(maxRetiro(-500)).toBe(0);
    expect(maxRetiro(4530000)).toBe(4530000);
  });
});
