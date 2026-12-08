// Bar items (`src/core/bar.ts`): checking and normalizing items from any program, and the text
// of a meter, a countdown and the whole line.
import { describe, expect, it } from 'vitest';
import { barItemText, barText, formatRemaining, meterText, parseBarItems } from '../../src/core/bar';
import { MindalError, type BarItem } from '../../src/core/types';

function problem(value: unknown): string {
  try {
    parseBarItems(value);
  } catch (error) {
    expect(error).toBeInstanceOf(MindalError);
    expect((error as MindalError).code).toBe('invalid_params');
    return (error as MindalError).message;
  }
  throw new Error('expected invalid_params');
}

describe('parseBarItems', () => {
  it('keeps valid items of every type as they are', () => {
    const items: BarItem[] = [
      { type: 'text', text: '  Max 5x ', color: 'blue', title: 'The plan' },
      { type: 'separator' },
      { type: 'meter', value: 0.25, width: 10, color: 'yellow', title: '5-hour limit' },
      { type: 'countdown', to: 1_800_000_000, done: 'reset', color: 'dim' },
      { type: 'text', text: '' },
    ];
    expect(parseBarItems(items)).toEqual(items);
    expect(parseBarItems([])).toEqual([]);
  });

  it('drops unknown keys and absent optional fields, also on separators', () => {
    expect(
      parseBarItems([
        { type: 'text', text: 'a', font: 'bold', color: null, title: undefined },
        { type: 'separator', color: 'red', title: 'x', text: 'y' },
        { type: 'meter', value: 1, width: null, glyphs: '#-' },
      ]),
    ).toEqual([{ type: 'text', text: 'a' }, { type: 'separator' }, { type: 'meter', value: 1 }]);
  });

  it('clamps a meter value to 0–1 and its width to 1–20, rounded', () => {
    expect(parseBarItems([{ type: 'meter', value: 1.7 }, { type: 'meter', value: -3 }])).toEqual([
      { type: 'meter', value: 1 },
      { type: 'meter', value: 0 },
    ]);
    expect(parseBarItems([{ type: 'meter', value: 0.5, width: 0 }, { type: 'meter', value: 0.5, width: 99 }, { type: 'meter', value: 0.5, width: 4.6 }]).map((i) => (i as { width: number }).width)).toEqual([1, 20, 5]);
  });

  it('removes C0 and C1 control characters from text, titles and done', () => {
    const [text, countdown] = parseBarItems([
      { type: 'text', text: 'a\x1b]52;c;aGk=\x07b\r\n\tc\x9bd', title: 'x\ny' },
      { type: 'countdown', to: 1, done: 'o\x00k' },
    ]);
    expect(text).toEqual({ type: 'text', text: 'a]52;c;aGk=bcd', title: 'xy' });
    expect(countdown).toEqual({ type: 'countdown', to: 1, done: 'ok' });
  });

  it('rejects what is not a list of items, naming the item and the problem', () => {
    expect(problem(undefined)).toBe('items must be an array');
    expect(problem({ type: 'text', text: 'a' })).toBe('items must be an array');
    expect(problem(Array.from({ length: 33 }, () => ({ type: 'separator' })))).toBe('items: at most 32 (got 33)');
    expect(parseBarItems(Array.from({ length: 32 }, () => ({ type: 'separator' })))).toHaveLength(32);
    expect(problem([{ type: 'separator' }, 'text'])).toBe('items[1]: must be an object');
    expect(problem([{ type: 'image' }])).toBe('items[0]: type must be one of: text, meter, countdown, separator');
    expect(problem([{ text: 'a' }])).toMatch(/^items\[0\]: type must be/);
    expect(problem([{ type: 'text' }])).toBe('items[0]: text is required');
    expect(problem([{ type: 'text', text: 5 }])).toBe('items[0]: text must be a string');
    expect(problem([{ type: 'text', text: 'a', color: 'pink' }])).toBe('items[0]: color must be one of: default, dim, green, yellow, red, blue');
    expect(problem([{ type: 'text', text: 'a', title: 1 }])).toBe('items[0]: title must be a string');
    expect(problem([{ type: 'meter' }])).toBe('items[0]: value must be a number');
    expect(problem([{ type: 'meter', value: Number.NaN }])).toBe('items[0]: value must be a number');
    expect(problem([{ type: 'meter', value: 0.5, width: '6' }])).toBe('items[0]: width must be a number');
    expect(problem([{ type: 'countdown', to: '1' }])).toBe('items[0]: to must be a number');
    expect(problem([{ type: 'countdown', to: Number.POSITIVE_INFINITY }])).toBe('items[0]: to must be a number');
  });

  it('caps text at 200 characters and titles at 500', () => {
    expect(parseBarItems([{ type: 'text', text: 'é'.repeat(200), title: 't'.repeat(500) }])).toHaveLength(1);
    // Control characters do not count: they are removed first.
    expect(parseBarItems([{ type: 'text', text: `${'a'.repeat(200)}\x1b` }])).toHaveLength(1);
    expect(problem([{ type: 'text', text: 'a'.repeat(201) }])).toBe('items[0]: text is longer than 200 characters');
    expect(problem([{ type: 'text', text: 'a', title: 'a'.repeat(501) }])).toBe('items[0]: title is longer than 500 characters');
    expect(problem([{ type: 'countdown', to: 1, done: 'a'.repeat(201) }])).toBe('items[0]: done is longer than 200 characters');
    // A huge string fails on its length alone; two-unit characters count once.
    expect(problem([{ type: 'text', text: 'a'.repeat(1_000_000) }])).toBe('items[0]: text is longer than 200 characters');
    expect(parseBarItems([{ type: 'text', text: '😀'.repeat(200) }])).toHaveLength(1);
    expect(problem([{ type: 'text', text: '😀'.repeat(201) }])).toBe('items[0]: text is longer than 200 characters');
  });
});

