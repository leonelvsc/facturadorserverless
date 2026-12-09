import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  model,
  output,
  signal,
} from '@angular/core';
import {
  type FieldTree,
  FormField,
  form,
  minLength,
  required,
  submit,
  validate,
} from '@angular/forms/signals';
import { tr } from '../../core/i18n/tr';
import { WorkspaceService } from '../../core/workspace';
import type { CertificateInfo } from '../../crypto/certificates';
import { SUBJECT_MAX_CHARS } from '../../crypto/csr';
import { formatCuit } from '../../domain/cuit';
import { AFIP_GUIDE_HOMO, AFIP_GUIDE_PROD } from './afip-guide';
import {
  CertificateSetup,
  ConnectionReport,
  PASSPHRASE_MIN_CHARS,
  PendingCsr,
} from './certificate-setup';
import { formatPv } from './point-of-sale-picker';

type Mode = 'generate' | 'import';
type Step = 'loading' | 'summary' | 'choose' | 'passphrase' | 'csr' | 'upload' | 'test';

const STEP_NUMBER: Record<Step, number> = {
  loading: 0,
  summary: 0,
  choose: 1,
  passphrase: 2,
  csr: 3,
  upload: 3,
  test: 4,
};
const STEP_LABELS = ['Origen', 'Frase de acceso', 'Certificado', 'Conexión'] as const;
/** A PEM certificate or key is a few KB; anything far bigger is the wrong file. */
const MAX_FILE_BYTES = 64 * 1024;
const ALIAS_PATTERN = /^[A-Za-z0-9_-]+$/;

interface SecretModel {
  alias: string;
  passphrase: string;
  confirm: string;
}

interface PickedFile {
  name: string;
  text: string;
}

const DATE = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

/**
 * Spanish as the app writes its own messages: a Spanish letter or sign, or one of the short words every Spanish
 * sentence has. A library's or the browser's English message has neither.
 */
const SPANISH = /[áéíóúüñ¿¡]|\b(?:el|la|los|las|de|del|un|una|que|con|para|por|es|y)\b/i;

/**
 * Our services throw Spanish messages, shown as they are. A DOMException says the browser could not do it; anything
 * else (a library's or the browser's own words, or no message at all) gets one generic Spanish sentence.
 */
export function problemText(e: unknown): string {
  if (e instanceof DOMException)
    return tr('El navegador no pudo completar la operación ({0}). Probá de nuevo.', e.name);
  return e instanceof Error && SPANISH.test(e.message)
    ? e.message
    : tr('No se pudo completar la operación. Probá de nuevo.');
}

/**
 * Certificado: generate a key and CSR in the browser (recommended) or import a key and certificate, attach
 * AFIP's .crt, and test the connection (spec §5.4). Only `<input type="file">` reads files.
 */
@Component({
  selector: 'app-certificate-wizard',
  imports: [FormField],
  templateUrl: './certificate-wizard.html',
  styleUrls: ['./setup-form.css', './certificate-wizard.css'],
})
export class CertificateWizard {
  protected readonly tr = tr;
  /**
   * Blocks certificate setup (Task 15 sets it on iOS / macOS Safari tabs that are not installed). Project the
   * explanation as `<p blockedReason>…</p>`; a generic one is shown otherwise.
   */
  readonly blocked = input(false);
  /** The last connection report, shared with the point-of-sale section. */
  readonly report = model<ConnectionReport | null>(null);
  /** A certificate became active here (attached, imported or recovered): the page updates what depends on it. */
  readonly activated = output<void>();

  private readonly setup = inject(CertificateSetup);
  private readonly workspace = inject(WorkspaceService);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly document = inject(DOCUMENT);

  protected readonly stepLabels = STEP_LABELS;
  protected readonly minChars = PASSPHRASE_MIN_CHARS;
  protected readonly maxAlias = SUBJECT_MAX_CHARS;
  protected readonly formatPv = formatPv;

