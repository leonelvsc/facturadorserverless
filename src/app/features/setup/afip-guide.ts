import type { Source } from '../../core/i18n/tr';

/**
 * Ordered steps to turn the downloaded CSR into an AFIP certificate and authorize the services
 * (spec §5.4). Shown as an ordered list next to the CSR download; «…» are AFIP's own screen names.
 */
export const AFIP_GUIDE_HOMO: readonly Source[] = [
  'Entrá a AFIP (ARCA) con tu clave fiscal y abrí el servicio «WSASS – Autogestión Certificados Homologación». Si no lo ves, adherilo desde el «Administrador de Relaciones de Clave Fiscal».',
  'Elegí «Nuevo certificado». En el nombre simbólico del DN (el alias o computador fiscal) escribí el mismo alias que usaste acá.',
  'Abrí el archivo .csr con un editor de texto, copiá todo su contenido (incluidas las líneas BEGIN y END) y pegalo en el campo de la solicitud de certificado.',
  'Presioná «Crear DN y obtener certificado». Copiá el certificado que aparece, pegalo en un archivo de texto nuevo y guardalo con extensión .crt.',
  'Entrá a «Crear autorización a servicio», elegí tu alias y tu CUIT como representado, y autorizá el servicio wsfe (Facturación electrónica).',
  'Repetí la autorización para el servicio ws_sr_constancia_inscripcion (Constancia de inscripción).',
  'Volvé a esta pantalla y subí el archivo .crt.',
];

export const AFIP_GUIDE_PROD: readonly Source[] = [
  'Entrá a AFIP (ARCA) con tu clave fiscal (nivel 3 o superior) y abrí «Administración de Certificados Digitales». Si no lo ves, adherilo desde el «Administrador de Relaciones de Clave Fiscal».',
  'Elegí el CUIT de la empresa y presioná «Agregar alias». Escribí el mismo alias que usaste acá y subí el archivo .csr que descargaste.',
  'Entrá al alias recién creado («Ver») y descargá el certificado. Guardalo con extensión .crt.',
  'Abrí el «Administrador de Relaciones de Clave Fiscal», elegí la empresa y presioná «Nueva relación».',
  'Buscá el servicio de AFIP «Web Services» › «Facturación electrónica» (wsfe). Como representante, elegí el computador fiscal con tu alias y confirmá.',
  'Repetí la nueva relación para el servicio ws_sr_constancia_inscripcion (Constancia de inscripción).',
  'Volvé a esta pantalla y subí el archivo .crt.',
];
