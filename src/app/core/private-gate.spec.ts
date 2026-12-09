import { privateModeGate } from './private-gate';

describe('privateModeGate', () => {
  it('blocks the real workspace until acknowledged', () => {
    expect(privateModeGate('real', true, false)).toBe('block');
    expect(privateModeGate('real', true, true)).toBe('none');
  });
  it('only shows a banner in the demo, acknowledged or not', () => {
    expect(privateModeGate('demo', true, false)).toBe('banner');
    expect(privateModeGate('demo', true, true)).toBe('banner');
  });
  it('does nothing outside private mode or without a workspace', () => {
    expect(privateModeGate('real', false, false)).toBe('none');
    expect(privateModeGate('demo', false, false)).toBe('none');
    expect(privateModeGate(null, true, false)).toBe('none');
  });
});
