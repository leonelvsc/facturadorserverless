import { TestBed } from '@angular/core/testing';
import { Shortcuts } from './shortcuts';

function press(init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  document.dispatchEvent(e);
  return e;
}

describe('Shortcuts', () => {
  let shortcuts: Shortcuts;
  beforeEach(() => {
    shortcuts = TestBed.inject(Shortcuts);
  });

  it('dispatches F2 to the latest handler and prevents the browser default', () => {
    const first = vi.fn();
    const second = vi.fn();
    shortcuts.register('F2', first);
    const off = shortcuts.register('F2', second);
    const e = press({ key: 'F2' });
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
    off();
    press({ key: 'F2' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('stops intercepting once every handler is unregistered', () => {
    const off = shortcuts.register('F9', vi.fn());
    off();
    expect(press({ key: 'F9' }).defaultPrevented).toBe(false);
  });

  it('fires Alt+3 from the physical key, whatever character Alt produces', () => {
    const h = vi.fn();
    const off = shortcuts.register('Alt+3', h);
    press({ key: '³', code: 'Digit3', altKey: true });
    expect(h).toHaveBeenCalledTimes(1);
    press({ key: '3', code: 'Digit3' });
    expect(h).toHaveBeenCalledTimes(1);
    off();
  });

  it('does not preventDefault for Escape', () => {
    const h = vi.fn();
    const off = shortcuts.register('Escape', h);
    const e = press({ key: 'Escape' });
    expect(h).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(false);
    off();
  });

  it('calling an unregister twice does not remove another handler', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = shortcuts.register('F3', a);
    shortcuts.register('F3', b);
    offA();
    offA();
    press({ key: 'F3' });
    expect(b).toHaveBeenCalledTimes(1);
  });
});
