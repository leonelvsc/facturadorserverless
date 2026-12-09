import { type PricedLine, cbteTipo, computeInvoiceTotals, invoiceLetter, requiresReceiverId } from './invoice-rules';

const g = (ivaId: 4 | 5, unitPriceCents: number, qtyMilli: number): PricedLine => ({
  unitPriceCents,
  qtyMilli,
  iva: { kind: 'gravado', ivaId },
});

describe('invoice rules', () => {
  it('picks the letter', () => {
    for (const r of [1, 6, 13, 16]) expect(invoiceLetter('RI', r)).toBe('A');
    expect(invoiceLetter('RI', 5)).toBe('B');
    expect(invoiceLetter('RI', 4)).toBe('B');
    expect(invoiceLetter('MONO', 1)).toBe('C');
    expect(invoiceLetter('EXENTO', 5)).toBe('C');
    expect(cbteTipo('B', 'nc')).toBe(8);
    expect(cbteTipo('A', 'factura')).toBe(1);
  });

  it('worked example (B)', () => {
    const t = computeInvoiceTotals([g(5, 485000, 2000), g(5, 235000, 1000), g(5, 3850000, 1000)], 'B');
    expect(t).toEqual({
      total: 5055000,
      neto: 4177686,
      iva: 877314,
      exento: 0,
      noGravado: 0,
      alicuotas: [{ ivaId: 5, base: 4177686, importe: 877314 }],
    });
  });

  const mixed: PricedLine[] = [
    g(5, 100000, 1500),
    g(4, 85050, 2000),
    { unitPriceCents: 30000, qtyMilli: 1000, iva: { kind: 'exento' } },
  ];

  it('mixed rates (A)', () => {
    expect(computeInvoiceTotals(mixed, 'A')).toEqual({
      total: 350100,
      neto: 277904,
      iva: 42196,
      exento: 30000,
      noGravado: 0,
      alicuotas: [
        { ivaId: 4, base: 153937, importe: 16163 },
        { ivaId: 5, base: 123967, importe: 26033 },
      ],
    });
  });

  it('Ruling 18: letter C carries the whole total in neto, with no IVA, exento or no gravado', () => {
    const t = computeInvoiceTotals(mixed, 'C');
    expect(t).toEqual({ total: 350100, neto: 350100, iva: 0, exento: 0, noGravado: 0, alicuotas: [] });
    const noGravado = computeInvoiceTotals([{ unitPriceCents: 12345, qtyMilli: 2000, iva: { kind: 'no_gravado' } }], 'C');
    expect(noGravado).toEqual({ total: 24690, neto: 24690, iva: 0, exento: 0, noGravado: 0, alicuotas: [] });
  });

  it('receiver id threshold', () => {
    expect(requiresReceiverId(999_999_999, 5)).toBe(false);
    expect(requiresReceiverId(1_000_000_000, 5)).toBe(true);
    expect(requiresReceiverId(1_000_000_000, 1)).toBe(false);
  });
});
