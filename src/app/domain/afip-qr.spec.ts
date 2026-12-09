import { type AfipQrInput, afipQrJson, afipQrUrl } from './afip-qr';

const input: AfipQrInput = {
  fecha: '2026-12-05',
  cuit: '30712345671',
  ptoVta: 3,
  tipoCmp: 6,
  nroCmp: 142,
  importe: 5055000,
  tipoDocRec: 99,
  nroDocRec: '0',
  cae: '76491234567890',
};

describe('afip qr', () => {
  it('builds the JSON in order', () => {
    expect(afipQrJson(input)).toBe(
      '{"ver":1,"fecha":"2026-12-05","cuit":30712345671,"ptoVta":3,"tipoCmp":6,"nroCmp":142,"importe":50550,"moneda":"PES","ctz":1,"tipoDocRec":99,"nroDocRec":0,"tipoCodAut":"E","codAut":76491234567890}',
    );
  });
  it('keeps cents as a JSON number', () => {
    expect(afipQrJson({ ...input, importe: 12345 })).toContain('"importe":123.45');
  });
  it('builds the URL', () => {
    expect(afipQrUrl(input)).toBe(
      'https://www.afip.gob.ar/fe/qr/?p=eyJ2ZXIiOjEsImZlY2hhIjoiMjAyNi0xMi0wNSIsImN1aXQiOjMwNzEyMzQ1NjcxLCJwdG9WdGEiOjMsInRpcG9DbXAiOjYsIm5yb0NtcCI6MTQyLCJpbXBvcnRlIjo1MDU1MCwibW9uZWRhIjoiUEVTIiwiY3R6IjoxLCJ0aXBvRG9jUmVjIjo5OSwibnJvRG9jUmVjIjowLCJ0aXBvQ29kQXV0IjoiRSIsImNvZEF1dCI6NzY0OTEyMzQ1Njc4OTB9',
    );
  });
});
