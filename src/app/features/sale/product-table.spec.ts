import { NgTemplateOutlet } from '@angular/common';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Database } from '../../data/database';
import { MemoryDb, openMemoryDb } from '../../data/memory-db.spec-util';
import { seedDemo } from '../../data/seed-demo';
import { type AddRequest, ProductTable } from './product-table';

/** Renders the search field elsewhere, the way SalePage puts it in the top bar. */
@Component({
  imports: [ProductTable, NgTemplateOutlet],
  template: `
    <div class="bar"><ng-container [ngTemplateOutlet]="table.searchField() ?? null" /></div>
    <app-product-table #table (add)="added.push($event)" />
  `,
})
class Host {
  readonly added: AddRequest[] = [];
}

describe('ProductTable', () => {
  let mem: MemoryDb;

  beforeAll(async () => {
    mem = await openMemoryDb();
    await seedDemo(mem.db);
  });
  afterAll(() => mem.close());

  async function render() {
    TestBed.inject(Database).openWith(mem.db);
    const fixture = TestBed.createComponent(Host);
    const el = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelectorAll('#product-grid tbody tr').length).toBe(30);
    });
    const input = el.querySelector<HTMLInputElement>('.bar input#search')!;
    const type = (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event('input'));
    };
    const press = (key: string) => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    return { fixture, el, input, type, press, added: fixture.componentInstance.added };
  }

  it('adds an exact code with its quantity prefix on Enter, before the debounced search runs', async () => {
    const { added, type, press, input, fixture } = await render();
    type('2*7790001');
    press('Enter');
    await vi.waitFor(() => expect(added).toHaveLength(1));
    expect(added[0].product.description).toBe('Yerba mate 1 kg');
    expect(added[0].qtyMilli).toBe(2000);
    fixture.detectChanges();
    expect(input.value).toBe('');
  });

  it('ignores a stray Enter after an add', async () => {
    const { added, type, press } = await render();
    type('7790204');
    press('Enter');
    await vi.waitFor(() => expect(added).toHaveLength(1));
    press('Enter');
    await new Promise((r) => setTimeout(r, 50));
    expect(added).toHaveLength(1);
  });

  it('moves the selection with the arrows and adds the selected row', async () => {
    const { added, type, press, input, fixture, el } = await render();
    type('pilas');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelectorAll('#product-grid tbody tr').length).toBe(2);
    });
    press('ArrowDown');
    fixture.detectChanges();
    const selected = el.querySelector('#product-grid tr[aria-selected="true"]')!;
    expect(selected.textContent).toContain('Pilas AAA x4');
    expect(input.getAttribute('aria-activedescendant')).toBe(selected.id);
    press('Enter');
    await vi.waitFor(() => expect(added.map((a) => a.product.description)).toEqual(['Pilas AAA x4']));
  });
});