  protected readonly step = signal<Step>('loading');
  protected readonly mode = signal<Mode>('generate');
  /** The wizard was opened over an existing key: finishing it replaces that key. */
  protected readonly replacing = signal(false);
  /** A working certificate exists; a pending key waits next to it without replacing it. */
  protected readonly hasActive = signal(false);
  /** The workspace's data holds the encrypted key copy (backup_secret), e.g. after restoring a backup. */
  protected readonly backupCopy = signal(false);
  /** M4: no active identity but a key copy: "Recuperar con la contraseña del backup". */
  protected readonly canRecover = computed(() => this.backupCopy() && !this.hasActive() && !this.replacing());
  protected readonly recoverError = signal('');
  protected readonly busy = signal(false);
  protected readonly testing = signal(false);
  protected readonly problem = signal<string | null>(null);
  protected readonly info = signal<CertificateInfo | null>(null);
  protected readonly csr = signal<PendingCsr | null>(null);
  protected readonly reveal = signal(false);
  protected readonly crtFile = signal<PickedFile | null>(null);
  protected readonly keyFile = signal<PickedFile | null>(null);
  protected readonly crtError = signal('');
  protected readonly keyError = signal('');
  /** Held only between step 2 and step 3 of the import path, then dropped. */
  private importPassphrase = '';

  protected readonly demo = computed(() => this.workspace.current() === 'demo');
  protected readonly hasCompany = computed(() => this.workspace.company() !== null);
  protected readonly env = computed(() =>
    this.workspace.company()?.environment === 'prod' ? 'prod' : 'homo',
  );
  protected readonly envLabel = computed(() =>
    this.env() === 'prod' ? tr('Producción') : tr('Homologación'),
  );
  protected readonly guide = computed(() =>
    this.env() === 'prod' ? AFIP_GUIDE_PROD : AFIP_GUIDE_HOMO,
  );
  protected readonly stepNumber = computed(() => STEP_NUMBER[this.step()]);
  protected readonly view = computed(() => {
    const i = this.info();
    const company = this.workspace.company();
    if (!i) return null;
    return {
      alias: i.subject.cn ?? tr('(sin alias)'),
      cuit: i.subject.cuit ? formatCuit(i.subject.cuit) : tr('(sin CUIT)'),
      issuer: i.issuer,
      from: DATE.format(i.notBefore),
      to: DATE.format(i.notAfter),
      expired: i.notAfter.getTime() < Date.now(),
      selfSigned: i.selfSigned,
      cuitMismatch: !!company && i.subject.cuit !== company.cuit ? formatCuit(company.cuit) : null,
    };
  });
  protected readonly reportView = computed(() => {
    const r = this.report();
    if (!r) return null;
    const usable = r.puntosDeVenta.filter((p) => !p.bloqueado).map((p) => formatPv(p.nro));
    const blocked = r.puntosDeVenta.filter((p) => p.bloqueado).map((p) => formatPv(p.nro));
    return { ...r, usable, blocked, allOk: r.dummy === 'ok' && r.login === 'ok' && !r.message };
  });

  protected readonly secretModel = signal<SecretModel>({
    alias: 'facturador',
    passphrase: '',
    confirm: '',
  });
  protected readonly secretForm = form(this.secretModel, (p) => {
    required(p.alias, {
      when: () => this.mode() === 'generate',
      message: () => tr('Ingresá un alias para el certificado.'),
    });
    validate(p.alias, ({ value }) => {
      const v = value().trim();
      if (this.mode() !== 'generate' || !v) return undefined;
      if (v.length > SUBJECT_MAX_CHARS) {
        return {
          kind: 'alias',
          message: tr('El alias puede tener hasta {0} caracteres.', SUBJECT_MAX_CHARS),
        };
      }
      return ALIAS_PATTERN.test(v)
        ? undefined
        : {
            kind: 'alias',
            message: tr('Usá solo letras sin acentos, números, guiones o guiones bajos, sin espacios.'),
          };
    });
    required(p.passphrase, { message: () => tr('Ingresá una frase de acceso.') });
    minLength(p.passphrase, PASSPHRASE_MIN_CHARS, {
      message: () => tr('La frase tiene que tener al menos {0} caracteres.', PASSPHRASE_MIN_CHARS),
    });
    required(p.confirm, { message: () => tr('Repetí la frase de acceso.') });
    validate(p.confirm, ({ value, valueOf }) =>
      value() && value() !== valueOf(p.passphrase)
        ? { kind: 'match', message: tr('Las dos frases no coinciden.') }
        : undefined,
    );
  });

