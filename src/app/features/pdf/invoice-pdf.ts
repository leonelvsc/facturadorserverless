import { PDFDocument, type PDFFont, type PDFPage, StandardFonts, degrees, rgb } from 'pdf-lib';
import { create as createQr } from 'qrcode';
import type { Company, Invoice, SaleLine } from '../../data/models';
import { IVA_RATES } from '../../domain/afip-codes';
import { formatCuit } from '../../domain/cuit';
import { type Cents, formatAmount, formatArs } from '../../domain/money';
import { lineTotal } from '../../domain/invoice-rules';
import { formatInvoiceNumber, formatIsoDate } from '../invoicing/invoice-format';
import { conditionLabel, documentLabel } from '../sale/client-labels';
import { formatQuantity } from '../sale/quantity-prefix';

export interface InvoicePdfData {
  company: Company;
  invoice: Invoice;
  lines: SaleLine[];
  demo: boolean;
  /** For a credit note: the invoice it cancels (ruling 15). */
  associated?: Invoice;
}

/**
 * The data of an invoice's PDF. I3: the "DEMO – SIN VALIDEZ FISCAL" watermark follows the invoice itself
 * (`environment === 'demo'`, a simulated CAE), never the workspace that happens to be open.
 */
export function invoicePdfData(company: Company, invoice: Invoice, lines: SaleLine[], associated?: Invoice): InvoicePdfData {
  return { company, invoice, lines, demo: invoice.environment === 'demo', associated };
}

export type PdfFormat = 'a4' | 'ticket80';

const A4: [number, number] = [595.28, 841.89];
const TICKET_W = 226.77;
export const DEMO_WATERMARK = 'DEMO – SIN VALIDEZ FISCAL';

const EMITTER_CONDITION: Record<Company['condicionIva'], string> = {
  RI: 'IVA Responsable Inscripto',
  MONO: 'Responsable Monotributo',
  EXENTO: 'IVA Sujeto Exento',
};

const BLACK = rgb(0, 0, 0);
const GREY = rgb(0.45, 0.45, 0.45);

/** "Comprobante asociado: Factura B 0003-00000142 del 05/12/2026" */
export function associatedReference(i: Invoice): string {
  return `Comprobante asociado: Factura ${i.letter} ${formatInvoiceNumber(i.ptoVta, i.nro)} del ${formatIsoDate(i.cbteFch)}`;
}

function associatedLine(d: InvoicePdfData): string | null {
  return d.invoice.kind === 'nc' && d.associated ? associatedReference(d.associated) : null;
}

/** "Factura-B-0003-00000142.pdf", "NC-B-0003-00000001-ticket.pdf". */
export function pdfFileName(d: InvoicePdfData, format: PdfFormat): string {
  const i = d.invoice;
  const nro = i.nro === null ? 'sin-numero' : String(i.nro).padStart(8, '0');
  const prefix = i.kind === 'nc' ? 'NC' : 'Factura';
  return `${prefix}-${i.letter}-${String(i.ptoVta).padStart(4, '0')}-${nro}${format === 'ticket80' ? '-ticket' : ''}.pdf`;
}

/** Net (IVA-less) amount of a final amount for a letter A line. Integer math. */
function netOf(final: Cents, line: SaleLine): Cents {
  if (line.iva.kind !== 'gravado') return final;
  const ivaId = line.iva.ivaId;
  const bp = IVA_RATES.find((r) => r.id === ivaId)?.bp ?? 0;
  return Math.round((final * 10000) / (10000 + bp));
}

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
}

/** Where to draw: a real page, or nothing (to measure the height of a layout first). */
interface Surface {
  text(s: string, x: number, y: number, size: number, bold?: boolean, color?: ReturnType<typeof rgb>): void;
  rect(x: number, y: number, w: number, h: number, opts?: { fill?: boolean; border?: number }): void;
  line(x1: number, y1: number, x2: number, y2: number, thickness?: number): void;
}

