import axe from 'axe-core';
import type { DatabaseLike } from '../../data/database';
import type { CompanyEnvironment, Invoice } from '../../data/models';
import { InvoiceRepo } from '../../data/repos/invoice-repo';
import type { Cents } from '../../domain/money';

let nro = 0;

/** An own authorized invoice; `payment` creates its sale with that payment method (`null`: a sale without one). */
export async function authorizedInvoice(
  db: DatabaseLike,
  p: { total: Cents; environment: CompanyEnvironment; payment?: string | null; kind?: 'factura' | 'nc' },
): Promise<Invoice> {
  let saleId: string | null = null;
  if (p.payment !== undefined) {
    const [row] = await db.save((tx) =>
      tx.query<{ id: string }>('insert into sale (payment_method) values ($1) returning id', [p.payment]),
    );
    saleId = row.id;
  }
  const invoices = new InvoiceRepo(db);
  const inv = await invoices.insertPending({
    saleId,
    kind: p.kind ?? 'factura',
    letter: 'B',
    cbteTipo: p.kind === 'nc' ? 8 : 6,
    ptoVta: 3,
    cbteFch: '2026-12-07',
    environment: p.environment,
    docTipo: 99,
    docNro: '0',
    condicionIvaReceptorId: 5,
    receiverName: 'Consumidor final',
    totals: { total: p.total, neto: p.total, iva: 0, exento: 0, noGravado: 0, alicuotas: [] },
    associatedInvoiceId: null,
  });
  const n = ++nro;
  await invoices.setNumber(inv.id, n);
  await invoices.markAuthorized(inv.id, {
    cae: `7612345678${String(n).padStart(4, '0')}`,
    caeVto: '2026-12-17',
    observations: [],
    qrUrl: null,
  });
  return inv;
}

/**
 * jsdom has no modal dialogs: just enough of one. `showModal()` focuses the `[autofocus]` control as the dialog
 * focusing steps do, and `close()` fires `close`. Returns the undo.
 */
export function stubModalDialogs(): () => void {
  if ('showModal' in HTMLDialogElement.prototype) return () => undefined;
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto['showModal'] = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
    this.querySelector<HTMLElement>('[autofocus]')?.focus();
  };
  proto['close'] = function (this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  return () => {
    delete proto['showModal'];
    delete proto['close'];
  };
}

const text = (n: Element | null | undefined): string => n?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

export function buttonIn(root: Element, label: string): HTMLButtonElement | null {
  return [...root.querySelectorAll('button')].find((b) => text(b) === label) ?? null;
}

/** The `dd` text of the `dt` labelled `label`, or null. */
export function figureIn(root: Element, label: string): string | null {
  const dt = [...root.querySelectorAll('dt')].find((d) => text(d) === label);
  return dt ? text(dt.nextElementSibling) : null;
}

export function labelsIn(root: Element): string[] {
  return [...root.querySelectorAll('dt')].map(text);
}

export function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

/** jsdom has no layout or canvas, so color contrast is left to the browser audit (npm run audit:axe). */
export async function axeViolations(el: HTMLElement): Promise<string[]> {
  const result = await axe.run(el, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`);
}
