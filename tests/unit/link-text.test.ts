// Over real xterm.js buffers (the headless build has the window's buffer API).
import * as headlessModule from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import { findLinkCandidates, MAX_LINK_TEXT } from '../../src/core/terminal-links';
import { linkText, type CellRange, type TextBuffer } from '../../src/renderer/link-text';

type HeadlessExports = typeof import('@xterm/headless');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;

async function buffer(output: string, cols: number, options: { rows?: number; scrollback?: number } = {}): Promise<TextBuffer> {
  const terminal = new Terminal({ cols, rows: options.rows ?? 10, scrollback: options.scrollback ?? 1000, allowProposedApi: true });
  await new Promise<void>((resolve) => terminal.write(output, resolve));
  return terminal.buffer.active;
}

const range = (x1: number, y1: number, x2: number, y2: number): CellRange => ({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 } });

/** The cells of `part` in the text of row `y`. */
function cellsOf(read: ReturnType<typeof linkText>, part: string): CellRange | null {
  const start = read!.text.indexOf(part);
  expect(start).toBeGreaterThanOrEqual(0);
  return read!.cells(start, start + part.length);
}

describe('linkText', () => {
  it('one row: offsets are cells', async () => {
    const read = linkText(await buffer('see src/a.ts:4 now', 40), 0, 40);
    expect(read!.text.trimEnd()).toBe('see src/a.ts:4 now');
    expect(cellsOf(read, 'src/a.ts:4')).toEqual(range(5, 1, 14, 1));
  });

  it('joins soft-wrapped rows, the same from each of them', async () => {
    const rows = await buffer('first\r\nsee src/long/name.ts:42 now\r\nlast', 10);
    for (const y of [1, 2, 3]) {
      const read = linkText(rows, y, 10)!;
      expect(read.text.trimEnd()).toBe('see src/long/name.ts:42 now');
      expect(read.row).toEqual({ start: (y - 1) * 10, end: y * 10 });
      expect(cellsOf(read, 'src/long/name.ts:42')).toEqual(range(5, 2, 3, 4));
    }
    expect(linkText(rows, 0, 10)!.text.trimEnd()).toBe('first');
    expect(linkText(rows, 4, 10)!.text.trimEnd()).toBe('last');
  });

  it('the key tells every change of the rows a line is wrapped over, and nothing else', async () => {
    const terminal = new Terminal({ cols: 10, rows: 6, scrollback: 2, allowProposedApi: true });
    const write = (output: string): Promise<void> => new Promise((resolve) => terminal.write(output, resolve));
    const key = (y: number): string => linkText(terminal.buffer.active, y, 10)!.key;
    await write('above\r\n0123456789abcdefghijKLM\r\nbelow\x1b[3;1H'); // rows 1 to 3, the cursor on row 2
    const first = [1, 2, 3].map(key);
    expect(new Set(first).size).toBe(3);
    const steps: [string, string, boolean][] = [
      ['the row after is erased from its start (no longer wrapped)', '\x1b[K', true],
      ['text there is a line of its own', 'other\x1b[3;1H', false],
      ['the line printed again', '\x1b[2;1H0123456789abcdefghijKLM\x1b[3;1H', true],
      ['the same text once more', '\x1b[2;1H0123456789abcdefghijKLM\x1b[3;1H', false],
      ['the row after blanked, still wrapped', '\x1b[10X', true],
      ['text there again', 'other\x1b[3;1H', true],
      ['the last row', '\x1b[4;1HX', true],
      ['the row itself', '\x1b[2;3HX', true],
      ['the row above the line', '\x1b[1;1HX', false],
      ['the row below the line', '\x1b[5;1HX', false],
      ['colours only', '\x1b[2;1H\x1b[31m01X3456789\x1b[0m', false],
      ['scrolled', '\x1b[6;1H\n\n\n\n', true],
    ];
    let before = key(1);
    for (const [name, output, changes] of steps) {
      await write(output);
      const now = key(1);
      expect(now !== before, name).toBe(changes);
      before = now;
    }
  });

  it('a link that ends at the last cell of a row', async () => {
    const read = linkText(await buffer('ab src/a.t next', 10), 0, 10);
    expect(cellsOf(read, 'src/a.t')).toEqual(range(4, 1, 10, 1));
  });

  it('lines a program broke itself stay separate', async () => {
    const rows = await buffer('https://a.com/\r\nrest', 14);
    expect(linkText(rows, 0, 14)!.text).toBe('https://a.com/');
  });

  it('wide, combined and astral characters', async () => {
    const read = linkText(await buffer('日本 e\u0301/語.md 🎉 a.ts', 40), 0, 40);
    expect(read!.text.trimEnd()).toBe('日本 e\u0301/語.md 🎉 a.ts');
    expect(cellsOf(read, 'e\u0301/語.md')).toEqual(range(6, 1, 12, 1));
    expect(cellsOf(read, '語')).toEqual(range(8, 1, 9, 1));
    expect(cellsOf(read, 'a.ts')).toEqual(range(16, 1, 19, 1));
  });

  it('leaves out the blank cell before a wrapped wide character', async () => {
    // Nine cells taken: the wide character does not fit in the tenth.
    const read = linkText(await buffer('docs/file語.md', 10), 1, 10);
    expect(read!.text.trimEnd()).toBe('docs/file語.md');
    expect(cellsOf(read, 'docs/file語.md')).toEqual(range(1, 1, 5, 2));
  });

  it('no row, and offsets outside the text', async () => {
    const rows = await buffer('a.ts', 10, { rows: 2 });
    expect(linkText(rows, 99, 10)).toBeNull();
    const read = linkText(rows, 0, 10)!;
    expect(read.cells(0, 0)).toBeNull();
    expect(read.cells(-1, 2)).toBeNull();
    expect(read.cells(0, 11)).toBeNull();
  });

  it('keeps the text around the row of a very long line, and no link cut at its edge', async () => {
    const rows = await buffer('xxxx '.repeat(6000), 100);
    const read = linkText(rows, 150, 100)!;
    expect(read.text.length).toBeLessThanOrEqual(MAX_LINK_TEXT);
    expect(read.text.length).toBeGreaterThan(MAX_LINK_TEXT - 200);
    expect(read.row.start).toBeGreaterThan(3000);
    expect(read.text.length - read.row.end).toBeGreaterThan(3000);
    expect(read.cells(0, 4)).toBeNull();
    expect(read.cells(5, 9)).not.toBeNull();
    // The line's own ends are no cuts.
    expect(linkText(rows, 0, 100)!.cells(0, 4)).toEqual(range(1, 1, 4, 1));
  });

  it('no link that only punctuation separates from the cut', async () => {
    const url = 'https://a.com/x.html?q=1';
    // How far the URL reaches over the cut: after the `.` and the `?`, and inside its words.
    for (let over = 1; over < url.length; over++) {
      // The row asked for is the line's first, so the text is cut after whole rows only.
      const kept = Math.floor(MAX_LINK_TEXT / 100) * 100;
      const start = kept - (url.length - over);
      const after = linkText(await buffer(`${'x '.repeat(start / 2 + 1).slice(-start)}${url} ${'x '.repeat(200)}`, 100), 0, 100)!;
      expect(after.text).toHaveLength(kept);
      for (const link of findLinkCandidates(after.text.slice(start), { windows: false })) {
        expect(after.cells(start + link.start, start + link.end), after.text.slice(start)).toBeNull();
      }
      // The start of the line left the scrollback, up to `over` characters of the URL.
      const lead = (40 - over) % 40;
      const before = linkText(await buffer(`${'x '.repeat(20).slice(-lead)}${url} src/a.ts ${'x '.repeat(100)}`.slice(0, 160), 40, { rows: 2, scrollback: 1 }), 0, 40)!;
      expect(before.text).toHaveLength(120);
      const next = before.text.indexOf(' ');
      for (const link of findLinkCandidates(before.text.slice(0, next), { windows: false })) expect(before.cells(link.start, link.end)).toBeNull();
      expect(cellsOf(before, 'src/a.ts')).not.toBeNull();
    }
  });

  it('a line whose start the scrollback dropped', async () => {
    const rows = await buffer('xxxx '.repeat(20), 10, { rows: 2, scrollback: 3 });
    const read = linkText(rows, 1, 10)!;
    expect(read.text).toHaveLength(50);
    expect(read.cells(0, 4)).toBeNull();
    expect(read.cells(45, 49)).toEqual(range(6, 5, 9, 5));
    // The last row does not go on in the first one.
    expect(linkText(rows, 4, 10)!.text).toHaveLength(50);
    expect(linkText(rows, -1, 10)).toBeNull();
  });
});