function pageSurface(page: PDFPage, f: Fonts): Surface {
  return {
    text: (s, x, y, size, bold = false, color = BLACK) => page.drawText(s, { x, y, size, font: bold ? f.bold : f.regular, color }),
    rect: (x, y, w, h, o = {}) =>
      page.drawRectangle({
        x,
        y,
        width: w,
        height: h,
        color: o.fill ? BLACK : undefined,
        borderColor: o.border ? BLACK : undefined,
        borderWidth: o.border ?? 0,
      }),
    line: (x1, y1, x2, y2, t = 0.6) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: t, color: BLACK }),
  };
}

const nullSurface: Surface = { text: () => undefined, rect: () => undefined, line: () => undefined };

/** Standard Helvetica is WinAnsi: anything else becomes "?". */
function sanitizer(font: PDFFont): (s: string) => string {
  const supported = new Set(font.getCharacterSet());
  return (s) =>
    Array.from(s.replace(/[\r\n\t]+/g, ' '))
      .map((ch) => (supported.has(ch.codePointAt(0)!) ? ch : '?'))
      .join('');
}

function wrap(font: PDFFont, text: string, size: number, width: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(' ')) {
    const next = cur ? `${cur} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width) {
      cur = next;
      continue;
    }
    if (cur) out.push(cur);
    cur = word;
    // A single word wider than the column: cut it.
    while (font.widthOfTextAtSize(cur, size) > width && cur.length > 1) {
      let n = cur.length - 1;
      while (n > 1 && font.widthOfTextAtSize(cur.slice(0, n), size) > width) n--;
      out.push(cur.slice(0, n));
      cur = cur.slice(n);
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

function drawQr(s: Surface, url: string, x: number, y: number, size: number): void {
  const { size: n, data } = createQr(url, { errorCorrectionLevel: 'M' }).modules;
  const quiet = 2;
  const cell = size / (n + quiet * 2);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (data[r * n + c]) s.rect(x + (c + quiet) * cell, y + size - (r + quiet + 1) * cell, cell + 0.02, cell + 0.02, { fill: true });
    }
  }
}

/** Cap height as a fraction of the font size (Helvetica-Bold). */
const GLYPH_HEIGHT = 0.72;
const WATERMARK_MARGIN = 12;

/** Largest size (up to maxSize) at which the text, rotated by `angle` degrees, fits the page, centered. */
export function watermarkLayout(
  pageWidth: number,
  pageHeight: number,
  textWidthAt1pt: number,
  angle: number,
  maxSize = 52,
): { size: number; angle: number; x: number; y: number } {
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const fitW = (pageWidth - WATERMARK_MARGIN * 2) / (textWidthAt1pt * Math.abs(cos) + GLYPH_HEIGHT * Math.abs(sin));
  const fitH = (pageHeight - WATERMARK_MARGIN * 2) / (textWidthAt1pt * Math.abs(sin) + GLYPH_HEIGHT * Math.abs(cos));
  const size = Math.min(maxSize, fitW, fitH);
  const len = textWidthAt1pt * size;
  const h = GLYPH_HEIGHT * size;
  return {
    size,
    angle,
    x: pageWidth / 2 - (len / 2) * cos + (h / 2) * sin,
    y: pageHeight / 2 - (len / 2) * sin - (h / 2) * cos,
  };
}

function watermark(page: PDFPage, f: Fonts, angle: number): void {
  const { width, height } = page.getSize();
  const l = watermarkLayout(width, height, f.bold.widthOfTextAtSize(DEMO_WATERMARK, 1), angle);
  page.drawText(DEMO_WATERMARK, {
    x: l.x,
    y: l.y,
    size: l.size,
    font: f.bold,
    color: rgb(0.85, 0.85, 0.85),
    rotate: degrees(l.angle),
  });
}

interface View {
  d: InvoicePdfData;
  clean: (s: string) => string;
  fonts: Fonts;
  title: string;
  number: string;
  /** Gross for B/C, net for A. */
  unit: (l: SaleLine) => Cents;
  sub: (l: SaleLine) => Cents;
  receiverDoc: string;
  receiverCond: string;
}

function makeView(d: InvoicePdfData, fonts: Fonts): View {
  const a = d.invoice.letter === 'A';
  return {
    d,
    clean: sanitizer(fonts.regular),
    fonts,
    title: d.invoice.kind === 'nc' ? 'NOTA DE CRÉDITO' : 'FACTURA',
    number: formatInvoiceNumber(d.invoice.ptoVta, d.invoice.nro),
    unit: (l) => (a ? netOf(l.unitPrice, l) : l.unitPrice),
    sub: (l) => {
      const t = lineTotal({ unitPriceCents: l.unitPrice, qtyMilli: l.qtyMilli, iva: l.iva });
      return a ? netOf(t, l) : t;
    },
    receiverDoc: documentLabel({ docTipo: d.invoice.docTipo, docNro: d.invoice.docNro }) ?? 'Sin identificar',
    receiverCond: conditionLabel(d.invoice.condicionIvaReceptorId),
  };
}

/** Rows of the totals block as [label, amount]. */
function totalRows(v: View): [string, string, boolean?][] {
  const { invoice } = v.d;
  const t = invoice.totals;
  if (invoice.letter === 'A') {
    const rows: [string, string, boolean?][] = [['Importe neto gravado', formatArs(t.neto)]];
    for (const al of t.alicuotas) {
      const label = IVA_RATES.find((r) => r.id === al.ivaId)?.label.replace(' %', '%') ?? '';
      rows.push([`IVA ${label}`, formatArs(al.importe)]);
    }
    if (t.exento) rows.push(['Importe exento', formatArs(t.exento)]);
    if (t.noGravado) rows.push(['Importe no gravado', formatArs(t.noGravado)]);
    rows.push(['Total', formatArs(t.total), true]);
    return rows;
  }
  const rows: [string, string, boolean?][] = [['Total', formatArs(t.total), true]];
  if (invoice.letter === 'B') rows.push(['IVA contenido (Ley 27.743)', formatArs(t.iva)]);
  return rows;
}

function footerLines(v: View): string[] {
  const i = v.d.invoice;
  return [`CAE: ${i.cae ?? ''}`, `Fecha de vto. de CAE: ${formatIsoDate(i.caeVto)}`, 'Comprobante autorizado'];
}

function emitterLines(v: View): string[] {
  const c = v.d.company;
  return [
    `Domicilio: ${c.domicilio}`,
    `Condición frente al IVA: ${EMITTER_CONDITION[c.condicionIva]}`,
    `CUIT: ${formatCuit(c.cuit)}`,
    `Ingresos Brutos: ${c.iibb}`,
    `Inicio de actividades: ${formatIsoDate(c.inicioActividades)}`,
  ];
}

// ---------------------------------------------------------------- A4

function drawA4(pdf: PDFDocument, v: View): void {
  const f = v.fonts;
  const inv = v.d.invoice;
  const M = 30;
  const W = A4[0] - M * 2;
  const isA = inv.letter === 'A';
  let s: Surface = nullSurface;
  const newPage = () => {
    const page = pdf.addPage(A4);
    // Under the content, so the watermark never hides an amount or the QR.
    if (v.d.demo) watermark(page, f, 45);
    s = pageSurface(page, f);
    return A4[1] - M;
  };
  newPage();

  // Header: emitter | letter box | comprobante.
  let y = A4[1] - M;
  const hh = 96;
  s.rect(M, y - hh, W, hh, { border: 0.8 });
  const mid = M + W / 2;
  s.line(mid, y - 52, mid, y - hh);
  s.rect(mid - 28, y - 52, 56, 52, { border: 0.8 });
  const letterW = f.bold.widthOfTextAtSize(inv.letter, 30);
  s.text(inv.letter, mid - letterW / 2, y - 34, 30, true);
  const code = `Cód. ${String(inv.cbteTipo).padStart(2, '0')}`;
  s.text(code, mid - f.regular.widthOfTextAtSize(code, 8) / 2, y - 47, 8);

  const colW = W / 2 - 40;
  let ly = y - 18;
  for (const l of wrap(f.bold, v.clean(v.d.company.razonSocial), 13, colW)) {
    s.text(l, M + 8, ly, 13, true);
    ly -= 15;
  }
  ly -= 3;
  for (const raw of emitterLines(v)) {
    for (const l of wrap(f.regular, v.clean(raw), 8.5, colW)) {
      s.text(l, M + 8, ly, 8.5);
      ly -= 11;
    }
  }
  const rx = mid + 38;
  s.text(v.title, rx, y - 22, 16, true);
  s.text(`Punto de venta: ${String(inv.ptoVta).padStart(4, '0')}   Comp. nro: ${inv.nro === null ? 'a asignar' : String(inv.nro).padStart(8, '0')}`, rx, y - 42, 9);
  s.text(`Fecha de emisión: ${formatIsoDate(inv.cbteFch)}`, rx, y - 56, 9);
  s.text(`CUIT: ${formatCuit(v.d.company.cuit)}`, rx, y - 70, 9);
  y -= hh + 8;

  // Receiver.
  s.rect(M, y - 50, W, 50, { border: 0.8 });
  s.text(`Razón social: ${v.clean(inv.receiverName)}`, M + 8, y - 16, 9.5, true);
  s.text(v.clean(v.receiverDoc), M + 8, y - 30, 9);
  s.text(`Condición frente al IVA: ${v.clean(v.receiverCond)}`, M + 8, y - 43, 9);
  y -= 58;
  const assoc = associatedLine(v.d);
  if (assoc) {
    s.text(v.clean(assoc), M + 2, y - 8, 9, true);
    y -= 18;
  }

  // Table.
  const cols = { code: M + 4, desc: M + 70, qty: M + 330, unit: M + W - 110, sub: M + W - 6 };
  const descW = cols.qty - cols.desc - 8;
  const right = (str: string, x: number, yy: number, size: number, bold = false) =>
    s.text(str, x - (bold ? f.bold : f.regular).widthOfTextAtSize(str, size), yy, size, bold);
  const header = () => {
    s.rect(M, y - 16, W, 16, { fill: true });
    const white = rgb(1, 1, 1);
    s.text('Código', cols.code, y - 11, 8.5, true, white);
    s.text('Descripción', cols.desc, y - 11, 8.5, true, white);
    s.text('Cant.', cols.qty, y - 11, 8.5, true, white);
    s.text(isA ? 'P. unit. neto' : 'P. unit.', cols.unit - 50, y - 11, 8.5, true, white);
    s.text('Subtotal', cols.sub - f.bold.widthOfTextAtSize('Subtotal', 8.5), y - 11, 8.5, true, white);
    y -= 22;
  };
  header();
  const reserve = 190;
  for (const l of v.d.lines) {
    const desc = wrap(f.regular, v.clean(l.description), 8.5, descW);
    const h = desc.length * 11 + 4;
    if (y - h < M + reserve) {
      y = newPage();
      header();
    }
    s.text(v.clean(l.code).slice(0, 16), cols.code, y - 9, 8.5);
    desc.forEach((d, k) => s.text(d, cols.desc, y - 9 - k * 11, 8.5));
    s.text(formatQuantity(l.qtyMilli), cols.qty, y - 9, 8.5);
    right(formatAmount(v.unit(l)), cols.unit + 10, y - 9, 8.5);
    right(formatAmount(v.sub(l)), cols.sub, y - 9, 8.5);
    y -= h;
    s.line(M, y + 1, M + W, y + 1, 0.25);
  }
  y -= 10;

  // Totals.
  const rows = totalRows(v);
  if (y - rows.length * 14 - 110 < M) y = newPage();
  const tx = M + W - 220;
  for (const [label, amount, bold] of rows) {
    s.text(label, tx, y - 10, bold ? 11 : 9.5, !!bold);
    right(amount, M + W - 6, y - 10, bold ? 11 : 9.5, !!bold);
    y -= 15;
  }

  // Footer: QR, CAE.
  const qrSize = 90;
  const fy = Math.min(y - 16, M + qrSize + 8) > M + qrSize ? y - 16 : M + qrSize;
  if (inv.qrUrl) drawQr(s, inv.qrUrl, M, fy - qrSize, qrSize);
  let cy = fy - 16;
  footerLines(v).forEach((txt, k) => {
    s.text(v.clean(txt), M + qrSize + 14, cy, k === 0 ? 11 : 9.5, k !== 1);
    cy -= 16;
  });
  s.text('Comprobante electrónico autorizado por AFIP. Escaneá el QR para verificarlo.', M + qrSize + 14, fy - qrSize + 4, 7.5, false, GREY);
}

// ---------------------------------------------------------------- Ticket

/** Draws the ticket on `s` and returns the y reached, measured down from y = 0 at the top (as a positive height). */
function layoutTicket(s: Surface, v: View, top: number): number {
  const f = v.fonts;
  const inv = v.d.invoice;
  const M = 10;
  const W = TICKET_W - M * 2;
  let y = top - M;
  const center = (str: string, size: number, bold = false) => {
    const font = bold ? f.bold : f.regular;
    for (const l of wrap(font, str, size, W)) {
      s.text(l, M + (W - font.widthOfTextAtSize(l, size)) / 2, y - size, size, bold);
      y -= size + 3;
    }
  };
  const left = (str: string, size: number, bold = false) => {
    for (const l of wrap(bold ? f.bold : f.regular, str, size, W)) {
      s.text(l, M, y - size, size, bold);
      y -= size + 2.5;
    }
  };
  const pair = (a: string, b: string, size: number, bold = false) => {
    const font = bold ? f.bold : f.regular;
    s.text(a, M, y - size, size, bold);
    s.text(b, M + W - font.widthOfTextAtSize(b, size), y - size, size, bold);
    y -= size + 3;
  };
  const rule = () => {
    s.line(M, y - 2, M + W, y - 2, 0.4);
    y -= 7;
  };

  center(v.clean(v.d.company.razonSocial), 11, true);
  for (const l of emitterLines(v)) center(v.clean(l), 7.5);
  y -= 2;
  rule();
  center(`${v.title} ${inv.letter}`, 11, true);
  center(`Cód. ${String(inv.cbteTipo).padStart(2, '0')}`, 7.5);
  center(`Punto de venta: ${String(inv.ptoVta).padStart(4, '0')}  Comp. nro: ${inv.nro === null ? 'a asignar' : String(inv.nro).padStart(8, '0')}`, 7.5);
  center(`Fecha de emisión: ${formatIsoDate(inv.cbteFch)}`, 7.5);
  rule();
  left(v.clean(inv.receiverName), 8, true);
  left(v.clean(v.receiverDoc), 7.5);
  left(v.clean(v.receiverCond), 7.5);
  const assoc = associatedLine(v.d);
  if (assoc) left(v.clean(assoc), 7.5, true);
  rule();
  for (const l of v.d.lines) {
    left(v.clean(l.description), 8);
    pair(`${formatQuantity(l.qtyMilli)} x ${formatAmount(v.unit(l))}`, formatAmount(v.sub(l)), 8);
  }
  rule();
  for (const [label, amount, bold] of totalRows(v)) pair(label, amount, bold ? 10 : 8, !!bold);
  rule();
  const qr = 110;
  if (inv.qrUrl) {
    drawQr(s, inv.qrUrl, M + (W - qr) / 2, y - qr, qr);
    y -= qr + 6;
  }
  footerLines(v).forEach((t, k) => center(v.clean(t), 8, k === 0));
  return top - y + M;
}

function drawTicket(pdf: PDFDocument, v: View): void {
  const height = Math.ceil(layoutTicket(nullSurface, v, 0));
  const page = pdf.addPage([TICKET_W, Math.max(height, 200)]);
  if (v.d.demo) watermark(page, v.fonts, 62);
  layoutTicket(pageSurface(page, v.fonts), v, page.getHeight());
}

/** Renders the authorized invoice as an A4 sheet or an 80 mm ticket. */
export async function renderInvoicePdf(d: InvoicePdfData, format: PdfFormat): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const fonts: Fonts = { regular: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) };
  const v = makeView(d, fonts);
  pdf.setTitle(pdfFileName(d, format).replace(/\.pdf$/, ''));
  pdf.setCreator('Facturador');
  if (format === 'a4') drawA4(pdf, v);
  else drawTicket(pdf, v);
  return pdf.save();
}
