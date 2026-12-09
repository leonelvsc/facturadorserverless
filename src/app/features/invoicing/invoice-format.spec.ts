import { AfipTransportError } from '../../afip/transport';
import { TicketAlreadyIssuedError } from '../../afip/wsaa-client';
import { IssueUnknownError } from './issue-invoice';
import type { Invoice } from '../../data/models';
import { problemForError, problemForOutcome } from './invoice-format';

describe('invoice-format copy', () => {
  it('I1: needs_review says the sale was not invoiced and how to release it, never "retry"', () => {
    const invoice = { ptoVta: 3, nro: 12, reviewNote: 'AFIP tiene el nº 12 con otros datos', errors: [], observations: [] } as unknown as Invoice;
    const p = problemForOutcome({ status: 'needs_review', invoice });
    expect(p.title).toContain('AFIP ya tiene el nº 0003-00000012 con otros datos, así que esta venta no quedó facturada');
    expect(p.title).toMatch(/si no es esta venta, marcalo como revisado y volvé a facturarla/);
    expect(p.title).not.toMatch(/Reintentá/);
    expect(p.canRetry).toBe(false);
  });

  it('Ruling 9: a refused access ticket suggests a new certificate with another alias', () => {
    const p = problemForError(new TicketAlreadyIssuedError());
    expect(p.title).toBe('AFIP no dio acceso todavía.');
    expect(p.messages.map((m) => m.msg).join(' ')).toMatch(/12 h.*certificado nuevo con otro alias/);
  });

  it('a relay refusal names the relay and shows its advice, not "check the connection"', () => {
    const p = problemForError(new AfipTransportError('relay_refused', 'La hora de este dispositivo difiere.'));
    expect(p.title).toBe('El relay no envió el pedido a AFIP.');
    expect(p.messages.map((m) => m.msg)).toEqual(['La hora de este dispositivo difiere.']);
  });

  it('an unknown outcome caused by a relay refusal also shows the refusal advice', () => {
    const invoice = { ptoVta: 3, nro: 7 } as unknown as Invoice;
    const cause = new AfipTransportError('relay_refused', 'El certificado venció.');
    const p = problemForError(new IssueUnknownError(invoice, 'No pudimos confirmar con AFIP.', { cause }));
    expect(p.messages.map((m) => m.msg)).toEqual(['No pudimos confirmar con AFIP.', 'El certificado venció.']);
  });
});
