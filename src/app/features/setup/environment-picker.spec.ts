import type { Invoice } from '../../data/models';
import { environmentSwitchBlocker } from './environment-picker';

const row = (p: Partial<Invoice>): Invoice =>
  ({ id: 'i', kind: 'factura', letter: 'B', ptoVta: 3, nro: 12, status: 'unknown', environment: 'homo', syncedFrom: null, ...p }) as Invoice;

const OTHER_REGISTER = '6f1c1b8e-0000-4000-8000-000000000004';

describe('environmentSwitchBlocker (C1)', () => {
  it('refuses while a pending or unknown invoice of the current environment holds a number, and says why', () => {
    const m = environmentSwitchBlocker([row({}), row({ id: 'j', status: 'pending', nro: 13, letter: 'A' })], 'homo');
    expect(m).toContain('en Homologación hay comprobantes sin confirmar (Factura B 0003-00000012, Factura A 0003-00000013)');
    expect(m).toMatch(/solo se pueden consultar desde este entorno/);
    expect(m).toMatch(/Comprobantes/);
  });

  it('lets the switch through when nothing may be waiting at AFIP', () => {
    expect(environmentSwitchBlocker([], 'homo')).toBeNull();
    expect(environmentSwitchBlocker([row({ nro: null, status: 'pending' })], 'homo')).toBeNull();
    expect(environmentSwitchBlocker([row({ status: 'authorized' }), row({ status: 'rejected', nro: null })], 'homo')).toBeNull();
    expect(environmentSwitchBlocker([row({ environment: 'prod' })], 'homo')).toBeNull();
  });

  it('ignores pending or unknown copies synced from another register, whatever their punto de venta', () => {
    const copy = { syncedFrom: OTHER_REGISTER };
    expect(environmentSwitchBlocker([row({ ...copy, ptoVta: 4 }), row({ ...copy, status: 'pending' })], 'homo')).toBeNull();
    expect(environmentSwitchBlocker([row({ ...copy, ptoVta: 4 }), row({ id: 'own' })], 'homo')).toContain('0003-00000012');
  });

  it('still refuses for an own invoice issued under an earlier punto de venta (sync off, 3 → 5)', () => {
    expect(environmentSwitchBlocker([row({ ptoVta: 3 })], 'homo')).toContain('0003-00000012');
  });
});
