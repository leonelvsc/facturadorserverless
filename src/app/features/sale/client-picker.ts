import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { type FieldTree, FormField, form, required, submit, validate } from '@angular/forms/signals';
import { tr } from '../../core/i18n/tr';
import { Shortcuts } from '../../core/shortcuts';
import { Database } from '../../data/database';
import type { Client } from '../../data/models';
import { ClientRepo } from '../../data/repos/client-repo';
import { CONDICIONES_IVA_RECEPTOR, DOC_TIPO } from '../../domain/afip-codes';
import { isValidCuit, normalizeCuit } from '../../domain/cuit';
import { clientName, conditionLabel, documentLabel } from './client-labels';
import { isDialogOpen } from './dialog-open';

const SEARCH_DELAY_MS = 150;
const CUIT = String(DOC_TIPO.CUIT);
const DNI = String(DOC_TIPO.DNI);
/** Responsable Inscripto for a CUIT, Consumidor Final for a DNI, until the user picks one. */
const DEFAULT_CONDITION: Record<string, string> = { [CUIT]: '1', [DNI]: '5' };

/** Select values are strings; they become numbers when the client is saved. */
interface NewClient {
  docTipo: string;
  docNro: string;
  razonSocial: string;
  condicion: string;
}

function blank(): NewClient {
  return { docTipo: CUIT, docNro: '', razonSocial: '', condicion: DEFAULT_CONDITION[CUIT] };
}

/** F3: choose the sale's client, or create one inline (CUIT checked with its check digit). */
@Component({
  selector: 'app-client-picker',
  imports: [FormField],
  templateUrl: './client-picker.html',
  styleUrl: './client-picker.css',
})
export class ClientPicker {
  protected readonly tr = tr;
  protected readonly clientName = clientName;
  readonly current = input<Client | null>(null);
  readonly selected = output<Client>();

  private readonly repo = new ClientRepo(inject(Database));
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  protected readonly conditions = CONDICIONES_IVA_RECEPTOR;
  protected readonly cuit = CUIT;
  protected readonly dni = DNI;
  protected readonly query = signal('');
  protected readonly results = signal<Client[]>([]);
  protected readonly creating = signal(false);
  protected readonly saveError = signal<string | null>(null);
  protected readonly rows = computed(() =>
    this.results().map((c) => ({ client: c, doc: documentLabel(c), condition: tr(conditionLabel(c.condicionIvaReceptorId)) })),
  );

  protected readonly model = signal<NewClient>(blank());
  protected readonly form = form(this.model, (p) => {
    required(p.docNro, { message: () => tr('Ingresá el número de documento.') });
    validate(p.docNro, ({ value, valueOf }) => {
      const v = value().trim();
      if (!v) return undefined;
      if (valueOf(p.docTipo) === CUIT) {
        return isValidCuit(v) ? undefined : { kind: 'cuit', message: tr('El CUIT no es válido: revisá los 11 dígitos.') };
      }
      return /^\d{7,8}$/.test(v.replace(/\./g, '')) ? undefined : { kind: 'dni', message: tr('El DNI tiene 7 u 8 dígitos.') };
    });
    required(p.razonSocial, { message: () => tr('Ingresá el nombre o la razón social.') });
    validate(p.razonSocial, ({ value }) =>
      value() && !value().trim() ? { kind: 'blank', message: tr('Ingresá el nombre o la razón social.') } : undefined,
    );
  });

  private seq = 0;
  /** The query the current results belong to. */
  private searched = '';
  private searchTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    const doc = inject(DOCUMENT);
    const off = inject(Shortcuts).register('F3', () => {
      if (!isDialogOpen(doc)) this.open();
    });
    inject(DestroyRef).onDestroy(() => {
      off();
      clearTimeout(this.searchTimer);
    });
  }

  open(): void {
    const d = this.dialog().nativeElement;
    if (d.open) return;
    this.query.set('');
    const field = d.querySelector('#client-search');
    if (field instanceof HTMLInputElement) field.value = ''; // in case the binding never rendered the old text
    void this.search('');
    d.showModal();
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  /** Back to the list for the next time it opens. */
  protected onClose(): void {
    this.creating.set(false);
    this.saveError.set(null);
  }

  protected choose(c: Client): void {
    this.selected.emit(c);
    this.close();
  }

  protected onSearch(value: string): void {
    this.query.set(value);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.search(value), SEARCH_DELAY_MS);
  }

  protected onSearchKeydown(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.resultButtons()[0]?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!e.isComposing && e.keyCode !== 229) void this.chooseFirst();
    }
  }

  /** Enter in the search: the first match for what is typed now, even if the debounced search has not run yet. */
  private async chooseFirst(): Promise<void> {
    const q = this.query();
    clearTimeout(this.searchTimer);
    const rows = q === this.searched ? this.results() : await this.search(q);
    if (rows[0] && this.dialog().nativeElement.open) this.choose(rows[0]);
  }

  /** ↑/↓ walk the results; ↑ on the first one goes back to the search. */
  protected onListKeydown(e: KeyboardEvent): void {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const buttons = this.resultButtons();
    const i = buttons.indexOf(e.target as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && i === 0) this.focusById('client-search');
    else buttons[Math.min(buttons.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
  }

  /** Opens the form, prefilled with what was searched (a number goes to the document). */
  protected startCreate(): void {
    const q = this.query().trim();
    const digits = normalizeCuit(q);
    const next = blank();
    if (q && /^[\d.\-\s]+$/.test(q)) {
      next.docTipo = digits.length === 11 ? CUIT : DNI;
      next.docNro = digits;
      next.condicion = DEFAULT_CONDITION[next.docTipo];
    } else {
      next.razonSocial = q;
    }
    this.form().reset(next);
    this.saveError.set(null);
    this.creating.set(true);
    afterNextRender(() => this.focusById('nc-tipo'), { injector: this.injector });
  }

  protected cancelCreate(): void {
    this.creating.set(false);
    afterNextRender(() => this.focusById('client-search'), { injector: this.injector });
  }

  protected onDocTipoChange(tipo: string): void {
    const condicion = this.form.condicion();
    if (!condicion.dirty()) condicion.value.set(DEFAULT_CONDITION[tipo] ?? '5');
  }

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    this.saveError.set(null);
    await submit(this.form, async () => {
      const v = this.model();
      try {
        const client = await this.repo.upsert({
          docTipo: Number(v.docTipo),
          docNro: normalizeCuit(v.docNro),
          razonSocial: v.razonSocial.trim(),
          condicionIvaReceptorId: Number(v.condicion),
          domicilio: null,
          email: null,
        });
        this.choose(client);
      } catch (err) {
        console.error('No se pudo guardar el cliente', err);
        this.saveError.set(tr('No se pudo guardar el cliente. Probá de nuevo.'));
      }
      return undefined;
    });
    const firstInvalid = [this.form.docNro, this.form.razonSocial].find((f) => f().invalid());
    firstInvalid?.().focusBoundControl();
  }

  private async search(q: string): Promise<Client[]> {
    const seq = ++this.seq;
    try {
      const rows = await this.repo.search(q, 50);
      if (seq === this.seq) {
        this.searched = q;
        this.results.set(rows);
      }
      return rows;
    } catch (e) {
      console.error('No se pudo buscar clientes', e);
      return [];
    }
  }

  private resultButtons(): HTMLButtonElement[] {
    return [...this.dialog().nativeElement.querySelectorAll<HTMLButtonElement>('button.client')];
  }

  private focusById(id: string): void {
    this.dialog().nativeElement.querySelector<HTMLElement>(`#${id}`)?.focus();
  }
}
