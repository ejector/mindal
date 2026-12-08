import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MIN_TERMINAL_WIDTH,
  SIDEBAR_BORDER,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  dragWidth,
  parseSavedWidth,
} from '../../src/renderer/sidebar-width';

describe('sidebar width constants', () => {
  it('match the layout', () => {
    expect(DEFAULT_SIDEBAR_WIDTH).toBe(240);
    expect(MIN_SIDEBAR_WIDTH).toBe(160);
    expect(MIN_TERMINAL_WIDTH).toBe(300);
    expect(SIDEBAR_BORDER).toBe(1);
    expect(SIDEBAR_WIDTH_KEY).toBe('mindal.sidebarWidth');
  });
});

describe('clampSidebarWidth', () => {
  it('keeps a width between the limits', () => {
    expect(clampSidebarWidth(240, 1200)).toBe(240);
    expect(clampSidebarWidth(500, 1200)).toBe(500);
  });

  it('never goes below the minimum', () => {
    expect(clampSidebarWidth(100, 1200)).toBe(160);
    expect(clampSidebarWidth(-50, 1200)).toBe(160);
  });

  it('leaves the terminal area 300 px next to the sidebar and its border', () => {
    expect(clampSidebarWidth(2000, 1200)).toBe(1200 - 300 - 1);
    expect(clampSidebarWidth(899, 1200)).toBe(899);
    expect(clampSidebarWidth(900, 1200)).toBe(899);
    // The smallest window (600 px) still allows wider than the default.
    expect(clampSidebarWidth(400, 600)).toBe(299);
  });

  it('lets the minimum win in a window too narrow for both', () => {
    expect(clampSidebarWidth(240, 400)).toBe(160);
    expect(clampSidebarWidth(240, 0)).toBe(160);
  });

  it('rounds to whole pixels', () => {
    expect(clampSidebarWidth(240.4, 1200)).toBe(240);
    expect(clampSidebarWidth(240.6, 1200)).toBe(241);
    // A fractional window keeps the terminal's 300 px: the maximum is rounded down.
    expect(clampSidebarWidth(2000, 1200.7)).toBe(899);
  });
});

describe('parseSavedWidth', () => {
  it('gives the default when nothing was saved', () => {
    expect(parseSavedWidth(null)).toBe(240);
    expect(parseSavedWidth('')).toBe(240);
    expect(parseSavedWidth('  ')).toBe(240);
  });

  it('gives the default for a value that is not a finite number', () => {
    expect(parseSavedWidth('wide')).toBe(240);
    expect(parseSavedWidth('300px')).toBe(240);
    expect(parseSavedWidth('NaN')).toBe(240);
    expect(parseSavedWidth('Infinity')).toBe(240);
  });

  it('reads a saved width', () => {
    expect(parseSavedWidth('320')).toBe(320);
    expect(parseSavedWidth('320.6')).toBe(321);
  });

  it('raises a value below the minimum to it', () => {
    expect(parseSavedWidth('100')).toBe(160);
    expect(parseSavedWidth('-20')).toBe(160);
    expect(parseSavedWidth('0')).toBe(160);
  });

  it('keeps a large value: the window width clamps it when shown', () => {
    expect(parseSavedWidth('5000')).toBe(5000);
  });
});

describe('dragWidth', () => {
  it('follows the pointer from the press', () => {
    expect(dragWidth(240, 241, 341, 1200)).toBe(340);
    expect(dragWidth(240, 241, 191, 1200)).toBe(190);
    expect(dragWidth(240, 241, 241, 1200)).toBe(240);
  });

  it('stops at the minimum when dragged far left', () => {
    expect(dragWidth(240, 241, 0, 1200)).toBe(160);
    expect(dragWidth(240, 241, -500, 1200)).toBe(160);
  });

  it('stops where the terminal keeps 300 px when dragged far right', () => {
    expect(dragWidth(240, 241, 1199, 1200)).toBe(899);
    expect(dragWidth(240, 241, 5000, 1200)).toBe(899);
  });
});
