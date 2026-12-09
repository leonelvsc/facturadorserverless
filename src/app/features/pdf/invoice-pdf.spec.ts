import { PDFDocument, PDFPage } from 'pdf-lib';
import { LANG_STORAGE_KEY, setLang } from '../../core/i18n/lang';
import type { Company, Invoice, SaleLine } from '../../data/models';
import { computeInvoiceTotals } from '../../domain/invoice-rules';
import {
  type InvoicePdfData,
  associatedReference,
  invoicePdfData,
  pdfFileName,
  renderInvoicePdf,
  watermarkLayout,
} from './invoice-pdf';

const COMPANY: Company = {
  cuit: '30712345671',
  razonSocial: 'Almacén El Faro S.R.L.',
  condicionIva: 'RI',
  domicilio: 'Calle 7 nº 1234, La Plata',
  inicioActividades: '2019-07-01',
  iibb: '30-71234567-1',
  environment: 'demo',
  puntoVenta: 3,
};

const LINES: SaleLine[] = [
  { productId: null, code: '7790001', description: 'Yerba mate 1 kg', qtyMilli: 2000, unitPrice: 485000, iva: { kind: 'gravado', ivaId: 5 } },
  { productId: null, code: '7790204', description: 'Lámpara LED 9 W', qtyMilli: 1500, unitPrice: 85050, iva: { kind: 'gravado', ivaId: 4 } },
  { productId: null, code: 'EX1', description: 'Libro exento', qtyMilli: 1000, unitPrice: 30000, iva: { kind: 'exento' } },
];

function data(letter: 'A' | 'B' | 'C', over: Partial<Invoice> = {}, lines = LINES, demo = false): InvoicePdfData {
  const invoice = {
    id: 'i1',
    saleId: 's1',
    kind: 'factura',
    letter,
    cbteTipo: { A: 1, B: 6, C: 11 }[letter],
    ptoVta: 3,
    nro: 142,
    cbteFch: '2026-12-05',
    status: 'authorized',
    environment: 'demo',
    docTipo: letter === 'A' ? 80 : 99,
    docNro: letter === 'A' ? '30500010912' : '0',
    condicionIvaReceptorId: letter === 'A' ? 1 : 5,
    receiverName: letter === 'A' ? 'Ferretería Los Andes S.A.' : 'Consumidor final',
    totals: computeInvoiceTotals(
      lines.map((l) => ({ unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva })),
      letter,
    ),
    cae: '75123456789012',
    caeVto: '2026-12-15',
    observations: [],
    errors: [],
    qrUrl: 'https://www.afip.gob.ar/fe/qr/?p=eyJ2ZXIiOjF9',
    associatedInvoiceId: null,
    reviewNote: null,
    createdAt: '2026-12-05T12:00:00Z',
    ...over,
  } as Invoice;
  return { company: COMPANY, invoice, lines, demo };
}

function corners(w: number, h: number, textW1: number, angle: number) {
  const l = watermarkLayout(w, h, textW1, angle);
  const rad = (l.angle * Math.PI) / 180;
  const len = textW1 * l.size;
  const gh = 0.72 * l.size;
  return [[0, 0], [len, 0], [len, gh], [0, gh]].map(([u, v]) => ({
    x: l.x + u * Math.cos(rad) - v * Math.sin(rad),
    y: l.y + u * Math.sin(rad) + v * Math.cos(rad),
  }));
}

const head = (b: Uint8Array) => new TextDecoder().decode(b.slice(0, 5));

