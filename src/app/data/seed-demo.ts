import type { IvaTreatment } from '../domain/afip-codes';
import { type DatabaseLike, inTransaction } from './database';
import type { ClientInput, Company, ProductInput } from './models';
import { ClientRepo } from './repos/client-repo';
import { CompanyRepo } from './repos/company-repo';
import { ProductRepo } from './repos/product-repo';
import { SettingsRepo } from './repos/settings-repo';

/** Spec §7. The CUIT is fictitious (valid check digit). */
export const DEMO_COMPANY: Company = {
  cuit: '30712345671',
  razonSocial: 'Almacén El Faro S.R.L.',
  condicionIva: 'RI',
  domicilio: 'Calle 7 nº 1234, La Plata',
  inicioActividades: '2019-07-01',
  iibb: '30-71234567-1',
  environment: 'demo',
  puntoVenta: 3,
};

const SEED_KEY = 'demo.seed';

const IVA_21: IvaTreatment = { kind: 'gravado', ivaId: 5 };
const IVA_10_5: IvaTreatment = { kind: 'gravado', ivaId: 4 };
const EXENTO: IvaTreatment = { kind: 'exento' };

/** EAN-13 from 12 digits (adds the check digit). */
export function ean13(first12: string): string {
  const sum = [...first12].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return first12 + String((10 - (sum % 10)) % 10);
}

function product(
  code: string,
  description: string,
  price: number,
  iva: IvaTreatment,
  category: string,
  tileSlot: number | null = null,
): ProductInput {
  return { code, barcode: ean13(`${code}00000`), description, price, iva, category, tileSlot };
}

/** Prices are final (IVA included), in cents. */
export const DEMO_PRODUCTS: readonly ProductInput[] = [
  product('7790001', 'Yerba mate 1 kg', 485000, IVA_21, 'Almacén', 1),
  product('7790002', 'Café molido 500 g', 790000, IVA_21, 'Almacén', 2),
  product('7790003', 'Azúcar 1 kg', 145000, IVA_21, 'Almacén'),
  product('7790004', 'Arroz largo fino 1 kg', 198000, IVA_21, 'Almacén'),
  product('7790005', 'Fideos tirabuzón 500 g', 129000, IVA_21, 'Almacén'),
  product('7790006', 'Aceite de girasol 1,5 L', 389000, IVA_21, 'Almacén'),
  product('7790007', 'Galletitas de agua 300 g', 115000, IVA_21, 'Almacén'),
  product('7790008', 'Dulce de leche 400 g', 265000, IVA_21, 'Almacén'),
  product('7790009', 'Té en saquitos x50', 175000, IVA_21, 'Almacén'),
  product('7790310', 'Leche entera 1 L', 169000, IVA_10_5, 'Almacén'),
  product('7790311', 'Pan lactal grande', 315000, IVA_10_5, 'Almacén'),
  product('7790312', 'Harina 000 1 kg', 99000, IVA_10_5, 'Almacén'),
  product('7790313', 'Huevos blancos x12', 360000, IVA_10_5, 'Almacén'),
  product('7790314', 'Manzanas rojas x kg', 240000, IVA_10_5, 'Almacén'),
  product('7790315', 'Carne picada x kg', 780000, IVA_10_5, 'Almacén'),
  product('7790118', 'Termo acero inoxidable 1 L', 3850000, IVA_21, 'Bazar', 5),
  product('7790119', 'Mate de calabaza', 650000, IVA_21, 'Bazar'),
  product('7790120', 'Bombilla alpaca', 420000, IVA_21, 'Bazar', 6),
  product('7790121', 'Vaso térmico 350 ml', 980000, IVA_21, 'Bazar'),
  product('7790122', 'Taza cerámica', 390000, IVA_21, 'Bazar'),
  product('7790123', 'Set de cubiertos x24', 2490000, IVA_21, 'Bazar'),
  product('7790124', 'Libro de recetas criollas', 890000, EXENTO, 'Bazar'),
  product('7790204', 'Lámpara LED 9 W luz fría', 235000, IVA_21, 'Electricidad', 3),
  product('7790205', 'Lámpara LED 12 W luz cálida', 299000, IVA_21, 'Electricidad'),
  product('7790206', 'Pilas AA x4', 520000, IVA_21, 'Electricidad', 4),
  product('7790207', 'Pilas AAA x4', 520000, IVA_21, 'Electricidad'),
  product('7790208', 'Zapatilla 4 tomas con interruptor', 1250000, IVA_21, 'Electricidad'),
  product('7790209', 'Cinta aisladora 20 m', 185000, IVA_21, 'Electricidad'),
  product('7790210', 'Prolongador 5 m', 960000, IVA_21, 'Electricidad'),
  product('7790211', 'Linterna LED recargable', 1580000, IVA_21, 'Electricidad'),
];

export const DEMO_CLIENTS: readonly ClientInput[] = [
  { docTipo: 99, docNro: '0', razonSocial: 'Consumidor final', condicionIvaReceptorId: 5, domicilio: null, email: null, isDefault: true },
  { docTipo: 80, docNro: '30700000016', razonSocial: 'Ferretería Los Andes S.A.', condicionIvaReceptorId: 1, domicilio: null, email: null },
  { docTipo: 80, docNro: '27123456780', razonSocial: 'Juana Pérez', condicionIvaReceptorId: 6, domicilio: null, email: null },
  { docTipo: 96, docNro: '30111222', razonSocial: 'Carlos Gómez', condicionIvaReceptorId: 5, domicilio: null, email: null },
];

/**
 * Seeds the demo workspace once (company, products with 6 tiles, clients) in a single
 * transaction. Later calls are no-ops, so edits made in the demo survive.
 */
export async function seedDemo(db: DatabaseLike): Promise<void> {
  await db.save(async (tx) => {
    const t = inTransaction(tx);
    const settings = new SettingsRepo(t);
    if ((await settings.get(SEED_KEY)) !== null) return;
    await new CompanyRepo(t).save(DEMO_COMPANY);
    const products = new ProductRepo(t);
    for (const p of DEMO_PRODUCTS) await products.upsert(p);
    const clients = new ClientRepo(t);
    for (const c of DEMO_CLIENTS) await clients.upsert(c);
    await settings.set(SEED_KEY, { version: 1 });
  });
}
