// Bar items (`src/core/bar.ts`): checking and normalizing items from any program, and the text
// of a meter, a countdown and the whole line.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { barItemText, barShown, barText, countdownTarget, DEFAULT_METER_STYLE, formatRemaining, itemVisible, meterText, nextBarChange, parseBarItems, timeTarget, timeText } from '../../src/core/bar';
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
      { type: 'spacer' },
    ];
    expect(parseBarItems(items)).toEqual(items);
    expect(parseBarItems([])).toEqual([]);
  });

  it('drops unknown keys and absent optional fields, also on separators and spacers', () => {
    expect(
      parseBarItems([
        { type: 'text', text: 'a', font: 'bold', color: null, title: undefined },
        { type: 'separator', color: 'red', title: 'x', text: 'y' },
        { type: 'meter', value: 1, width: null, glyphs: '#-' },
        { type: 'spacer', color: 'blue', title: 'x', from: 1, until: 2, width: 40 },
      ]),
    ).toEqual([{ type: 'text', text: 'a' }, { type: 'separator' }, { type: 'meter', value: 1 }, { type: 'spacer' }]);
  });

  it('clamps a meter value to 0–1 and its width to 1–20, rounded', () => {
    expect(parseBarItems([{ type: 'meter', value: 1.7 }, { type: 'meter', value: -3 }])).toEqual([
      { type: 'meter', value: 1 },
      { type: 'meter', value: 0 },
    ]);
    expect(parseBarItems([{ type: 'meter', value: 0.5, width: 0 }, { type: 'meter', value: 0.5, width: 99 }, { type: 'meter', value: 0.5, width: 4.6 }]).map((i) => (i as { width: number }).width)).toEqual([1, 20, 5]);
  });

  it("keeps a meter's style when given, leaves it out when absent or unknown", () => {
    expect(
      parseBarItems([
        { type: 'meter', value: 0.4, style: 'text' },
        { type: 'meter', value: 0.4, width: 10, style: 'graphic', color: 'yellow' },
        { type: 'meter', value: 0.4 },
        { type: 'meter', value: 0.4, style: null },
        { type: 'text', text: 'a', style: 'graphic' },
        // An unknown style (a newer program's, or a mistake) is dropped: the meter is text.
        { type: 'meter', value: 0.4, style: 'round' },
        { type: 'meter', value: 0.4, style: 'Graphic' },
        { type: 'meter', value: 0.4, style: 1 },
      ]),
    ).toEqual([
      { type: 'meter', value: 0.4, style: 'text' },
      { type: 'meter', value: 0.4, width: 10, style: 'graphic', color: 'yellow' },
      { type: 'meter', value: 0.4 },
      { type: 'meter', value: 0.4 },
      { type: 'text', text: 'a' },
      { type: 'meter', value: 0.4 },
      { type: 'meter', value: 0.4 },
      { type: 'meter', value: 0.4 },
    ]);
    expect(DEFAULT_METER_STYLE).toBe('text');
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
    expect(problem(Array.from({ length: 65 }, () => ({ type: 'separator' })))).toBe('items: at most 64 (got 65)');
    expect(parseBarItems(Array.from({ length: 64 }, () => ({ type: 'separator' })))).toHaveLength(64);
    expect(problem([{ type: 'separator' }, 'text'])).toBe('items[1]: must be an object');
    expect(problem([{ type: 'image' }])).toBe('items[0]: type must be one of: text, meter, countdown, time, separator, spacer');
    expect(problem([{ text: 'a' }])).toMatch(/^items\[0\]: type must be/);
    expect(problem([{ type: 'text' }])).toBe('items[0]: text is required');
    expect(problem([{ type: 'text', text: 5 }])).toBe('items[0]: text must be a string');
    expect(problem([{ type: 'text', text: 'a', color: 'pink' }])).toBe(
      'items[0]: color must be one of: default, dim, green, yellow, red, blue, or a hex colour #rgb or #rrggbb',
    );
    expect(problem([{ type: 'text', text: 'a', title: 1 }])).toBe('items[0]: title must be a string');
    expect(problem([{ type: 'meter' }])).toBe('items[0]: value must be a number');
    expect(problem([{ type: 'meter', value: Number.NaN }])).toBe('items[0]: value must be a number');
    expect(problem([{ type: 'meter', value: 0.5, width: '6' }])).toBe('items[0]: width must be a number');
    expect(problem([{ type: 'countdown', to: '1' }])).toBe('items[0]: to must be a number');
    expect(problem([{ type: 'countdown', to: Number.POSITIVE_INFINITY }])).toBe('items[0]: to must be a number');
    expect(problem([{ type: 'countdown', to: 1, repeat: '60' }])).toBe('items[0]: repeat must be a number');
    expect(problem([{ type: 'text', text: 'a', from: '1' }])).toBe('items[0]: from must be a number');
    expect(problem([{ type: 'meter', value: 1, until: Number.NaN }])).toBe('items[0]: until must be a number');
    expect(problem([{ type: 'time' }])).toBe('items[0]: at must be a number');
    expect(problem([{ type: 'time', at: 1, day: 'always' }])).toBe('items[0]: day must be one of: auto, never');
    expect(problem([{ type: 'time', at: 1, repeat: Number.POSITIVE_INFINITY }])).toBe('items[0]: repeat must be a number');
  });

  it('takes times only within what a Date holds (±8.64e12 s)', () => {
    expect(problem([{ type: 'time', at: 1e13 }])).toBe('items[0]: at must be a Unix time in seconds');
    expect(problem([{ type: 'countdown', to: -8.64e12 - 1 }])).toBe('items[0]: to must be a Unix time in seconds');
    expect(problem([{ type: 'text', text: 'a', from: 9e12 }])).toBe('items[0]: from must be a Unix time in seconds');
    expect(problem([{ type: 'meter', value: 1, until: -9e12 }])).toBe('items[0]: until must be a Unix time in seconds');
    expect(parseBarItems([{ type: 'time', at: 8.64e12, from: -8.64e12 }])).toEqual([{ type: 'time', at: 8.64e12, from: -8.64e12 }]);
  });

  it('takes hex colours #rgb and #rrggbb, stored lower-case', () => {
    expect(parseBarItems([{ type: 'text', text: 'a', color: '#FF8800' }, { type: 'meter', value: 1, color: '#888' }])).toEqual([
      { type: 'text', text: 'a', color: '#ff8800' },
      { type: 'meter', value: 1, color: '#888' },
    ]);
    for (const color of ['#zz', '#zzz', '#12345', '#1234567', 'ff8800', '#', 'Red']) {
      expect(problem([{ type: 'text', text: 'a', color }])).toMatch(/^items\[0\]: color must be one of: .*, or a hex colour #rgb or #rrggbb$/);
    }
  });

  it('keeps from and until on drawn items, and repeat on countdowns and times, rounded and clamped', () => {
    expect(
      parseBarItems([
        { type: 'text', text: 'a', from: 10, until: 20.5 },
        { type: 'meter', value: 0, from: 30 },
        { type: 'countdown', to: 100, repeat: 18_000.4, until: 50 },
        { type: 'separator', from: 1, until: 2 },
        { type: 'text', text: 'never', from: 20, until: 10 },
      ]),
    ).toEqual([
      { type: 'text', text: 'a', from: 10, until: 20.5 },
      { type: 'meter', value: 0, from: 30 },
      { type: 'countdown', to: 100, repeat: 18_000, until: 50 },
      { type: 'separator' },
      { type: 'text', text: 'never', from: 20, until: 10 },
    ]);
    const repeats = parseBarItems([
      { type: 'countdown', to: 1, repeat: 5 },
      { type: 'countdown', to: 1, repeat: 1e12 },
      { type: 'time', at: 1, repeat: -1 },
      { type: 'time', at: 1, repeat: null },
    ]);
    expect(repeats.map((item) => (item as { repeat?: number }).repeat)).toEqual([60, 31_536_000, 60, undefined]);
  });

  it('takes time items', () => {
    expect(
      parseBarItems([
        { type: 'time', at: 1_800_000_000 },
        { type: 'time', at: 1_800_000_000, day: 'never', repeat: 18_000, color: 'dim', title: 'reset', from: 1, until: 2, extra: true },
        { type: 'time', at: 1, day: 'auto' },
      ]),
    ).toEqual([
      { type: 'time', at: 1_800_000_000 },
      { type: 'time', at: 1_800_000_000, day: 'never', repeat: 18_000, color: 'dim', title: 'reset', from: 1, until: 2 },
      { type: 'time', at: 1, day: 'auto' },
    ]);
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
  it('gives whole minutes as the two largest units, counting from the largest that is not zero', () => {
    expect(formatRemaining(4 * 86_400 + 3 * 3600 + 59 * 60)).toBe('4d 3h');
    expect(formatRemaining(86_400 + 4 * 3600)).toBe('1d 4h');
    expect(formatRemaining(86_400)).toBe('1d 0h');
    expect(formatRemaining(2 * 3600 + 15 * 60 + 59)).toBe('2h 15m');
    expect(formatRemaining(3600)).toBe('1h 0m');
    expect(formatRemaining(15 * 60 + 30.9)).toBe('15m');
    expect(formatRemaining(60)).toBe('1m');
    expect(formatRemaining(59.9)).toBe('0m');
    expect(formatRemaining(45)).toBe('0m');
    expect(formatRemaining(0)).toBe('0m');
    expect(formatRemaining(-5)).toBe('0m');
  });
});

describe('barItemText and barText', () => {
  const now = 1_800_000_000;

  it('gives each item its text at a time', () => {
    expect(barItemText({ type: 'text', text: ' a  b ' }, now)).toBe(' a  b ');
    expect(barItemText({ type: 'separator' }, now)).toBe('│');
    expect(barItemText({ type: 'spacer' }, now)).toBe('');
    expect(barItemText({ type: 'meter', value: 0.5 }, now)).toBe('▰▰▰▱▱▱');
    expect(barItemText({ type: 'meter', value: 0.5, width: 2 }, now)).toBe('▰▱');
    expect(barItemText({ type: 'meter', value: 0.5, style: 'graphic' }, now)).toBe('▰▰▰▱▱▱');
    expect(barItemText({ type: 'meter', value: 0.5, style: 'text' }, now)).toBe('▰▰▰▱▱▱');
    expect(barItemText({ type: 'countdown', to: now + 2 * 3600 + 15 * 60 }, now)).toBe('2h 15m');
    expect(barItemText({ type: 'countdown', to: now }, now)).toBe('—');
    expect(barItemText({ type: 'countdown', to: now - 10, done: 'reset' }, now)).toBe('reset');
    expect(barItemText({ type: 'countdown', to: now + 30 }, now)).toBe('0m');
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
    expect(barText([{ type: 'meter', value: 0.42, width: 10, style: 'graphic' }, { type: 'text', text: ' 42%' }], now)).toBe('▰▰▰▰▱▱▱▱▱▱ 42%');
  });
});

describe('itemVisible', () => {
  const now = 1_800_000_000;

  it('shows an item from `from` until just before `until`; a separator and a spacer always', () => {
    expect(itemVisible({ type: 'text', text: 'a' }, now)).toBe(true);
    expect(itemVisible({ type: 'text', text: 'a', from: now }, now)).toBe(true);
    expect(itemVisible({ type: 'text', text: 'a', from: now + 1 }, now)).toBe(false);
    expect(itemVisible({ type: 'meter', value: 1, until: now + 1 }, now)).toBe(true);
    expect(itemVisible({ type: 'meter', value: 1, until: now }, now)).toBe(false);
    expect(itemVisible({ type: 'countdown', to: now, from: now - 10, until: now + 10 }, now)).toBe(true);
    expect(itemVisible({ type: 'text', text: 'a', from: now + 10, until: now - 10 }, now)).toBe(false);
    expect(itemVisible({ type: 'separator' }, now)).toBe(true);
    expect(itemVisible({ type: 'spacer' }, now)).toBe(true);
  });
});

describe('barShown', () => {
  const now = 1_800_000_000;

  it('is true while some item other than a separator or a spacer is shown', () => {
    expect(barShown([], now)).toBe(false);
    expect(barShown([{ type: 'separator' }], now)).toBe(false);
    expect(barShown([{ type: 'spacer' }], now)).toBe(false);
    expect(barShown([{ type: 'spacer' }, { type: 'separator' }, { type: 'spacer' }], now)).toBe(false);
    expect(barShown([{ type: 'spacer' }, { type: 'text', text: 'a', until: now }, { type: 'spacer' }], now)).toBe(false);
    expect(barShown([{ type: 'spacer' }, { type: 'text', text: 'a' }], now)).toBe(true);
    expect(barShown([{ type: 'meter', value: 0.5, until: now }, { type: 'separator' }], now)).toBe(false);
    expect(barShown([{ type: 'text', text: 'a', from: now + 1 }], now)).toBe(false);
    expect(barShown([{ type: 'text', text: 'a', from: now }, { type: 'separator' }], now)).toBe(true);
    expect(barShown([{ type: 'text', text: '' }], now)).toBe(true);
  });
});

describe('countdownTarget and timeTarget', () => {
  const to = 1_800_000_000;
  const repeat = 18_000;

  it('give `to`/`at` without repeat, and the next `to + k·repeat` once it is reached', () => {
    expect(countdownTarget({ type: 'countdown', to }, to + 100)).toBe(to);
    expect(countdownTarget({ type: 'countdown', to, repeat }, to - 1)).toBe(to);
    expect(countdownTarget({ type: 'countdown', to, repeat }, to)).toBe(to + repeat);
    expect(countdownTarget({ type: 'countdown', to, repeat }, to + 600)).toBe(to + repeat);
    expect(countdownTarget({ type: 'countdown', to, repeat }, to + repeat)).toBe(to + 2 * repeat);
    expect(countdownTarget({ type: 'countdown', to, repeat }, to + 3 * repeat + 1)).toBe(to + 4 * repeat);
    expect(timeTarget({ type: 'time', at: to }, to + 100)).toBe(to);
    expect(timeTarget({ type: 'time', at: to, repeat }, to + 100)).toBe(to + repeat);
  });

  it('let a repeating countdown start again from its full length and never show done', () => {
    const item: BarItem = { type: 'countdown', to, repeat, done: 'done' };
    expect(barItemText(item, to - 60)).toBe('1m');
    expect(barItemText(item, to)).toBe('5h 0m');
    expect(barItemText(item, to + 600)).toBe('4h 50m');
    expect(barItemText({ type: 'countdown', to, done: 'done' }, to)).toBe('done');
  });
});

describe('time items, in a fixed time zone', () => {
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });
  /** Unix seconds of a local time (Asia/Tokyo). 2027-01-15 is a Friday. */
  const local = (day: number, hours: number, minutes = 0): number => new Date(2027, 0, day, hours, minutes).getTime() / 1000;

  it('timeText: HH:MM today, Ddd HH:MM another day unless day is never, 24-hour', () => {
    const now = local(15, 9, 5);
    expect(timeText(local(15, 18, 40), 'auto', now)).toBe('18:40');
    expect(timeText(local(15, 7, 3), 'auto', now)).toBe('07:03');
    expect(timeText(local(16, 0, 10), 'auto', now)).toBe('Sat 00:10');
    expect(timeText(local(22, 18, 40), 'auto', now)).toBe('Fri 18:40');
    expect(timeText(local(14, 23, 59), 'auto', now)).toBe('Thu 23:59');
    expect(timeText(local(16, 0, 10), 'never', now)).toBe('00:10');
    // Seconds do not round the minute up.
    expect(timeText(local(15, 18, 40) + 59, 'auto', now)).toBe('18:40');
    // Midnight starts a new day.
    expect(timeText(local(16, 18, 40), 'auto', local(16, 0))).toBe('18:40');
    expect(timeText(local(16, 18, 40), 'auto', local(16, 0) - 1)).toBe('Sat 18:40');
  });

  it('barItemText draws a time item, rolling over with repeat', () => {
    const now = local(15, 9);
    expect(barItemText({ type: 'time', at: local(15, 18, 40) }, now)).toBe('18:40');
    expect(barItemText({ type: 'time', at: local(17, 18, 40) }, now)).toBe('Sun 18:40');
    expect(barItemText({ type: 'time', at: local(17, 18, 40), day: 'never' }, now)).toBe('18:40');
    // Without repeat a passed time stays; with it the next one is shown.
    expect(barItemText({ type: 'time', at: local(15, 8, 40) }, now)).toBe('08:40');
    expect(barItemText({ type: 'time', at: local(15, 8, 40), repeat: 5 * 3600 }, now)).toBe('13:40');
    expect(barItemText({ type: 'time', at: local(15, 8, 40), repeat: 7 * 86_400 }, now)).toBe('Fri 08:40');
  });

  it('nextBarChange: the next local midnight while an auto time item is shown', () => {
    const now = local(15, 9);
    expect(nextBarChange([{ type: 'time', at: local(22, 18, 40) }], now)).toBe(local(16, 0));
    expect(nextBarChange([{ type: 'time', at: local(22, 18, 40), day: 'auto' }], now)).toBe(local(16, 0));
    expect(nextBarChange([{ type: 'time', at: local(22, 18, 40), day: 'never' }], now)).toBeUndefined();
    // A hidden one waits for its `from`.
    expect(nextBarChange([{ type: 'time', at: local(22, 18, 40), from: local(17, 0) }], now)).toBe(local(17, 0));
  });
});

