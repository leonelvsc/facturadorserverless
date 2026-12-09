import { TestBed } from '@angular/core/testing';
import type { Client, SaleLine } from '../../data/models';
import { DEMO_COMPANY } from '../../data/seed-demo';
import { CBTE_TIPO } from '../../domain/afip-codes';
import { type Letter, computeInvoiceTotals } from '../../domain/invoice-rules';
import { TicketPreview } from './ticket-preview';

const IVA_21 = { kind: 'gravado', ivaId: 5 } as const;

/** Spec §6 worked example. */
const LINES: SaleLine[] = [
  { productId: 'p1', code: '7790001', description: 'Yerba mate 1 kg', qtyMilli: 2000, unitPrice: 485000, iva: IVA_21 },
  { productId: 'p2', code: '7790204', description: 'Lámpara LED 9 W luz fría', qtyMilli: 1000, unitPrice: 235000, iva: IVA_21 },
  { productId: 'p3', code: '7790118', description: 'Termo acero inoxidable 1 L', qtyMilli: 1000, unitPrice: 3850000, iva: IVA_21 },
];

const CONSUMIDOR_FINAL: Client = {
  id: 'c1', docTipo: 99, docNro: '0', razonSocial: 'Consumidor final', condicionIvaReceptorId: 5,
  domicilio: null, email: null, isDefault: true,
};
const FERRETERIA: Client = {
  id: 'c2', docTipo: 80, docNro: '30700000016', razonSocial: 'Ferretería Los Andes S.A.', condicionIvaReceptorId: 1,
  domicilio: null, email: null, isDefault: false,
};

function render(letter: Letter, client: Client, lines: SaleLine[] = LINES) {
  const fixture = TestBed.createComponent(TicketPreview);
  const totals = computeInvoiceTotals(
    lines.map((l) => ({ unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva })),
    letter,
  );
  const ref = fixture.componentRef;
  ref.setInput('company', DEMO_COMPANY);
  ref.setInput('client', client);
  ref.setInput('lines', lines);
  ref.setInput('totals', totals);
  ref.setInput('letter', letter);
  ref.setInput('cbteTipo', CBTE_TIPO[letter].factura);
  ref.setInput('demo', true);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const text = (el.textContent ?? '').replace(/\s+/g, ' ');
  return { fixture, el, text };
}

function breakdown(el: HTMLElement): [string, string][] {
  return [...el.querySelectorAll('.breakdown > div')].map((row) => [
    row.querySelector('dt')?.textContent?.trim() ?? '',
    row.querySelector('dd')?.textContent?.trim() ?? '',
  ]);
}