  constructor() {
    void this.reload();
  }

  /**
   * Re-reads the stored identity and shows the matching step (also after the demo is reset): the active
   * certificate's summary (with a pending key, if any, offered next to it), the pending CSR, or step 1.
   */
  async reload(): Promise<void> {
    this.problem.set(null);
    this.replacing.set(false);
    try {
      const status = await this.setup.status();
      this.hasActive.set(status === 'ready');
      this.backupCopy.set(status !== 'ready' && (await this.setup.hasBackupCopy()));
      this.recoverError.set('');
      this.csr.set(await this.setup.pendingCsr());
      if (status === 'ready') {
        this.info.set(await this.setup.certificate());
        this.step.set('summary');
      } else if (status === 'awaiting_certificate') {
        this.mode.set('generate');
        this.step.set('csr');
      } else {
        this.info.set(null);
        this.step.set('choose');
      }
    } catch (err) {
      console.error('No se pudo leer el certificado guardado', err);
      this.problem.set(
        tr('No se pudo leer el certificado guardado en este navegador. Recargá la página.'),
      );
      this.step.set('choose');
    }
  }

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  protected describedBy(hint: string, id: string, field: FieldTree<string>): string {
    return this.errorOf(field) ? `${hint} ${id}-error` : hint;
  }

  protected setMode(m: Mode): void {
    this.mode.set(m);
  }

  protected chooseNext(e: Event): void {
    e.preventDefault();
    this.go('passphrase');
  }

  protected replace(): void {
    this.replacing.set(true);
    this.mode.set('generate');
    this.report.set(null);
    this.go('choose');
  }

  /** Back to the stored state (the active certificate, when there is one), dropping what was typed or picked. */
  protected cancel(): void {
    this.clearSecrets();
    void this.reload().then(() => this.focusTitle());
  }

  /** From the summary: go on with the pending key's CSR and certificate upload. */
  protected continuePending(): void {
    this.mode.set('generate');
    this.go('csr');
  }

  /** Drops only the pending key and its CSR; the active certificate keeps working. */
  protected async discard(): Promise<void> {
    if (this.busy()) return;
    await this.run(async () => {
      await this.setup.discardPending();
      await this.reload();
      this.focusTitle();
    });
  }

  protected back(to: Step): void {
    if (to === 'choose') this.clearSecrets();
    this.go(to);
  }

