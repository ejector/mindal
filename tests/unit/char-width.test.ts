// The width provider in a headless xterm.js, without libghostty-vt: tests/integration/char-width.test.ts
// compares it with the library.
import * as headlessModule from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import { useCharWidths } from '../../src/core/char-width';

type HeadlessExports = typeof import('@xterm/headless');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;

async function screen(output: string, cols = 20) {
  const terminal = new Terminal({ cols, rows: 6, allowProposedApi: true });
  useCharWidths(terminal);
  await new Promise<void>((resolve) => terminal.write(output, resolve));
  const buffer = terminal.buffer.active;
  const cell = (column: number, row = 0) => buffer.getLine(row)!.getCell(column)!;
  return { terminal, buffer, cell };
}

describe('useCharWidths', () => {
  it.each(['😀', '🇺🇦', '1️⃣', '❤️', '👍🏽', '☝🏿', '👨‍👩‍👧‍👦', '語'])('gives %s one cell of 2 columns', async (text) => {
    const { buffer, cell } = await screen(`${text}|`);
    expect([cell(0).getChars(), cell(0).getWidth(), cell(1).getWidth(), cell(2).getChars()]).toEqual([text, 2, 0, '|']);
    expect(buffer.cursorX).toBe(3);
  });

  it.each(['a', '1', 'é', 'e\u0301', '❤', '⌚\ufe0e', '│'])('gives %s 1 column', async (text) => {
    const { buffer, cell } = await screen(`${text}|`);
    expect([cell(0).getChars(), cell(0).getWidth(), cell(1).getChars()]).toEqual([text, 1, '|']);
    expect(buffer.cursorX).toBe(2);
  });

  it('moves a character that becomes wide in the last column to the next row', async () => {
    const { buffer, cell } = await screen('abcd1️⃣|', 5);
    expect([cell(4).getChars(), cell(0, 1).getChars(), cell(2, 1).getChars()]).toEqual(['', '1️⃣', '|']);
    expect(buffer.getLine(1)!.isWrapped).toBe(true);
  });

  it('takes a byte order mark at the start of a row for nothing', async () => {
    const { buffer, cell } = await screen('\ufeffab');
    expect([cell(0).getChars(), buffer.cursorX]).toEqual(['a', 2]);
  });

  it('keeps the characters of every cell when lines wrap again', async () => {
    const text = '🇺🇦1️⃣👨‍👩‍👧.'.repeat(30);
    const { terminal, buffer } = await screen(`${text}\r\n`, 100);
    terminal.resize(70, 6);
    const rows = Array.from({ length: buffer.length }, (_, y) => buffer.getLine(y)!.translateToString(true));
    expect(rows.join('')).toBe(text);
  });
});
