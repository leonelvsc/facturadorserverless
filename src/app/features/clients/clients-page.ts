import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type FieldTree, FormField, form, required, submit, validate } from '@angular/forms/signals';
import { tr } from '../../core/i18n/tr';
import { AfipContext } from '../../core/afip-context';
import { WorkspaceService } from '../../core/workspace';
import { normalizeSearch } from '../../data/convert';
import { Database } from '../../data/database';
import type { Client } from '../../data/models';
import { ClientRepo } from '../../data/repos/client-repo';
import { CONDICIONES_IVA_RECEPTOR, DOC_TIPO } from '../../domain/afip-codes';
import { isValidCuit, normalizeCuit } from '../../domain/cuit';
import { problemForError } from '../invoicing/invoice-format';
import { clientName, conditionLabel, documentLabel } from '../sale/client-labels';

interface ClientModel {
  docTipo: string;
  docNro: string;
  razonSocial: string;
  condicion: string;
  domicilio: string;
  email: string;
}

const CUIT = String(DOC_TIPO.CUIT);
const CUIL = String(DOC_TIPO.CUIL);
const DNI = String(DOC_TIPO.DNI);
const SERVICE = 'ws_sr_constancia_inscripcion';

function blank(): ClientModel {
  return { docTipo: CUIT, docNro: '', razonSocial: '', condicion: '1', domicilio: '', email: '' };
}

function toModel(c: Client): ClientModel {
  return {
    docTipo: String(c.docTipo),
    docNro: c.docNro,
    razonSocial: c.razonSocial,
    condicion: String(c.condicionIvaReceptorId),
    domicilio: c.domicilio ?? '',
    email: c.email ?? '',
  };
}

const isCuitLike = (tipo: string) => tipo === CUIT || tipo === CUIL;

/** Readable Spanish for a failed padrón lookup. */
function padronMessage(e: unknown): string {
  if (e instanceof Error && /no encontrada/i.test(e.message)) {
    return tr('AFIP no encontró ese CUIT en el padrón. Revisalo o cargá los datos a mano.');
  }
  const p = problemForError(e);
  const detail = p.messages.map((m) => m.msg).join(' ');
  return detail ? `${p.title} ${detail}` : p.title;
}

/** /clientes: table and form; "Buscar en AFIP" fills razón social, domicilio and IVA condition from the padrón. */
@Component({
  selector: 'app-clients-page',
  imports: [FormField, RouterLink],
  templateUrl: './clients-page.html',
  styleUrls: ['../admin/admin.css'],
})
export class ClientsPage {
  protected readonly tr = tr;
  protected readonly clientName = clientName;
  private readonly repo = new ClientRepo(inject(Database));
  private readonly afip = inject(AfipContext);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  protected readonly clients = signal<Client[]>([]);
  protected readonly loaded = signal(false);
  protected readonly query = signal('');
  protected readonly notice = signal('');
  protected readonly saveError = signal('');
  protected readonly editing = signal<Client | null>(null);
  protected readonly looking = signal(false);
  protected readonly lookupMessage = signal('');
  /** The lookup failed because the workspace has no certificate yet. */
  protected readonly needsIdentity = signal(false);

  protected readonly conditions = CONDICIONES_IVA_RECEPTOR;
  protected readonly cuit = CUIT;
  protected readonly cuil = CUIL;
  protected readonly dni = DNI;
  protected readonly documentLabel = documentLabel;
  protected readonly conditionLabel = conditionLabel;

  protected readonly visible = computed(() => {
    const words = normalizeSearch(this.query()).split(' ').filter(Boolean);
    if (words.length === 0) return this.clients();
    return this.clients().filter((c) => {
      const hay = normalizeSearch(`${c.razonSocial} ${c.docNro} ${c.email ?? ''}`);
      return words.every((w) => hay.includes(w));
    });
  });