describe('barText', () => {
  const now = 1_800_000_000;

  it('leaves out the items not shown at the time', () => {
    const items: BarItem[] = [
      { type: 'text', text: '5h ' },
      { type: 'meter', value: 0.5, width: 4, until: now + 60 },
      { type: 'meter', value: 0, width: 4, from: now + 60 },
      { type: 'separator' },
      { type: 'countdown', to: now + 60, until: now + 60 },
      { type: 'countdown', to: now + 60 + 18_000, repeat: 18_000, from: now + 60 },
    ];
    expect(barText(items, now)).toBe('5h ▰▰▱▱│1m');
    expect(barText(items, now + 60)).toBe('5h ▱▱▱▱│5h 0m');
    expect(barText(items, now + 660)).toBe('5h ▱▱▱▱│4h 50m');
  });

  it('prints a run of spacers between two drawn items as two spaces, and nothing at the ends', () => {
    const a: BarItem = { type: 'text', text: 'a' };
    const b: BarItem = { type: 'text', text: 'b' };
    const spacer: BarItem = { type: 'spacer' };
    expect(barText([a, spacer, b], now)).toBe('a  b');
    expect(barText([a, spacer, spacer, spacer, b], now)).toBe('a  b');
    expect(barText([a, spacer, b, spacer, { type: 'separator' }], now)).toBe('a  b  │');
    expect(barText([spacer, a, spacer], now)).toBe('a');
    expect(barText([spacer, spacer, a, b, spacer, spacer], now)).toBe('ab');
    expect(barText([spacer], now)).toBe('');
    expect(barText([spacer, spacer], now)).toBe('');
  });

  it('counts only the shown items around a spacer', () => {
    const spacer: BarItem = { type: 'spacer' };
    const items: BarItem[] = [
      { type: 'text', text: 'early', until: now },
      spacer,
      { type: 'text', text: 'mid' },
      spacer,
      { type: 'text', text: 'late', from: now + 60 },
    ];
    expect(barText(items, now)).toBe('mid');
    expect(barText(items, now - 1)).toBe('early  mid');
    expect(barText(items, now + 60)).toBe('mid  late');
    // A hidden item between two spacers leaves one run.
    expect(barText([{ type: 'text', text: 'a' }, spacer, { type: 'text', text: 'x', until: now }, spacer, { type: 'text', text: 'b' }], now)).toBe(
      'a  b',
    );
  });
});

