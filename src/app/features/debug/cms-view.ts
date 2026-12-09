import { DatePipe } from '@angular/common';
import { Component, input } from '@angular/core';
import { tr } from '../../core/i18n/tr';
import { CmsSummary } from '../../crypto/cms';

/** The decoded CMS (PKCS#7 SignedData) as a definition list. */
@Component({
  selector: 'app-cms-view',
  imports: [DatePipe],
  template: `
    @let c = summary();
    <dl>
      <dt>{{ tr('Tamaño') }}</dt>
      <dd>{{ tr('{0} bytes', c.sizeBytes) }}</dd>
      <dt>{{ tr('Tipo de contenido') }}</dt>
      <dd>{{ c.contentType }}</dd>
      <dt>{{ tr('Contenido firmado') }}</dt>
      <dd>{{ c.encapContentType }}</dd>
      <dt>{{ tr('Algoritmo de digest') }}</dt>
      <dd>{{ c.digestAlgorithm }}</dd>
      <dt>{{ tr('Algoritmo de firma') }}</dt>
      <dd>{{ c.signatureAlgorithm }}</dd>
      @if (c.signer; as s) {
        <dt>{{ tr('Firmante') }}</dt>
        <dd>{{ s.subject.cn ?? '—' }}{{ s.subject.o ? ' · ' + s.subject.o : '' }}</dd>
        <dt>{{ tr('CUIT del firmante') }}</dt>
        <dd>{{ s.subject.cuit ?? '—' }}</dd>
        <dt>{{ tr('Emisor') }}</dt>
        <dd>{{ s.issuer }}{{ s.selfSigned ? tr(' (autofirmado)') : '' }}</dd>
        <dt>{{ tr('Serie del certificado') }}</dt>
        <dd>{{ s.serialHex }}</dd>
        <dt>{{ tr('Válido desde') }}</dt>
        <dd>{{ s.notBefore | date: 'yyyy-MM-dd HH:mm' }}</dd>
        <dt>{{ tr('Válido hasta') }}</dt>
        <dd>{{ s.notAfter | date: 'yyyy-MM-dd HH:mm' }}</dd>
      }
      <dt>{{ tr('Atributos firmados') }}</dt>
      <dd>
        <dl class="nested">
          @for (a of c.signedAttributes; track a.oid) {
            <dt>{{ a.name }} <span class="oid">{{ a.oid }}</span></dt>
            <dd>{{ a.value }}</dd>
          }
        </dl>
      </dd>
      <dt>{{ tr('Firma (hex)') }}</dt>
      <dd class="hex">{{ c.signatureHex }}</dd>
    </dl>
  `,
  styles: `
    dl {
      display: grid;
      grid-template-columns: minmax(10rem, max-content) 1fr;
      gap: 6px 16px;
      margin: 0;
      font-size: 0.8125rem;
    }
    dt {
      color: var(--graphite);
    }
    dd {
      margin: 0;
      min-inline-size: 0;
      overflow-wrap: anywhere;
      font-family: var(--font-mono);
    }
    .nested {
      grid-template-columns: minmax(8rem, max-content) 1fr;
    }
    .oid {
      font-family: var(--font-mono);
      font-size: 0.6875rem;
    }
  `,
})
export class CmsView {
  protected readonly tr = tr;
  readonly summary = input.required<CmsSummary>();
}
