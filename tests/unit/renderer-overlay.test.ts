// The window's rules of an overlay over a session's terminal (`src/renderer/overlay.ts`).
import { describe, expect, it } from 'vitest';
import type { Overlay } from '../../src/core/types';
import { closesOnKey, closeTarget, dropTarget, overlayChange } from '../../src/renderer/overlay';

const running: Overlay = { id: 'ov_a', command: 'lazygit', name: null, wait: true, state: 'running', exitCode: null };
const exited: Overlay = { ...running, state: 'exited', exitCode: 0 };

describe('overlayChange', () => {
  it('opens, closes and replaces a terminal by the overlay it is of, and keeps it when only its state changes', () => {
    expect(overlayChange(null, null)).toBe('keep');
    expect(overlayChange(null, running)).toBe('open');
    expect(overlayChange('ov_a', exited)).toBe('keep');
    expect(overlayChange('ov_a', { ...running, id: 'ov_b' })).toBe('replace');
    expect(overlayChange('ov_a', null)).toBe('close');
  });
});

describe('closesOnKey', () => {
  it('is only true of one whose program has ended', () => {
    expect([null, running, exited].map(closesOnKey)).toEqual([false, false, true]);
  });
});

describe('closeTarget', () => {
  it('is what lies on top in the focused pane: the overlay, then the viewer, then the session', () => {
    const overlay = { kind: 'overlay', session: 's_1', overlay: 'ov_a' };
    expect(closeTarget({ session: 's_1', overlay: running, viewer: true })).toEqual(overlay);
    expect(closeTarget({ session: 's_1', overlay: exited, viewer: false })).toEqual(overlay);
    expect(closeTarget({ session: 's_1', overlay: null, viewer: true })).toEqual({ kind: 'viewer', session: 's_1' });
    expect(closeTarget({ session: 's_1', overlay: null, viewer: false })).toEqual({ kind: 'session' });
    expect(closeTarget(null)).toEqual({ kind: 'session' });
  });
});

describe('dropTarget', () => {
  it('is the terminal on top while something reads it, never a covered one', () => {
    expect(dropTarget({ session: 's_1', overlay: null, viewer: false })).toBe('s_1');
    expect(dropTarget({ session: 's_1', overlay: null, viewer: true })).toBeNull();
    expect(dropTarget({ session: 's_1', overlay: running, viewer: true })).toBe('ov_a');
    expect(dropTarget({ session: 's_1', overlay: exited, viewer: false })).toBeNull();
  });
});
