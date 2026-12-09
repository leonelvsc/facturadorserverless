import { registerLabel } from './register-label';

describe('registerLabel (the "Caja" column)', () => {
  const SELF = '6f1c1b8e-0000-4000-8000-000000000001';
  const CAJA_2 = '6f1c1b8e-0000-4000-8000-000000000002';
  const registers = [
    { registerId: SELF, name: 'Caja 1', puntoVenta: 3, self: true },
    { registerId: CAJA_2, name: 'Caja 2 (simulada)', puntoVenta: 4, self: false },
    { registerId: '6f1c1b8e-0000-4000-8000-000000000006', name: 'Depósito', puntoVenta: 6, self: false },
    { registerId: '6f1c1b8e-0000-4000-8000-000000000007', name: 'Depósito nuevo', puntoVenta: 6, self: false },
  ];
  const own = (ptoVta: number) => ({ ptoVta, syncedFrom: null });
  const copy = (ptoVta: number, syncedFrom: string) => ({ ptoVta, syncedFrom });

  it('names every own invoice "Esta caja", whatever its punto de venta', () => {
    expect(registerLabel(own(3), registers)).toBe('Esta caja');
    expect(registerLabel(own(4), registers)).toBe('Esta caja');
    expect(registerLabel(own(9), [])).toBe('Esta caja');
  });

  it('names a copy by the register that wrote it, even when that register now announces another punto de venta', () => {
    expect(registerLabel(copy(4, CAJA_2), registers)).toBe('Caja 2 (simulada)');
    expect(registerLabel(copy(8, CAJA_2), registers)).toBe('Caja 2 (simulada)');
  });

  it("falls back to the registers announcing the copy's punto de venta, then to the number", () => {
    const unknown = '6f1c1b8e-0000-4000-8000-000000000099';
    expect(registerLabel(copy(6, unknown), registers)).toBe('Depósito, Depósito nuevo');
    expect(registerLabel(copy(3, unknown), registers)).toBe('Punto de venta 0003');
    expect(registerLabel(copy(9, unknown), registers)).toBe('Punto de venta 0009');
    expect(registerLabel(copy(9, unknown), [])).toBe('Punto de venta 0009');
  });
});
