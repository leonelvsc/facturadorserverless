import type { Cents } from './money';

export interface AfipQrInput {
  fecha: string;
  cuit: string;
  ptoVta: number;
  tipoCmp: number;
  nroCmp: number;
  importe: Cents;
  tipoDocRec: number;
  nroDocRec: string;
  cae: string;
}

export function afipQrJson(i: AfipQrInput): string {
  return JSON.stringify({
    ver: 1,
    fecha: i.fecha,
    cuit: Number(i.cuit),
    ptoVta: i.ptoVta,
    tipoCmp: i.tipoCmp,
    nroCmp: i.nroCmp,
    importe: i.importe / 100,
    moneda: 'PES',
    ctz: 1,
    tipoDocRec: i.tipoDocRec,
    nroDocRec: Number(i.nroDocRec),
    tipoCodAut: 'E',
    codAut: Number(i.cae),
  });
}

export function afipQrUrl(i: AfipQrInput): string {
  return `https://www.afip.gob.ar/fe/qr/?p=${btoa(afipQrJson(i))}`;
}
