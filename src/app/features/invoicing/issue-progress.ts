import { Component, computed, input } from '@angular/core';
import { type Source, tr } from '../../core/i18n/tr';
import type { IssueStep } from './issue-invoice';

const STEPS: readonly { id: IssueStep; label: Source }[] = [
  { id: 'login', label: 'Conectando con AFIP' },
  { id: 'numbering', label: 'Pidiendo el próximo número' },
  { id: 'authorizing', label: 'Pidiendo el CAE' },
  { id: 'saving', label: 'Guardando el comprobante' },
];

/** What the polite status says for each step; recovering is reported on the authorizing row. */
const STATUS: Record<IssueStep, Source> = {
  login: 'Conectando con AFIP…',
  numbering: 'Pidiendo el próximo número a AFIP…',
  authorizing: 'Pidiendo el CAE a AFIP…',
  recovering: 'AFIP no respondió a tiempo. Consultando si el comprobante quedó autorizado…',
  saving: 'Autorizado. Guardando el comprobante…',
};

const POSITION: Record<IssueStep, number> = { login: 0, numbering: 1, authorizing: 2, recovering: 2, saving: 3 };

/** The AFIP steps of spec §5.6 as a stepped progress list with a native progress bar and a polite status. */
@Component({
  selector: 'app-issue-progress',
  template: `
    <progress class="bar" [attr.aria-label]="tr('Progreso de la factura')" [max]="steps.length" [value]="position() + 0.5"></progress>
    <ol class="steps">
      @for (s of steps; track s.id; let i = $index) {
        <li [class.done]="i < position()" [class.current]="i === position()" [attr.aria-current]="i === position() ? 'step' : null">
          <span class="mark" aria-hidden="true"></span>
          {{ i === position() && step() === 'recovering' ? tr('Consultando si quedó autorizado') : tr(s.label) }}
          @if (i < position()) {
            <span class="visually-hidden">{{ tr('(listo)') }}</span>
          }
        </li>
      }
    </ol>
    <p class="status" role="status">{{ status() }}</p>
  `,
  styles: `
    :host {
      display: grid;
      gap: 12px;
    }
    .bar {
      inline-size: 100%;
      accent-color: var(--trace);
    }
    .steps {
      display: grid;
      gap: 6px;
      margin: 0;
      padding: 0;
      list-style: none;
      color: var(--graphite);
    }
    li {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .mark {
      inline-size: 12px;
      block-size: 12px;
      border: 2px solid var(--rule);
      border-radius: 50%;
    }
    .done {
      color: var(--ink);
    }
    .done .mark {
      border-color: var(--trace);
      background: var(--trace);
    }
    .current {
      color: var(--ink);
      font-weight: 650;
    }
    .current .mark {
      border-color: var(--trace);
      border-block-start-color: transparent;
    }
    @media (prefers-reduced-motion: no-preference) {
      .current .mark {
        animation: spin 0.9s linear infinite;
      }
    }
    @keyframes spin {
      to {
        rotate: 1turn;
      }
    }
    .status {
      margin: 0;
      min-block-size: 1.3em;
      color: var(--graphite);
      font-size: 13px;
    }
  `,
})
export class IssueProgress {
  protected readonly tr = tr;
  readonly step = input<IssueStep | null>(null);

  protected readonly steps = STEPS;
  protected readonly position = computed(() => POSITION[this.step() ?? 'login']);
  protected readonly status = computed(() => tr(STATUS[this.step() ?? 'login']));
}
