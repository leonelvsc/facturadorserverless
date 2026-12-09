import { Component, computed, inject, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { StorageStatus } from '../../core/storage-status';

/** "12,4 MB": one decimal, binary megabytes up to GB. */
export function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toLocaleString('es-AR', { maximumFractionDigits: 1 })} ${units[i]}`;
}

/** Storage durability: persisted flag, used/quota, private-window warning and the "Activar" button. */
@Component({
  selector: 'app-storage-panel',
  template: `
    @if (storage.privateMode()) {
      <div class="warn" role="alert">
        <strong>{{ tr('Parece una ventana privada.') }}</strong>
        {{ tr('Los datos se borran al cerrarla. Abrí Facturador en una ventana normal para no perder nada.') }}
      </div>
    }
    <dl class="facts">
      <dt>{{ tr('Almacenamiento seguro') }}</dt>
      <dd>
        @switch (storage.persisted()) {
          @case (true) {
            <span class="badge ok">{{ tr('Activado') }}</span>
          }
          @case (false) {
            <span class="badge off">{{ tr('No activado') }}</span>
          }
          @default {
            <span class="badge">{{ tr('Sin información') }}</span>
          }
        }
      </dd>
      <dt>{{ tr('Espacio usado') }}</dt>
      <dd>{{ usage() }}</dd>
    </dl>
    @if (storage.persisted() === false) {
      <p class="hint">
        {{ tr('Sin almacenamiento seguro el navegador puede borrar los datos si le falta espacio. Instalá la app y hacé backups seguido.') }}
      </p>
      <div class="row">
        <button type="button" class="btn" [disabled]="busy()" (click)="activate()">
          {{ tr('Activar almacenamiento seguro') }}
        </button>
        <p class="status" role="status">{{ message() }}</p>
      </div>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: 10px;
    }
    .warn {
      padding: 10px 12px;
      border: 1px solid var(--signal-edge);
      border-radius: 8px;
      background: var(--signal-wash);
      color: var(--ink);
    }
    .facts {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 6px 16px;
      margin: 0;
    }
    .facts dt {
      color: var(--graphite);
    }
    .facts dd {
      margin: 0;
      font-variant-numeric: tabular-nums;
    }
    .badge {
      display: inline-block;
      padding: 2px 10px;
      border: 1px solid var(--rule);
      border-radius: 999px;
      font-size: 0.8125rem;
      font-weight: 600;
    }
    .badge.ok {
      border-color: var(--trace);
      background: var(--trace-wash);
      color: var(--trace-ink);
    }
    .badge.off {
      border-color: var(--signal-edge);
      background: var(--signal-wash);
      color: var(--signal-ink);
    }
    .hint,
    .status {
      margin: 0;
      color: var(--graphite);
      font-size: 0.875rem;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }
  `,
})
export class StoragePanel {
  protected readonly tr = tr;
  protected readonly storage = inject(StorageStatus);
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected readonly usage = computed(() => {
    const used = this.storage.usage();
    const quota = this.storage.quota();
    if (used === null) return tr('Sin información');
    return quota === null ? formatBytes(used) : tr('{0} de {1}', formatBytes(used), formatBytes(quota));
  });

  constructor() {
    void this.storage.refresh();
  }

  protected async activate(): Promise<void> {
    this.busy.set(true);
    try {
      const granted = await this.storage.requestPersistence();
      this.message.set(
        granted
          ? tr('Listo: el almacenamiento seguro está activado.')
          : tr('El navegador no lo concedió. Instalá la app o agregá este sitio a favoritos y probá de nuevo.'),
      );
    } finally {
      this.busy.set(false);
    }
  }
}
