import { DatePipe, DOCUMENT } from '@angular/common';
import { Component, computed, ElementRef, inject, resource, signal } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { AfipExchange } from '../../afip/debug-recorder';
import { relaySigningInput } from '../../afip/relay-signature';
import { SimulatedAfip } from '../../afip/simulated/simulated-afip';
import { AfipContext } from '../../core/afip-context';
import { decodeCms } from '../../crypto/cms';
import { fromBase64 } from '../../crypto/pem';
import { CmsView } from './cms-view';
import { DebugUi } from './debug-ui';
import { maskCredentials } from './mask';
import { prettyXml } from './pretty-xml';

type TabId = 'soap' | 'relay' | 'response' | 'tra' | 'cms' | 'decoded';

const MIN_PCT = 30;
const MAX_PCT = 80;
const KEY_STEP = 5;

/** Bottom drawer in the shell listing every AFIP exchange, with the decoded CMS for WSAA logins. */
@Component({
  selector: 'app-debug-drawer',
  imports: [DatePipe, CmsView],
  templateUrl: './debug-drawer.html',
  styleUrl: './debug-drawer.css',
})
export class DebugDrawer {
  protected readonly tr = tr;
  private readonly afip = inject(AfipContext);
  private readonly ui = inject(DebugUi);
  private readonly doc = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly MIN_PCT = MIN_PCT;
  protected readonly MAX_PCT = MAX_PCT;
  protected readonly recorder = this.afip.recorder;
  protected readonly simulator = this.afip.simulator;
  protected readonly exchanges = this.recorder.exchanges;

  protected readonly heightPct = signal(45);
  protected readonly reveal = signal(false);
  protected readonly armed = signal('');
  protected readonly activeTab = signal<TabId>('soap');
  private readonly selectedId = signal<number | null>(null);
  private dragging = false;

  /** The selected exchange did not go to the simulator, so it may carry a real token and sign. */
  protected readonly sensitive = computed(() => this.selected()?.simulated === false);
  protected readonly rows = computed(() => [...this.exchanges()].reverse());
  protected readonly selected = computed<AfipExchange | null>(
    () => this.exchanges().find((x) => x.id === this.selectedId()) ?? this.exchanges().at(-1) ?? null,
  );

  protected readonly tabs = computed<{ id: TabId; label: string }[]>(() => {
    const base: { id: TabId; label: string }[] = [
      { id: 'soap', label: tr('SOAP enviado') },
      ...(this.selected()?.requestHeaders ? [{ id: 'relay' as const, label: tr('Firma del relay') }] : []),
      { id: 'response', label: tr('Respuesta') },
    ];
    return this.selected()?.cmsBase64
      ? [
          ...base,
          { id: 'tra', label: tr('Ticket (TRA)') },
          { id: 'cms', label: tr('CMS firmado') },
          { id: 'decoded', label: tr('CMS decodificado') },
        ]
      : base;
  });

  /** The tab to show: the chosen one, or the first when this exchange does not have it. */
  protected readonly activeId = computed<TabId>(() => {
    const active = this.activeTab();
    return this.tabs().some((t) => t.id === active) ? active : 'soap';
  });

  protected readonly cms = resource({
    params: () => this.selected()?.cmsBase64 ?? undefined,
    loader: ({ params }) => decodeCms(fromBase64(params)),
  });

  /** The relay signature headers as sent, one per line. */
  protected readonly relayHeaders = computed(() =>
    Object.entries(this.selected()?.requestHeaders ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
  );

  /** The exact text the workspace key signed for the relay, rebuilt from the exchange. */
  protected readonly signedText = resource({
    params: () => {
      const x = this.selected();
      const time = x?.requestHeaders?.['X-Relay-Time'];
      return x && time ? { target: x.target, soapAction: x.soapAction, time, body: x.requestBody } : undefined;
    },
    loader: ({ params }) => relaySigningInput(params.target, params.soapAction, params.time, params.body),
  });

  /** The decoded CMS, or undefined while loading or when it cannot be decoded (value() throws on error). */
  protected readonly decoded = computed(() => (this.cms.hasValue() ? this.cms.value() : undefined));

  protected readonly cmsMessage = computed(() => (this.cms.error() ? tr('No se pudo decodificar el CMS.') : tr('Decodificando…')));

  /** Decided per exchange, never by the open workspace: a real exchange stays masked after switching to the demo. */
  private readonly masked = computed(() => this.sensitive() && !this.reveal());
  protected readonly request = computed(() => this.render(this.selected()?.requestBody ?? ''));
  protected readonly response = computed(() => {
    const body = this.selected()?.responseBody;
    return body == null ? null : this.render(body);
  });

  private render(body: string): string {
    return prettyXml(this.masked() ? maskCredentials(body) : body);
  }

  protected pretty(xml: string): string {
    return prettyXml(xml);
  }

  protected select(id: number): void {
    this.selectedId.set(id);
  }

  protected statusOf(x: AfipExchange): string {
    if (x.status !== null) return x.status === 200 ? '200 OK' : `Error ${x.status}`;
    return x.error ? tr('Sin respuesta') : '—';
  }

  protected isBad(x: AfipExchange): boolean {
    return x.status !== 200;
  }

  protected close(): void {
    this.ui.open.set(false);
  }

  protected arm(sim: SimulatedAfip, what: 'reject' | 'fail'): void {
    if (what === 'reject') {
      sim.rejectNext();
      this.armed.set(tr('Armado: el próximo FECAESolicitar será rechazado.'));
    } else {
      sim.failNext('after');
      this.armed.set(tr('Armado: el próximo FECAESolicitar se autoriza en AFIP pero la respuesta se pierde.'));
    }
  }

  // Tabs: roving tabindex, selection follows focus.
  protected tabKey(e: KeyboardEvent): void {
    const ids = this.tabs().map((t) => t.id);
    const i = ids.indexOf(this.activeId());
    const next =
      e.key === 'ArrowRight' ? (i + 1) % ids.length
      : e.key === 'ArrowLeft' ? (i - 1 + ids.length) % ids.length
      : e.key === 'Home' ? 0
      : e.key === 'End' ? ids.length - 1
      : -1;
    if (next < 0) return;
    e.preventDefault();
    this.activeTab.set(ids[next]);
    this.host.nativeElement.querySelector<HTMLElement>(`#dbg-tab-${ids[next]}`)?.focus();
  }

  // Resize handle: pointer drag and arrow keys.
  protected dragStart(e: PointerEvent): void {
    this.dragging = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  protected dragMove(e: PointerEvent): void {
    const h = this.doc.defaultView?.innerHeight;
    if (!this.dragging || !h) return;
    this.setHeight(((h - e.clientY) / h) * 100);
  }

  protected dragEnd(e: PointerEvent): void {
    this.dragging = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }

  protected handleKey(e: KeyboardEvent): void {
    const pct = this.heightPct();
    const next =
      e.key === 'ArrowUp' ? pct + KEY_STEP
      : e.key === 'ArrowDown' ? pct - KEY_STEP
      : e.key === 'Home' ? MIN_PCT
      : e.key === 'End' ? MAX_PCT
      : null;
    if (next === null) return;
    e.preventDefault();
    this.setHeight(next);
  }

  private setHeight(pct: number): void {
    this.heightPct.set(Math.round(Math.min(MAX_PCT, Math.max(MIN_PCT, pct))));
  }
}
