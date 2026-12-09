import { type Source } from '../../core/i18n/tr';
import type { PlatformId } from '../../core/platform';

export type GuideId = 'ios' | 'macos' | 'android' | 'chromium' | 'firefox' | 'other';

export interface Guide {
  id: GuideId;
  title: Source;
  /** What this guide gives you, one sentence. */
  summary: Source;
  steps: readonly Source[];
  /** Where the backups of this platform go. */
  backups: Source;
}

/** Spec §9, in the order the alternatives are listed. */
export const GUIDES: readonly Guide[] = [
  {
    id: 'ios',
    title: 'iPhone y iPad (Safari)',
    summary: 'Instalada desde Safari, la app conserva tus datos y funciona como cualquier otra.',
    steps: ['Tocá Compartir', 'Agregar a pantalla de inicio', 'Abrí Facturador desde tu pantalla de inicio'],
    backups: 'Los backups se guardan con el menú de compartir (Archivos, iCloud Drive, AirDrop…).',
  },
  {
    id: 'macos',
    title: 'Mac (Safari)',
    summary: 'Agregada al Dock, la app conserva tus datos y se abre en su propia ventana.',
    steps: ['En el menú de Safari: Archivo → Agregar al Dock', 'Abrí Facturador desde el Dock'],
    backups: 'Los backups se guardan con el menú de compartir.',
  },
  {
    id: 'android',
    title: 'Android (Chrome)',
    summary: 'Instalada, la app queda en tu pantalla de inicio y conserva tus datos.',
    steps: ['Tocá "Instalar app"', 'Abrí Facturador desde tu pantalla de inicio'],
    backups: 'Los backups se guardan con el menú de compartir o se descargan.',
  },
  {
    id: 'chromium',
    title: 'Chrome, Edge o Brave en la computadora',
    summary: 'Instalada, la app se abre en su propia ventana y con una carpeta de backups se guarda sola.',
    steps: ['Tocá "Instalar"', 'Tocá "Elegir carpeta de backups" y dale permiso una vez'],
    backups: 'Los backups se guardan solos en la carpeta que elijas.',
  },
  {
    id: 'firefox',
    title: 'Firefox',
    summary: 'Firefox no instala apps: pedile que no borre los datos del sitio.',
    steps: ['Tocá "Activar almacenamiento seguro"', 'Aceptá el permiso que muestra Firefox'],
    backups: 'Los backups se descargan como archivo: guardalos en un lugar seguro.',
  },
  {
    id: 'other',
    title: 'Otro navegador',
    summary: 'No podemos instalar la app en este navegador, pero podés usarla igual.',
    steps: ['Usá Chrome, Edge, Safari o Firefox actualizados para tener mejor protección'],
    backups: 'Los backups se descargan como archivo: guardalos en un lugar seguro.',
  },
];

export function guideFor(id: PlatformId): GuideId {
  switch (id) {
    case 'ios-safari-tab':
    case 'ios-standalone':
      return 'ios';
    case 'macos-safari-tab':
    case 'macos-standalone':
      return 'macos';
    case 'android-chrome':
      return 'android';
    case 'chromium-desktop':
      return 'chromium';
    case 'firefox':
      return 'firefox';
    default:
      return 'other';
  }
}

export function isInstalled(id: PlatformId): boolean {
  return id === 'ios-standalone' || id === 'macos-standalone';
}
