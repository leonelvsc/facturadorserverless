import { Component, ElementRef, inject, output, signal, viewChild } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';

/** Demo (demo workspace only): "Restablecer demo" after a confirmation dialog. */
@Component({
  selector: 'app-demo-reset',
  template: `
    <p class="hint">
      {{ tr('Volvé a los datos de ejemplo: se borran las ventas, los comprobantes y los cambios que hiciste en la demo, y se crea un certificado de demo nuevo.') }}
    </p>
    <div class="actions">
      <button type="button" class="btn" [disabled]="busy()" (click)="open()">
        {{ tr('Restablecer demo') }}
      </button>
      <p class="status" role="status">{{ status() }}</p>
    </div>

    <dialog
      #dialog
      class="confirm"
      aria-labelledby="reset-title"
      aria-describedby="reset-desc"
      (close)="onClose()"
    >
      <h1 id="reset-title">{{ tr('¿Restablecer la demo?') }}</h1>
      <p id="reset-desc">
        {{ tr('Se borran las ventas, los comprobantes y los cambios de la demo, y se cargan otra vez los datos de ejemplo. No se puede deshacer.') }}
      </p>
      <form method="dialog" class="actions end">
        <button type="submit" value="cancel" class="btn" autofocus>{{ tr('Cancelar') }}</button>
        <button type="submit" value="reset" class="btn btn-danger">{{ tr('Restablecer') }}</button>
      </form>
    </dialog>
  `,
  styleUrls: ['./setup-form.css', './demo-reset.css'],
})
export class DemoReset {
  protected readonly tr = tr;
  /** The demo data and identity were replaced. */
  readonly resetDone = output<void>();

  private readonly workspace = inject(WorkspaceService);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  protected readonly busy = signal(false);
  protected readonly status = signal('');

  protected open(): void {
    const d = this.dialog().nativeElement;
    d.returnValue = '';
    if (!d.open) d.showModal();
  }

  protected async onClose(): Promise<void> {
    const d = this.dialog().nativeElement;
    const choice = d.returnValue;
    // Esc sets no value, and browsers differ on clearing the previous one.
    d.returnValue = '';
    if (choice !== 'reset') return;
    this.busy.set(true);
    this.status.set(tr('Restableciendo la demo…'));
    try {
      await this.workspace.resetDemo();
      this.status.set(tr('La demo volvió a los datos de ejemplo.'));
      this.resetDone.emit();
    } catch (err) {
      console.error('No se pudo restablecer la demo', err);
      this.status.set(tr('No se pudo restablecer la demo. Recargá la página e intentá de nuevo.'));
    } finally {
      this.busy.set(false);
    }
  }
}
