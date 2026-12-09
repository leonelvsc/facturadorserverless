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
import { type FieldTree, FormField, form, required, submit, validate } from '@angular/forms/signals';
import { tr } from '../../core/i18n/tr';
import { Database } from '../../data/database';
import type { Product } from '../../data/models';
import { ProductRepo } from '../../data/repos/product-repo';
import { formatAmount, formatArs, parseArs } from '../../domain/money';
import { normalizeSearch } from '../../data/convert';
import { type CsvError, type ImportedProduct, parseProductsCsv } from './csv-import';
import { IVA_OPTIONS, ivaFromOption, ivaLabel, ivaOptionLabel, ivaToOption } from './iva-options';

interface ProductModel {
  code: string;
  barcode: string;
  description: string;
  price: string;
  iva: string;
  category: string;
  /** "" for none, else "1"–"6". */
  tileSlot: string;
}

const TILES = ['1', '2', '3', '4', '5', '6'];

function blank(): ProductModel {
  return { code: '', barcode: '', description: '', price: '', iva: '5', category: '', tileSlot: '' };
}

function toModel(p: Product): ProductModel {
  return {
    code: p.code,
    barcode: p.barcode ?? '',
    description: p.description,
    price: formatAmount(p.price),
    iva: ivaToOption(p.iva),
    category: p.category ?? '',
    tileSlot: p.tileSlot === null ? '' : String(p.tileSlot),
  };
}

function readable(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return /unique|duplicate/i.test(msg) ? tr('Ya existe otro producto con ese código.') : tr('No se pudo guardar. Probá de nuevo.');
}

/** /productos: searchable catalog, create/edit dialog, soft delete and CSV import with a preview of its errors. */
@Component({
  selector: 'app-products-page',
  imports: [FormField],
  templateUrl: './products-page.html',
  styleUrls: ['../admin/admin.css', './products-page.css'],
})
export class ProductsPage {
  protected readonly tr = tr;
  private readonly repo = new ProductRepo(inject(Database));
  private readonly injector = inject(Injector);
  private readonly editDialog = viewChild.required<ElementRef<HTMLDialogElement>>('editDialog');
  private readonly importDialog = viewChild.required<ElementRef<HTMLDialogElement>>('importDialog');

  protected readonly products = signal<Product[]>([]);
  protected readonly loaded = signal(false);
  protected readonly query = signal('');
  protected readonly notice = signal('');
  protected readonly saveError = signal('');
  protected readonly editing = signal<Product | null>(null);

  protected readonly ivaOptions = IVA_OPTIONS;
  protected readonly ivaOptionLabel = ivaOptionLabel;
  protected readonly tiles = TILES;
  protected readonly ivaLabel = ivaLabel;
  protected readonly formatArs = formatArs;

  protected readonly visible = computed(() => {
    const words = normalizeSearch(this.query()).split(' ').filter(Boolean);
    if (words.length === 0) return this.products();
    return this.products().filter((p) => {
      const hay = normalizeSearch(`${p.code} ${p.barcode ?? ''} ${p.description} ${p.category ?? ''}`);
      return words.every((w) => hay.includes(w));
    });
  });

  protected readonly model = signal<ProductModel>(blank());
  protected readonly form = form(this.model, (p) => {
    required(p.code, { message: () => tr('Ingresá el código.') });
    required(p.description, { message: () => tr('Ingresá la descripción.') });
    validate(p.price, ({ value }) =>
      parseArs(value()) === null ? { kind: 'price', message: tr('Ingresá un precio válido, por ejemplo 4.850,00.') } : undefined,
    );
  });

  protected readonly imported = signal<{ fileName: string; rows: ImportedProduct[]; errors: CsvError[] } | null>(null);
  protected readonly importing = signal(false);

  constructor() {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.products.set(await this.repo.list());
    } catch (e) {
      console.error('No se pudieron leer los productos', e);
      this.notice.set(tr('No se pudieron leer los productos. Recargá la página.'));
    } finally {
      this.loaded.set(true);
    }
  }

  protected onSearch(e: Event): void {
    this.query.set((e.target as HTMLInputElement).value);
  }

  protected openEdit(p: Product | null): void {
    this.editing.set(p);
    this.saveError.set('');
    this.form().reset(p ? toModel(p) : blank());
    afterNextRender(() => this.editDialog().nativeElement.showModal(), { injector: this.injector });
  }

  protected closeEdit(): void {
    this.editDialog().nativeElement.close();
  }

  protected errorOf(field: FieldTree<string>): string {
    const s = field();
    return s.touched() && s.invalid() ? (s.errors()[0]?.message ?? '') : '';
  }

  protected async onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    const ok = await submit(this.form, async () => {
      const v = this.model();
      const price = parseArs(v.price);
      if (price === null) return undefined;
      try {
        const saved = await this.repo.upsert({
          id: this.editing()?.id,
          code: v.code.trim(),
          barcode: v.barcode.trim() || null,
          description: v.description.trim(),
          price,
          iva: ivaFromOption(v.iva),
          category: v.category.trim() || null,
          tileSlot: v.tileSlot === '' ? null : Number(v.tileSlot),
        });
        await this.load();
        this.notice.set(tr('Producto guardado: {0}.', saved.description));
        this.closeEdit();
      } catch (err) {
        console.error('No se pudo guardar el producto', err);
        this.saveError.set(readable(err));
      }
      return undefined;
    });
    if (!ok) {
      const first = [this.form.code, this.form.description, this.form.price].find((f) => f().invalid());
      first?.().focusBoundControl();
    }
  }

  protected async deactivate(p: Product): Promise<void> {
    try {
      await this.repo.remove(p.id);
      await this.load();
      this.notice.set(tr('Producto desactivado: {0}. Las ventas anteriores no cambian.', p.description));
    } catch (e) {
      console.error('No se pudo desactivar el producto', e);
      this.notice.set(tr('No se pudo desactivar el producto.'));
    }
  }

  protected async onFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const { rows, errors } = parseProductsCsv(await file.text());
      this.imported.set({ fileName: file.name, rows, errors });
      this.importDialog().nativeElement.showModal();
    } catch (err) {
      console.error('No se pudo leer el archivo', err);
      this.notice.set(tr('No se pudo leer el archivo.'));
    } finally {
      input.value = '';
    }
  }

  protected closeImport(): void {
    this.importDialog().nativeElement.close();
  }

  protected async confirmImport(): Promise<void> {
    const data = this.imported();
    if (!data || data.rows.length === 0 || this.importing()) return;
    this.importing.set(true);
    let done = 0;
    try {
      for (const row of data.rows) {
        await this.repo.upsert(row);
        done++;
      }
      this.notice.set(done === 1 ? tr('Se importó 1 producto.') : tr('Se importaron {0} productos.', done));
    } catch (err) {
      console.error('Falló la importación', err);
      this.notice.set(tr('La importación se detuvo después de {0} productos. Revisá el archivo y volvé a importarlo: los ya cargados se actualizan, no se duplican.', done));
    } finally {
      this.importing.set(false);
      await this.load();
      this.closeImport();
    }
  }
}
