import type { EmitterCondition } from '../../domain/invoice-rules';
import type { DatabaseLike } from '../database';
import type { Company, CompanyEnvironment } from '../models';

interface CompanyRow {
  cuit: string;
  razon_social: string;
  condicion_iva: EmitterCondition;
  domicilio: string;
  inicio_actividades: string;
  iibb: string;
  environment: CompanyEnvironment;
  punto_venta: number;
}

/** The single emitting company of the workspace. */
export class CompanyRepo {
  constructor(private readonly db: DatabaseLike) {}

  async get(): Promise<Company | null> {
    const [r] = await this.db.query<CompanyRow>(
      `select cuit, razon_social, condicion_iva, domicilio, inicio_actividades, iibb, environment, punto_venta
         from company where id = 1`,
    );
    return r
      ? {
          cuit: r.cuit,
          razonSocial: r.razon_social,
          condicionIva: r.condicion_iva,
          domicilio: r.domicilio,
          inicioActividades: r.inicio_actividades,
          iibb: r.iibb,
          environment: r.environment,
          puntoVenta: r.punto_venta,
        }
      : null;
  }

  async save(c: Company): Promise<void> {
    await this.db.save((tx) =>
      tx.query(
        `insert into company (id, cuit, razon_social, condicion_iva, domicilio, inicio_actividades, iibb, environment, punto_venta)
         values (1, $1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (id) do update set
           cuit = excluded.cuit, razon_social = excluded.razon_social, condicion_iva = excluded.condicion_iva,
           domicilio = excluded.domicilio, inicio_actividades = excluded.inicio_actividades, iibb = excluded.iibb,
           environment = excluded.environment, punto_venta = excluded.punto_venta, updated_at = now()`,
        [c.cuit, c.razonSocial, c.condicionIva, c.domicilio, c.inicioActividades, c.iibb, c.environment, c.puntoVenta],
      ),
    );
  }
}