describe('invoice PDF', () => {
  it('renders both formats as PDF bytes', async () => {
    expect(head(await renderInvoicePdf(data('B'), 'a4'))).toBe('%PDF-');
    expect(head(await renderInvoicePdf(data('B'), 'ticket80'))).toBe('%PDF-');
  });

  it('uses A4 and 80 mm page sizes', async () => {
    const a4 = (await PDFDocument.load(await renderInvoicePdf(data('A'), 'a4'))).getPage(0).getSize();
    expect(a4.width).toBeCloseTo(595.28, 2);
    expect(a4.height).toBeCloseTo(841.89, 2);
    const t = (await PDFDocument.load(await renderInvoicePdf(data('B'), 'ticket80'))).getPage(0).getSize();
    expect(t.width).toBeCloseTo(226.77, 2);
  });

  it('ticket height grows with the content', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...LINES[0], code: `P${i}` }));
    const short = (await PDFDocument.load(await renderInvoicePdf(data('B'), 'ticket80'))).getPage(0).getHeight();
    const long = (await PDFDocument.load(await renderInvoicePdf(data('B', {}, many), 'ticket80'))).getPage(0).getHeight();
    expect(long).toBeGreaterThan(short + 200);
  });

  it('a long A4 table continues on a second page', async () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ ...LINES[0], code: `P${i}` }));
    const doc = await PDFDocument.load(await renderInvoicePdf(data('B', {}, many), 'a4'));
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });

  it('pins the file names', () => {
    expect(pdfFileName(data('B'), 'a4')).toBe('Factura-B-0003-00000142.pdf');
    expect(pdfFileName(data('B'), 'ticket80')).toBe('Factura-B-0003-00000142-ticket.pdf');
    expect(pdfFileName(data('B', { kind: 'nc', nro: 1 }), 'a4')).toBe('NC-B-0003-00000001.pdf');
    expect(pdfFileName(data('B', { kind: 'nc', nro: 1 }), 'ticket80')).toBe('NC-B-0003-00000001-ticket.pdf');
  });

  it('renders with and without the demo watermark (different outputs)', async () => {
    const on = await renderInvoicePdf(data('B', {}, LINES, true), 'a4');
    const off = await renderInvoicePdf(data('B', {}, LINES, false), 'a4');
    expect(on.length).not.toBe(off.length);
  });

  it('I3: the watermark follows the invoice environment, not the open workspace', () => {
    const real = { ...COMPANY, environment: 'homo' as const };
    const demoInvoice = data('B', { environment: 'demo' }).invoice;
    expect(invoicePdfData(real, demoInvoice, LINES).demo).toBe(true);
    for (const environment of ['homo', 'prod'] as const) {
      expect(invoicePdfData(COMPANY, data('B', { environment }).invoice, LINES).demo).toBe(false);
    }
    const associated = data('B').invoice;
    expect(invoicePdfData(real, demoInvoice, [], associated)).toMatchObject({ company: real, lines: [], associated });
  });

  it('renders every letter and a credit note', async () => {
    for (const l of ['A', 'B', 'C'] as const) {
      expect(head(await renderInvoicePdf(data(l), 'a4'))).toBe('%PDF-');
      expect(head(await renderInvoicePdf(data(l), 'ticket80'))).toBe('%PDF-');
    }
    expect(head(await renderInvoicePdf(data('B', { kind: 'nc', cbteTipo: 8 }), 'a4'))).toBe('%PDF-');
  });

  it('words the associated invoice reference of a credit note (ruling 15)', () => {
    const original = data('B', { nro: 142, cbteFch: '2026-12-05' }).invoice;
    expect(associatedReference(original)).toBe('Comprobante asociado: Factura B 0003-00000142 del 05/12/2026');
  });

  it('renders a credit note with its associated invoice', async () => {
    const associated = data('B').invoice;
    const nc = data('B', { kind: 'nc', cbteTipo: 8, nro: 1, associatedInvoiceId: 'i1' });
    for (const f of ['a4', 'ticket80'] as const) {
      expect(head(await renderInvoicePdf({ ...nc, associated }, f))).toBe('%PDF-');
    }
    const a4 = await renderInvoicePdf({ ...nc, associated }, 'a4');
    const without = await renderInvoicePdf(nc, 'a4');
    expect(a4.length).not.toBe(without.length);
  });

  it('prints the same in either language of the app: an invoice is a fiscal document', async () => {
    const printed = async (): Promise<string[]> => {
      const draw = vi.spyOn(PDFPage.prototype, 'drawText');
      for (const letter of ['A', 'B', 'C'] as const) {
        for (const format of ['a4', 'ticket80'] as const) await renderInvoicePdf(data(letter, {}, LINES, true), format);
      }
      const texts = draw.mock.calls.map(([text]) => text);
      draw.mockRestore();
      return texts;
    };
    const spanish = await printed();
    try {
      await setLang('en');
      expect(await printed()).toEqual(spanish);
    } finally {
      await setLang('es');
      localStorage.removeItem(LANG_STORAGE_KEY);
    }
    expect(spanish.join(' ')).toContain('SIN VALIDEZ FISCAL');
  });

  it('does not throw on characters outside WinAnsi', async () => {
    const lines = [{ ...LINES[0], description: 'Café €✓ ñandú 日本' }];
    expect(head(await renderInvoicePdf(data('B', {}, lines), 'a4'))).toBe('%PDF-');
    expect(head(await renderInvoicePdf(data('B', {}, lines), 'ticket80'))).toBe('%PDF-');
  });

  it('keeps the rotated watermark inside the page (A4 and ticket)', () => {
    // "DEMO – SIN VALIDEZ FISCAL" in Helvetica-Bold is about 14.6 em wide.
    for (const [w, h, angle] of [[595.28, 841.89, 45], [226.77, 400, 62], [226.77, 220, 62]]) {
      const pts = corners(w, h, 14.6, angle);
      for (const p of pts) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(w);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeLessThanOrEqual(h);
      }
    }
  });
});