describe('nextBarChange', () => {
  const now = 1_800_000_000;

  it('is undefined when nothing will change', () => {
    expect(nextBarChange([], now)).toBeUndefined();
    expect(nextBarChange([{ type: 'text', text: 'a' }, { type: 'separator' }, { type: 'meter', value: 1 }], now)).toBeUndefined();
    expect(nextBarChange([{ type: 'spacer' }, { type: 'text', text: 'a' }, { type: 'spacer' }], now)).toBeUndefined();
    // A countdown that is done, a passed time without repeat, bounds already passed.
    expect(nextBarChange([{ type: 'countdown', to: now }], now)).toBeUndefined();
    expect(nextBarChange([{ type: 'time', at: now - 10, day: 'never' }], now)).toBeUndefined();
    expect(nextBarChange([{ type: 'text', text: 'a', from: now - 10, until: now - 5 }], now)).toBeUndefined();
  });

  it("gives a shown countdown's next whole minute left, then its target", () => {
    // 2h 15m 30s left: 2h 15m until 30 s from now.
    expect(nextBarChange([{ type: 'countdown', to: now + 2 * 3600 + 15 * 60 + 30 }], now)).toBe(now + 30);
    // Exactly 15m left: the next moment shows 14m.
    expect(nextBarChange([{ type: 'countdown', to: now + 15 * 60 }], now)).toBe(now);
    expect(nextBarChange([{ type: 'countdown', to: now + 15 * 60 }], now + 0.01)).toBe(now + 60);
    expect(nextBarChange([{ type: 'countdown', to: now + 45 }], now)).toBe(now + 45);
    // A repeating countdown at its target counts again from the next one.
    expect(nextBarChange([{ type: 'countdown', to: now - 30, repeat: 3600 }], now)).toBe(now + 30);
    // A countdown not shown does not count.
    expect(nextBarChange([{ type: 'countdown', to: now + 45, until: now }], now)).toBeUndefined();
  });

  it("gives an item's from or until still ahead, and a repeating time item's rollover", () => {
    expect(nextBarChange([{ type: 'text', text: 'a', from: now + 100 }], now)).toBe(now + 100);
    expect(nextBarChange([{ type: 'text', text: 'a', until: now + 200 }], now)).toBe(now + 200);
    expect(nextBarChange([{ type: 'meter', value: 1, from: now + 300, until: now + 100 }], now)).toBe(now + 100);
    expect(nextBarChange([{ type: 'time', at: now + 500, day: 'never', repeat: 3600 }], now)).toBe(now + 500);
    expect(nextBarChange([{ type: 'time', at: now - 100, day: 'never', repeat: 3600 }], now)).toBe(now + 3500);
  });

  it('gives the earliest of all', () => {
    const items: BarItem[] = [
      { type: 'countdown', to: now + 3 * 86_400 + 30 },
      { type: 'text', text: 'a', from: now + 20 },
      { type: 'separator' },
      { type: 'spacer' },
      { type: 'time', at: now + 10, day: 'never', repeat: 60 },
    ];
    expect(nextBarChange(items, now)).toBe(now + 10);
  });
});