describe('TicketPreview', () => {
  it('renders the worked example as a B: letter box, Cód. 06 and the IVA contenido line', () => {
    const { el, text } = render('B', CONSUMIDOR_FINAL);
    expect(el.querySelector('.letter strong')?.textContent?.trim()).toBe('B');
    expect(el.querySelector('.letter small')?.textContent?.trim()).toBe('Cód. 06');
    expect(text).toContain('IVA contenido (Ley 27.743): $ 8.773,14');
    expect(text).toContain('$ 50.550,00');
    expect(text).not.toContain('Neto gravado');
  });

  it('renders an A with Neto gravado, then IVA 21 % of $ 8.773,14, and no IVA contenido line', () => {
    const { el, text } = render('A', FERRETERIA);
    expect(el.querySelector('.letter strong')?.textContent?.trim()).toBe('A');
    expect(el.querySelector('.letter small')?.textContent?.trim()).toBe('Cód. 01');
    expect(breakdown(el)).toEqual([
      ['Neto gravado', '$ 41.776,86'],
      ['IVA 21 %', '$ 8.773,14'],
    ]);
    expect(text).not.toContain('IVA contenido');
    expect(text).toContain('CUIT 30-70000001-6');
  });

  it('shows the emitter, the comprobante block and the CAE placeholder', () => {
    const { text } = render('B', CONSUMIDOR_FINAL);
    expect(text).toContain('Almacén El Faro S.R.L.');
    expect(text).toContain('Calle 7 nº 1234, La Plata');
    expect(text).toContain('IVA Responsable Inscripto');
    expect(text).toContain('CUIT 30-71234567-1');
    expect(text).toContain('Factura');
    expect(text).toContain('P.V. 0003 nº a asignar');
    expect(text).toMatch(/\d{2}\/\d{2}\/\d{4}/);
    expect(text).toContain('CAE: se asigna al facturar');
  });

  it('while this register has no punto de venta yet, the comprobante block shows none (not the placeholder)', () => {
    const { fixture, el } = render('B', CONSUMIDOR_FINAL);
    fixture.componentRef.setInput('company', { ...DEMO_COMPANY, puntoVenta: 1 });
    fixture.componentRef.setInput('puntoVentaPending', true);
    fixture.detectChanges();
    const text = (el.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).not.toContain('0001');
    const pv = el.querySelector('.pv')!;
    // Seen as a dash, read as words.
    expect(pv.querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe('—');
    expect(pv.querySelector('.visually-hidden')?.textContent?.trim()).toBe('sin punto de venta');
    expect(pv.textContent?.replace(/\s+/g, ' ').trim()).toMatch(/^P\.V\. —\s?sin punto de venta nº a asignar$/);
  });

  it('emits qtyChange when a quantity is edited and removeLine when a line is removed', () => {
    const { fixture, el } = render('B', CONSUMIDOR_FINAL);
    const qtyChange = vi.fn();
    const removeLine = vi.fn();
    fixture.componentInstance.qtyChange.subscribe(qtyChange);
    fixture.componentInstance.removeLine.subscribe(removeLine);

    const qty = el.querySelectorAll<HTMLInputElement>('input.qty')[1];
    expect(qty.value).toBe('1');
    qty.value = '1,5';
    qty.dispatchEvent(new Event('change'));
    expect(qtyChange).toHaveBeenCalledWith({ index: 1, qtyMilli: 1500 });

    el.querySelectorAll<HTMLButtonElement>('button.remove')[2].click();
    expect(removeLine).toHaveBeenCalledWith(2);
  });

  it('emits a quantity committed with Enter once, even when the change event follows before the ticket re-renders', () => {
    const { fixture, el } = render('B', CONSUMIDOR_FINAL);
    const qtyChange = vi.fn();
    fixture.componentInstance.qtyChange.subscribe(qtyChange);

    const qty = el.querySelectorAll<HTMLInputElement>('input.qty')[0];
    qty.value = '0';
    qty.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    qty.dispatchEvent(new Event('change'));
    // 0 removes the line: a double emission would remove the next line too
    expect(qtyChange.mock.calls).toEqual([[{ index: 0, qtyMilli: 0 }]]);

    // once the new lines arrive, the same value can be committed again on another line
    fixture.componentRef.setInput('lines', LINES.slice(1));
    fixture.detectChanges();
    const next = el.querySelectorAll<HTMLInputElement>('input.qty')[0];
    next.value = '0';
    next.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    next.dispatchEvent(new Event('change'));
    expect(qtyChange.mock.calls).toEqual([[{ index: 0, qtyMilli: 0 }], [{ index: 0, qtyMilli: 0 }]]);
  });

  it('keeps each line bound to its own row when a line before it is removed', () => {
    const { fixture, el } = render('B', CONSUMIDOR_FINAL);
    const rowsBefore = [...el.querySelectorAll('tbody tr')];
    fixture.componentRef.setInput('lines', LINES.slice(1));
    fixture.detectChanges();
    const rowsAfter = [...el.querySelectorAll('tbody tr')];
    // tracked by product: the Lámpara and Termo rows are the same DOM nodes, not re-labelled neighbours
    expect(rowsAfter).toEqual(rowsBefore.slice(1));
  });

  it('says how to start when there are no lines', () => {
    const { text } = render('B', CONSUMIDOR_FINAL, []);
    expect(text).toContain('$ 0,00');
    expect(text).toContain('Agregá productos');
  });
});
