import { parseProductsCsv } from './csv-import';

describe('parseProductsCsv', () => {
  it('parses rows and reports each bad field with its 1-based line', () => {
    const r = parseProductsCsv(
      'codigo;descripcion;precio;iva\n7790001;Yerba mate 1 kg;4.850,00;21\n7790310;Leche;1690;10,5\nX;;abc;99',
    );
    expect(r.rows.length).toBe(2);
    expect(r.rows.map((x) => x.price)).toEqual([485000, 169000]);
    expect(r.rows.map((x) => x.iva)).toEqual([
      { kind: 'gravado', ivaId: 5 },
      { kind: 'gravado', ivaId: 4 },
    ]);
    expect(r.rows[0].code).toBe('7790001');
    expect(r.errors.length).toBe(3);
    expect(r.errors.every((e) => e.line === 4)).toBe(true);
    const text = r.errors.map((e) => e.message).join('|');
    expect(text).toMatch(/descripci/i);
    expect(text).toMatch(/precio/i);
    expect(text).toMatch(/IVA/);
  });

  it('accepts commas, quoted fields, CRLF, a BOM and every IVA spelling', () => {
    const r = parseProductsCsv(
      '﻿codigo,descripcion,precio,iva\r\nA,"Pan, lactal",1500,10.5\r\n\r\nB,Sal,"1.234,50",exento\r\nC,Agua,100,no_gravado\r\nD,Aceite,200,2,5\r\n',
    );
    expect(r.rows.map((x) => x.description)).toEqual(['Pan, lactal', 'Sal', 'Agua']);
    expect(r.rows[1].price).toBe(123450);
    expect(r.rows[1].iva).toEqual({ kind: 'exento' });
    expect(r.rows[2].iva).toEqual({ kind: 'no_gravado' });
    expect(r.errors.map((e) => e.line)).toEqual([6]);
  });

  it('maps all rates', () => {
    const csv = ['21', '10,5', '27', '5', '2,5', '0'].map((v, i) => `P${i};d;1;${v}`).join('\n');
    const r = parseProductsCsv(`codigo;descripcion;precio;iva\n${csv}`);
    expect(r.errors).toEqual([]);
    expect(r.rows.map((x) => (x.iva.kind === 'gravado' ? x.iva.ivaId : 0))).toEqual([5, 4, 6, 8, 9, 3]);
  });

  it('rejects a wrong header with one error on line 1', () => {
    const r = parseProductsCsv('code;name;price\n1;a;2');
    expect(r.rows).toEqual([]);
    expect(r.errors.length).toBe(1);
    expect(r.errors[0].line).toBe(1);
    expect(parseProductsCsv('').errors[0].line).toBe(1);
  });
});
