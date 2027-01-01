import { describe, expect, it } from 'vitest';
import { isId, newId } from '../../src/core/ids';

describe('newId', () => {
  it('makes short prefixed IDs', () => {
    expect(newId('ws')).toMatch(/^ws_[0-9a-z]{4}$/);
    expect(newId('s')).toMatch(/^s_[0-9a-z]{4}$/);
  });

  it('never returns a taken ID', () => {
    const taken = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const id = newId('s', (c) => taken.has(c));
      expect(taken.has(id)).toBe(false);
      taken.add(id);
    }
  });

  it('grows the length when every short ID is taken', () => {
    const id = newId('s', (c) => /^s_[0-9a-z]{4}$/.test(c));
    expect(id).toMatch(/^s_[0-9a-z]{5}$/);
  });
});

describe('isId', () => {
  it('checks the prefix and shape', () => {
    expect(isId('s', 's_a1b2')).toBe(true);
    expect(isId('ws', 's_a1b2')).toBe(false);
    expect(isId('s', 'shell')).toBe(false);
    expect(isId('s', 's_')).toBe(false);
    expect(isId('ws', 'ws_k3f9')).toBe(true);
    expect(isId('ov', newId('ov'))).toBe(true);
    expect(isId('s', 'ov_a1b2')).toBe(false);
  });
});