  protected readonly model = signal<ClientModel>(blank());
  protected readonly form = form(this.model, (p) => {
    required(p.razonSocial, { message: () => tr('Ingresá la razón social o el nombre.') });
    required(p.docNro, { message: () => tr('Ingresá el número de documento.') });
    validate(p.docNro, ({ value, valueOf }) => {
      const v = value().trim();
      if (!v) return undefined;
      if (isCuitLike(valueOf(p.docTipo))) {
        return isValidCuit(v) ? undefined : { kind: 'cuit', message: tr('El CUIT no es válido: revisá los 11 dígitos.') };
      }
      return /^\d{7,8}$/.test(v.replace(/\./g, '')) ? undefined : { kind: 'dni', message: tr('El DNI tiene 7 u 8 dígitos.') };
    });
    validate(p.email, ({ value }) => {
      const v = value().trim();
      return !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? undefined : { kind: 'email', message: tr('El correo no parece válido.') };
    });
  });

  constructor() {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.clients.set(await this.repo.list());
    } catch (e) {
      console.error('No se pudieron leer los clientes', e);
      this.notice.set(tr('No se pudieron leer los clientes. Recargá la página.'));
    } finally {
      this.loaded.set(true);
    }
  }

  protected onSearch(e: Event): void {
    this.query.set((e.target as HTMLInputElement).value);
  }

  protected openEdit(c: Client | null): void {
    this.editing.set(c);
    this.saveError.set('');
    this.lookupMessage.set('');
    this.needsIdentity.set(false);
    this.form().reset(c ? toModel(c) : blank());
    afterNextRender(() => this.dialog().nativeElement.showModal(), { injector: this.injector });
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  /** "Buscar en AFIP": ticket for the constancia service, then getPersona; fills the form on success. */
  protected async lookup(): Promise<void> {
    if (this.looking()) return;
    const v = this.model();
    this.lookupMessage.set('');
    this.needsIdentity.set(false);
    if (!isCuitLike(v.docTipo) || !isValidCuit(v.docNro.trim())) {
      this.form.docNro().markAsTouched();
      this.lookupMessage.set(tr('Para buscar en AFIP ingresá un CUIT válido de 11 dígitos.'));
      this.form.docNro().focusBoundControl();
      return;
    }
    const company = this.workspace.company();
    if (!company) {
      this.needsIdentity.set(true);
      this.lookupMessage.set(tr('Completá los datos de la empresa y el certificado de AFIP en'));
      return;
    }
    this.looking.set(true);
    try {
      const identity = await this.afip.identity();
      if (!identity) {
        this.needsIdentity.set(true);
        this.lookupMessage.set(tr('Falta el certificado de AFIP para consultar el padrón. Cargalo en'));
        return;
      }
      const ticket = await this.afip.wsaa().getTicket(this.afip.env(), identity, SERVICE);
      const persona = await this.afip.padron().getPersona(ticket, company.cuit, normalizeCuit(v.docNro));
      this.model.update((m) => ({
        ...m,
        razonSocial: persona.razonSocial,
        domicilio: persona.domicilio,
        condicion: String(persona.receiverCondId),
      }));
      this.lookupMessage.set(tr('Datos completados con el padrón de AFIP. Revisalos antes de guardar.'));
    } catch (e) {
      console.error('No se pudo consultar el padrón', e);
      this.lookupMessage.set(padronMessage(e));
    } finally {
      this.looking.set(false);
    }
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    const ok = await submit(this.form, async () => {
      const v = this.model();
      try {
        const docNro = isCuitLike(v.docTipo) ? normalizeCuit(v.docNro) : v.docNro.replace(/\./g, '').trim();
        const saved = await this.repo.upsert({
          id: this.editing()?.id,
          docTipo: Number(v.docTipo),
          docNro,
          razonSocial: v.razonSocial.trim(),
          condicionIvaReceptorId: Number(v.condicion),
          domicilio: v.domicilio.trim() || null,
          email: v.email.trim() || null,
        });
        await this.load();
        this.notice.set(tr('Cliente guardado: {0}.', saved.razonSocial));
        this.close();
      } catch (err) {
        console.error('No se pudo guardar el cliente', err);
        this.saveError.set(tr('No se pudo guardar. Probá de nuevo.'));
      }
      return undefined;
    });
    if (!ok) {
      const first = [this.form.razonSocial, this.form.docNro, this.form.email].find((f) => f().invalid());
      first?.().focusBoundControl();
    }
  }
}