  protected async onSecretSubmit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    const ok = await submit(this.secretForm, async () => {
      const { alias, passphrase } = this.secretModel();
      if (this.mode() === 'import') {
        this.importPassphrase = passphrase;
        this.go('upload');
        return undefined;
      }
      await this.run(async () => {
        const pem = await this.setup.generateKeyAndCsr(alias, passphrase);
        this.csr.set({ alias: alias.trim(), pem });
        this.clearSecrets();
        this.go('csr');
      });
      return undefined;
    });
    if (!ok) {
      const f = this.secretForm;
      const first = [f.alias, f.passphrase, f.confirm].find((x) => x().invalid());
      first?.().focusBoundControl();
    }
  }

  /** Re-imports the key copy that came with the data (CertificateSetup.restoreFromBackup), then shows the summary. */
  protected async recover(e: Event, input: HTMLInputElement): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    if (!input.value) {
      this.recoverError.set(tr('Ingresá la contraseña del backup.'));
      input.focus();
      return;
    }
    this.busy.set(true);
    this.recoverError.set('');
    try {
      await this.setup.restoreFromBackup(input.value);
      input.value = '';
      await this.reload();
      this.focusTitle();
      this.activated.emit();
    } catch (err) {
      if (err instanceof DOMException) console.error('Recuperar la clave', err);
      this.recoverError.set(problemText(err));
      input.focus();
    } finally {
      this.busy.set(false);
    }
  }

  protected downloadCsr(): void {
    const c = this.csr();
    if (!c) return;
    const url = URL.createObjectURL(new Blob([c.pem], { type: 'application/pkcs10' }));
    const a = this.document.createElement('a');
    a.href = url;
    a.download = `${c.alias}.csr`;
    this.document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  protected async pick(e: Event, kind: 'crt' | 'key'): Promise<void> {
    const file = (e.target as HTMLInputElement).files?.[0] ?? null;
    const [target, error] =
      kind === 'crt' ? [this.crtFile, this.crtError] : [this.keyFile, this.keyError];
    error.set('');
    target.set(null);
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      error.set(
        kind === 'crt' ? tr('«{0}» es demasiado grande para ser un certificado.', file.name) : tr('«{0}» es demasiado grande para ser una clave.', file.name),
      );
      return;
    }
    target.set({ name: file.name, text: await file.text() });
  }

  protected async attach(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    const crt = this.crtFile();
    if (!crt) {
      this.crtError.set(tr('Elegí el archivo .crt que te dio AFIP.'));
      this.focus('#crt-file');
      return;
    }
    await this.run(async () => {
      this.info.set(await this.setup.attachCertificate(crt.text));
      await this.finish();
    });
  }

  protected async importPair(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    const key = this.keyFile();
    const crt = this.crtFile();
    this.keyError.set(key ? '' : tr('Elegí el archivo de la clave privada.'));
    this.crtError.set(crt ? '' : tr('Elegí el archivo del certificado.'));
    if (!key || !crt) {
      this.focus(key ? '#crt-file' : '#key-file');
      return;
    }
    await this.run(async () => {
      this.info.set(
        await this.setup.importKeyAndCertificate(key.text, crt.text, this.importPassphrase),
      );
      await this.finish();
    });
  }

  protected async test(): Promise<void> {
    if (this.testing()) return;
    this.testing.set(true);
    this.problem.set(null);
    try {
      this.report.set(await this.setup.testConnection());
    } catch (err) {
      console.error('No se pudo probar la conexión', err);
      this.problem.set(problemText(err));
    } finally {
      this.testing.set(false);
    }
  }

  /** Runs a step's action with the button locked, showing a failure in the step's alert. */
  private async run(action: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    this.problem.set(null);
    try {
      await action();
    } catch (err) {
      if (err instanceof DOMException) console.error('Paso del certificado', err);
      this.problem.set(problemText(err));
      this.focus('#wizard-problem');
    } finally {
      this.busy.set(false);
    }
  }

  /** After attach or import: the certificate is active; a pending key may remain (renewed active cert). */
  private async finish(): Promise<void> {
    this.clearSecrets();
    this.replacing.set(false);
    this.report.set(null);
    this.hasActive.set(true);
    this.csr.set(await this.setup.pendingCsr());
    this.go('test');
    this.activated.emit();
  }

  /** Drops the typed passphrase and the picked files (the key file's text included). */
  private clearSecrets(): void {
    this.importPassphrase = '';
    this.secretForm.passphrase().reset('');
    this.secretForm.confirm().reset('');
    this.dropFiles();
    this.reveal.set(false);
  }

  private dropFiles(): void {
    this.keyFile.set(null);
    this.crtFile.set(null);
    this.keyError.set('');
    this.crtError.set('');
  }

  private go(step: Step): void {
    this.problem.set(null);
    // A step renders fresh (empty) file inputs, so a file picked in an earlier step must not linger unseen.
    this.dropFiles();
    this.step.set(step);
    this.focusTitle();
  }

  /** The new step's heading takes focus, so keyboard and screen reader users land at its start. */
  private focusTitle(): void {
    this.focus('#wizard-step-title');
  }

  private focus(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
