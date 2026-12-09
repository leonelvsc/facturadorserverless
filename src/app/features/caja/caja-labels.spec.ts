import { NO_PAYMENT_KEY } from '../../domain/caja';
import { formatDateTimeAr, paymentLabel } from './caja-labels';

describe('caja labels', () => {
  it('writes dates and times in Argentina with a 24-hour clock', () => {
    expect(formatDateTimeAr('2026-12-07T14:53:00Z')).toBe('7/12/26, 11:53');
    expect(formatDateTimeAr('2026-12-08T02:05:00Z')).toBe('7/12/26, 23:05'); // afternoon in Buenos Aires (UTC−3)
    expect(formatDateTimeAr('2026-12-07T03:05:00Z')).toBe('7/12/26, 00:05');
  });

  it('names payment methods, the sale without one, and keeps an unknown key as is', () => {
    expect(paymentLabel('efectivo')).toBe('Efectivo');
    expect(paymentLabel('debito')).toBe('Débito');
    expect(paymentLabel(NO_PAYMENT_KEY)).toBe('Sin medio de pago');
    expect(paymentLabel('cheque')).toBe('cheque');
  });
});
