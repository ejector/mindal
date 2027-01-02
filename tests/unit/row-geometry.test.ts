// Where a text page's rows lie: the scroll position, the rows to draw, a row in the middle of the
// view, room for what covers the top, the scaled scroll position of a text higher than an element
// may be, and the top that stays while such a text grows.
import { describe, expect, it } from 'vitest';
import { RowGeometry, ROWS_PADDING, ShownTop } from '../../src/viewer-page/row-geometry';

describe('RowGeometry', () => {
  it('scrolls pixel by pixel while the text fits an element', () => {
    const g = new RowGeometry(20, 1000, 400);
    expect(g.canvasHeight).toBe(20_000 + 2 * ROWS_PADDING);
    expect(g.maxTop).toBe(g.canvasHeight - 400);
    for (const scroll of [0, 1, 777, g.maxTop]) {
      expect(g.topAt(scroll)).toBe(scroll);
      expect(g.scrollAt(scroll)).toBe(scroll);
    }
    expect(g.scrollAt(-5)).toBe(0);
    expect(g.scrollAt(1e9)).toBe(g.maxTop);
  });

  it('draws the rows in view and a screen on each side', () => {
    const g = new RowGeometry(20, 1000, 400);
    expect(g.rowAt(0)).toBe(0);
    expect(g.rowAt(g.rowTop(500))).toBe(500);
    expect(g.rowAt(g.rowTop(500) - 1)).toBe(499);
    expect(g.rowAt(1e9)).toBe(999);
    expect(g.rowsAt(0)).toEqual({ from: 0, to: 40 });
    expect(g.rowsAt(g.rowTop(500))).toEqual({ from: 480, to: 541 });
    expect(g.rowsAt(g.maxTop)).toEqual({ from: 960, to: 1000 });
  });

  it('has a row in the middle, but for those at the ends', () => {
    const g = new RowGeometry(20, 1000, 400);
    expect(g.rowTop(500) - g.centred(500)).toBe(190);
    expect(g.centred(3)).toBe(0);
    expect(g.centred(999)).toBe(g.maxTop);
  });

  it('begins lower by what covers the top, and has a row in the middle of the rest', () => {
    const g = new RowGeometry(20, 1000, 400, 40);
    expect(g.rowTop(0)).toBe(40 + ROWS_PADDING);
    expect(g.canvasHeight).toBe(20_000 + 40 + 2 * ROWS_PADDING);
    expect(g.rowAt(g.rowTop(500))).toBe(500);
    expect(g.rowAt(0)).toBe(0);
    expect(g.rowTop(500) - g.centred(500)).toBe(40 + (360 - 20) / 2);
    expect(g.centred(0)).toBe(0);
    expect(g.isScaled).toBe(false);
  });

  it('has nothing to scroll or draw without rows', () => {
    const g = new RowGeometry(20, 0, 400);
    expect(g.maxTop).toBe(0);
    expect(g.rowsAt(0)).toEqual({ from: 0, to: 0 });
  });

  it('scales the scroll position past the highest element, both ends reached', () => {
    const g = new RowGeometry(20, 100_000, 400, 0, 500_000);
    expect([g.isScaled, g.canvasHeight]).toEqual([true, 500_000]);
    expect(g.topAt(0)).toBe(0);
    expect(g.topAt(500_000 - 400)).toBeCloseTo(g.maxTop, 5);
    expect(g.rowsAt(g.topAt(500_000 - 400)).to).toBe(100_000);
    for (const row of [0, 1, 50_000, 99_000]) expect(g.rowAt(g.topAt(g.scrollAt(g.rowTop(row))) + 0.01)).toBe(row);
  });
});

describe('ShownTop', () => {
  it.each([
    [4_000, 1],
    [50_000, 5],
    [400_000, 5],
  ])('keeps a scaled text still at row %i while %i rows at a time are appended', (row, rows) => {
    const shown = new ShownTop();
    let g = new RowGeometry(19, 1_200_000, 600);
    expect(g.isScaled).toBe(true);
    // As `RowView` scrolls: not for less than a pixel, and Chromium keeps half pixels.
    let scroll = 0;
    const goTo = (top: number): void => {
      const wanted = g.scrollAt(top);
      if (Math.abs(scroll - wanted) >= 1) scroll = Math.round(wanted * 2) / 2;
      shown.goneTo(g, top, scroll);
    };
    const top = g.rowTop(row) + 7;
    goTo(top);
    for (let i = 0; i < 600; i++) {
      const now = shown.at(g, scroll);
      g = new RowGeometry(19, g.rowCount + rows, 600);
      goTo(now);
    }
    expect(shown.at(g, scroll)).toBe(top);
    expect(Math.abs(g.topAt(scroll) - top)).toBeLessThan(2);
  });

  it('is the scroll position’s once the user scrolled, and always in a text that is not scaled', () => {
    const shown = new ShownTop();
    const scaled = new RowGeometry(20, 100_000, 400, 0, 500_000);
    expect(shown.at(scaled, 300)).toBe(scaled.topAt(300));
    shown.goneTo(scaled, 1201, 300);
    expect(shown.at(scaled, 300)).toBe(1201);
    expect(shown.at(scaled, 300.5)).toBe(scaled.topAt(300.5));
    shown.goneTo(scaled, 1e9, 499_600);
    expect(shown.at(scaled, 499_600)).toBe(scaled.maxTop);

    const whole = new RowGeometry(20, 1000, 400);
    shown.goneTo(whole, 300.4, 300.5);
    expect(shown.at(whole, 300.5)).toBe(300.5);
  });
});
