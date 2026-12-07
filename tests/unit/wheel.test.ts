import { describe, expect, it } from 'vitest';
import { DELTA_LINE, DELTA_PAGE, DELTA_PIXEL, WheelRows } from '../../src/renderer/wheel';

describe('WheelRows', () => {
  it('turns a trackpad gesture into one row per row height moved, carrying the rest', () => {
    const wheel = new WheelRows();
    // Rows of 16 px: small steps add up; nothing is lost or slowed down.
    const rows = [4, 4, 4, 4, 10, 30, 2].map((delta) => wheel.add(delta, DELTA_PIXEL, 16, 30));
    expect(rows).toEqual([0, 0, 0, 1, 0, 2, 0]);
    expect(rows.reduce((a, b) => a + b, 0)).toBe(Math.trunc(58 / 16));
  });

  it('sends several rows for one large event, up as negative', () => {
    const wheel = new WheelRows();
    expect(wheel.add(-100, DELTA_PIXEL, 16, 30)).toBe(-6);
    expect(wheel.add(3, DELTA_LINE, 16, 30)).toBe(3);
    expect(wheel.add(1, DELTA_PAGE, 16, 30)).toBe(30);
  });

  it('sends one step per 1 / scale rows', () => {
    const wheel = new WheelRows(0.5);
    expect([16, 16, 16, 80].map((delta) => wheel.add(delta, DELTA_PIXEL, 16, 30))).toEqual([0, 1, 0, 3]);
    expect(wheel.add(-3, DELTA_LINE, 16, 30)).toBe(-1);
  });

  it('drops what is left of one direction when the wheel turns back', () => {
    const wheel = new WheelRows();
    expect(wheel.add(15, DELTA_PIXEL, 16, 30)).toBe(0);
    expect(wheel.add(-10, DELTA_PIXEL, 16, 30)).toBe(0);
    expect(wheel.add(-6, DELTA_PIXEL, 16, 30)).toBe(-1);
  });

  it('sends nothing without a movement or a row height, and forgets the rest on reset', () => {
    const wheel = new WheelRows();
    expect(wheel.add(0, DELTA_PIXEL, 16, 30)).toBe(0);
    expect(wheel.add(40, DELTA_PIXEL, 0, 30)).toBe(0);
    expect(wheel.add(15, DELTA_PIXEL, 16, 30)).toBe(0);
    wheel.reset();
    expect(wheel.add(1, DELTA_PIXEL, 16, 30)).toBe(0);
  });
});