describe('meterText', () => {
  it('fills ▰ for the part and ▱ for the rest, 6 cells by default', () => {
    expect(meterText(1)).toBe('▰▰▰▰▰▰');
    expect(meterText(0)).toBe('▱▱▱▱▱▱');
    expect(meterText(0.5)).toBe('▰▰▰▱▱▱');
    expect(meterText(0.75, 4)).toBe('▰▰▰▱');
    expect(meterText(0.5, 1)).toBe('▰');
  });

  it('shows at least one ▰ for anything above 0, and stays within the width', () => {
    expect(meterText(0.01)).toBe('▰▱▱▱▱▱');
    expect(meterText(0.99, 20)).toBe('▰'.repeat(20));
    expect(meterText(2, 3)).toBe('▰▰▰');
    expect(meterText(-1, 3)).toBe('▱▱▱');
  });
});

describe('formatRemaining', () => {
  it('gives the two largest units, counting from the largest that is not zero', () => {
    expect(formatRemaining(4 * 86_400 + 3 * 3600 + 59 * 60)).toBe('4d 3h');
    expect(formatRemaining(86_400)).toBe('1d 0h');
    expect(formatRemaining(2 * 3600 + 15 * 60 + 59)).toBe('2h 15m');
    expect(formatRemaining(3600)).toBe('1h 0m');
    expect(formatRemaining(15 * 60 + 30.9)).toBe('15m 30s');
    expect(formatRemaining(45)).toBe('45s');
    expect(formatRemaining(0)).toBe('0s');
    expect(formatRemaining(-5)).toBe('0s');
  });
});

describe('barItemText and barText', () => {
  const now = 1_800_000_000;

  it('gives each item its text at a time', () => {
    expect(barItemText({ type: 'text', text: ' a  b ' }, now)).toBe(' a  b ');
    expect(barItemText({ type: 'separator' }, now)).toBe('│');
    expect(barItemText({ type: 'meter', value: 0.5 }, now)).toBe('▰▰▰▱▱▱');
    expect(barItemText({ type: 'meter', value: 0.5, width: 2 }, now)).toBe('▰▱');
    expect(barItemText({ type: 'countdown', to: now + 2 * 3600 + 15 * 60 }, now)).toBe('2h 15m');
    expect(barItemText({ type: 'countdown', to: now }, now)).toBe('—');
    expect(barItemText({ type: 'countdown', to: now - 10, done: 'reset' }, now)).toBe('reset');
  });

  it('puts the items back to back', () => {
    const items: BarItem[] = [
      { type: 'text', text: 'Max 5x ' },
      { type: 'separator' },
      { type: 'text', text: ' 5h ' },
      { type: 'meter', value: 0.6 },
      { type: 'text', text: ' ' },
      { type: 'countdown', to: now + 3 * 86_400 + 4 * 3600 },
    ];
    expect(barText(items, now)).toBe('Max 5x │ 5h ▰▰▰▰▱▱ 3d 4h');
    expect(barText([], now)).toBe('');
  });
});
