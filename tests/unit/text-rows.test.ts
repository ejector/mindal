import { describe, expect, it } from 'vitest';
import { MAX_ROW_BYTES, TextRows } from '../../src/viewer-page/text-rows';

const encoder = new TextEncoder();

function rowsOf(text: string | Uint8Array, options: { wrap?: number; piece?: number } = {}): TextRows {
  const rows = new TextRows(options.wrap ?? null);
  const bytes = typeof text === 'string' ? encoder.encode(text) : text;
  const piece = options.piece ?? Math.max(1, bytes.length);
  for (let at = 0; at < bytes.length; at += piece) rows.append(bytes.subarray(at, at + piece));
  return rows;
}

function texts(rows: TextRows): string[] {
  return Array.from({ length: rows.length }, (_, row) => rows.text(row));
}

/** Every row as `line:column:text`. */
function dump(rows: TextRows): string[] {
  return texts(rows).map((text, row) => `${rows.lineOf(row)}:${rows.columnOf(row)}:${text}`);
}

describe('TextRows', () => {
  it('has a row for each line, with or without a line break at the end', () => {
    expect(dump(rowsOf('a\n\nb\n'))).toEqual(['0:0:a', '1:0:', '2:0:b']);
    expect(dump(rowsOf('a\nb'))).toEqual(['0:0:a', '1:0:b']);
    expect(rowsOf('a\nb').lastLineOpen).toBe(true);
    expect(rowsOf('a\nb\n').lastLineOpen).toBe(false);
  });

  it('is empty for an empty file', () => {
    const rows = rowsOf('');
    expect([rows.length, rows.lineCount, rows.byteLength, rows.firstLine, rows.nextLine]).toEqual([0, 0, 0, 0, 0]);
    expect(rows.all()).toBe('');
    expect(rows.rowOf(0, 0)).toEqual({ row: 0, offset: 0 });
    rows.setWrap(10);
    expect(rows.dropTo(0, 0)).toBe(0);
    rows.append(encoder.encode('a'));
    expect(texts(rows)).toEqual(['a']);
  });

  it('drops the \\r of a line break only', () => {
    const rows = rowsOf('a\r\nb\rc\r\n\r\nd\r');
    expect(texts(rows)).toEqual(['a', 'b\rc', '', 'd']);
    rows.append(encoder.encode('e'));
    expect(rows.text(3)).toBe('d\re');
  });

  it('gives the same rows whatever pieces the bytes come in', () => {
    const text = `héllo\r\nпривет мир\n日本語 😀 text\n\n${'длинная строка '.repeat(700)}\r\nend 😀`;
    for (const wrap of [undefined, 7]) {
      const whole = dump(rowsOf(text, { wrap }));
      for (const piece of [1, 2, 3, 5, 4095, 4097]) expect(dump(rowsOf(text, { wrap, piece }))).toEqual(whole);
    }
  });

  it('keeps a character cut at the end back until its rest comes', () => {
    const bytes = encoder.encode('a😀');
    const rows = rowsOf(bytes.subarray(0, 3));
    expect(rows.text(0)).toBe('a');
    expect(rows.byteLength).toBe(3);
    rows.append(bytes.subarray(3));
    expect(rows.text(0)).toBe('a😀');
  });

  it('cuts a line longer than a row between characters', () => {
    const line = `x${'ж'.repeat(5000)}`;
    const rows = rowsOf(`${line}\nnext`);
    expect(rows.length).toBe(4);
    expect(Array.from({ length: 4 }, (_, row) => rows.lineOf(row))).toEqual([0, 0, 0, 1]);
    expect(rows.text(0) + rows.text(1) + rows.text(2)).toBe(line);
    expect(encoder.encode(rows.text(0)).length).toBe(MAX_ROW_BYTES - 1);
    expect(rows.columnOf(1)).toBe(rows.text(0).length);
    expect(rows.rowOf(0, 2100)).toEqual({ row: 1, offset: 2100 - rows.columnOf(1) });
  });

  it('makes no row for the line break of a line that fills its row', () => {
    const line = 'x'.repeat(MAX_ROW_BYTES);
    for (const piece of [1, MAX_ROW_BYTES, MAX_ROW_BYTES + 1, 10_000]) {
      expect(texts(rowsOf(`${line}\r\nb`, { piece }))).toEqual([line, 'b']);
      expect(texts(rowsOf(`${line}\nb`, { piece }))).toEqual([line, 'b']);
      expect(texts(rowsOf(`${line}\rb`, { piece }))).toEqual([`${line}\r`, 'b']);
    }
  });

  it('counts columns as the decoder does in bytes that are no UTF-8', () => {
    const junk = [0x80, 0x80, 0x80, 0x80, 0xe2, 0x82, 0x41, 0xff, 0xf0, 0x9f, 0x98, 0x80, 0xed, 0xa0, 0x80, 0xc0, 0xf4, 0x90, 0xe0, 0x80];
    const bytes = new Uint8Array(20_000).map((_, i) => junk[(i * 7 + (i >> 5)) % junk.length]!);
    const whole = new TextDecoder().decode(bytes);
    for (const wrap of [undefined, 9]) {
      const rows = rowsOf(bytes, { wrap, piece: 333 });
      expect(rows.length).toBeGreaterThan(4);
      let column = 0;
      let joined = '';
      for (let row = 0; row < rows.length; row++) {
        expect(rows.columnOf(row)).toBe(column);
        const text = rows.text(row);
        column += text.length;
        joined += text;
      }
      expect(whole.startsWith(joined)).toBe(true);
      expect(whole.length - joined.length).toBeLessThan(2);
    }
  });

  describe('wrapped', () => {
    it('cuts rows at the width in cells', () => {
      expect(dump(rowsOf('abcdef\ngh\n', { wrap: 4 }))).toEqual(['0:0:abcd', '0:4:ef', '1:0:gh']);
      expect(texts(rowsOf('abcd\nx', { wrap: 4 }))).toEqual(['abcd', 'x']);
      expect(texts(rowsOf('日本語x', { wrap: 5 }))).toEqual(['日本', '語x']);
      expect(texts(rowsOf('a😀b', { wrap: 2 }))).toEqual(['a', '😀', 'b']);
    });

    it('counts a tab to the next stop of 8 and a combining mark as nothing', () => {
      expect(texts(rowsOf('\tabc', { wrap: 10 }))).toEqual(['\tab', 'c']);
      expect(texts(rowsOf('abc\tde', { wrap: 9 }))).toEqual(['abc\td', 'e']);
      expect(texts(rowsOf('abcde\tfg', { wrap: 6 }))).toEqual(['abcde\t', 'fg']);
      expect(texts(rowsOf('abe\u0301c', { wrap: 3 }))).toEqual(['abe\u0301', 'c']);
    });

    it('cuts a long line of any characters where it does in one pass, the rows joined giving it back', () => {
      const line = 'plain text, then tabs\t\tand 日本語, текст, 😀😀 e\u0301 '.repeat(40);
      for (const wrap of [1, 7, 20, 61, 5000]) {
        const rows = rowsOf(`${line}\r\nn`, { wrap });
        const joined = texts(rows).slice(0, -1);
        expect(joined.join('')).toBe(line);
        let column = 0;
        joined.forEach((text, row) => {
          expect(rows.columnOf(row)).toBe(column);
          column += text.length;
        });
      }
    });

    it('wraps and unwraps the held text, its numbers and a dropped start kept', () => {
      const rows = rowsOf('one\ntwo two\nthree');
      rows.dropLines(1);
      rows.setWrap(3);
      expect(dump(rows)).toEqual(['1:0:two', '1:3: tw', '1:6:o', '2:0:thr', '2:3:ee']);
      rows.append(encoder.encode('!\nx\n'));
      expect(dump(rows).slice(3)).toEqual(['2:0:thr', '2:3:ee!', '3:0:x']);
      rows.setWrap(null);
      expect(dump(rows)).toEqual(['1:0:two two', '2:0:three!', '3:0:x']);
      expect([rows.firstLine, rows.nextLine, rows.lastLineOpen]).toEqual([1, 4, false]);
    });

    it('takes a width of nothing as one cell', () => {
      expect(texts(rowsOf('日a', { wrap: 0 }))).toEqual(['日', 'a']);
    });
  });

  it('finds the row of a place', () => {
    const rows = rowsOf('abcdef\ngh\n', { wrap: 4 });
    expect(rows.rowOf(0, 3)).toEqual({ row: 0, offset: 3 });
    expect(rows.rowOf(0, 4)).toEqual({ row: 1, offset: 0 });
    expect(rows.rowOf(0, 99)).toEqual({ row: 1, offset: 95 });
    expect(rows.rowOf(1, 1)).toEqual({ row: 2, offset: 1 });
    expect(rows.rowOf(2, 0)).toEqual({ row: 3, offset: 0 });
  });

  it('drops lines from the top and keeps the numbers of the others', () => {
    const rows = rowsOf('a\nb\nc\nd');
    expect(rows.dropLines(2)).toBe(2);
    expect(dump(rows)).toEqual(['2:0:c', '3:0:d']);
    expect([rows.byteLength, rows.lineCount, rows.firstLine]).toEqual([3, 2, 2]);
    expect(rows.rowOf(0, 5)).toEqual({ row: 0, offset: 0 });
    expect(rows.dropLines(5)).toBe(1);
    expect(dump(rows)).toEqual(['3:0:d']);
  });

  it('drops down to a size, whole lines, and the start of a line that alone is longer', () => {
    const rows = rowsOf('aaa\nbbb\nccc\n');
    expect(rows.dropTo(9, 10)).toBe(1);
    expect(texts(rows)).toEqual(['bbb', 'ccc']);
    expect(rows.dropTo(100, 1)).toBe(1);
    expect(texts(rows)).toEqual(['ccc']);

    const giant = rowsOf(`first\n${'x'.repeat(10 * MAX_ROW_BYTES)}`);
    expect(giant.dropTo(3 * MAX_ROW_BYTES, 10)).toBe(8);
    expect([giant.length, giant.lineOf(0), giant.columnOf(0)]).toEqual([3, 1, 7 * MAX_ROW_BYTES]);
    giant.append(encoder.encode('\nlast'));
    expect(giant.dropTo(3 * MAX_ROW_BYTES, 10)).toBe(3);
    expect(texts(giant)).toEqual(['last']);
  });

  it('holds the right text while lines are appended and dropped for long', () => {
    const rows = new TextRows();
    let dropped = 0;
    for (let i = 0; i < 20_000; i++) {
      rows.append(encoder.encode(`строка ${i}\n`));
      dropped += rows.dropTo(2000, 60);
    }
    expect(rows.lineCount).toBe(60);
    expect(dropped).toBe(20_000 - 60);
    expect(texts(rows)).toEqual(Array.from({ length: 60 }, (_, i) => `строка ${20_000 - 60 + i}`));
  });

  it('takes a last line without a line break off, unless no whole line is held', () => {
    const long = 'x'.repeat(2 * MAX_ROW_BYTES);
    for (const wrap of [undefined, 5]) {
      const rows = rowsOf(`first\n${long}`, { wrap });
      expect(rows.dropOpenLine()).toBe(true);
      expect([dump(rows), rows.byteLength, rows.nextLine, rows.lastLineOpen]).toEqual([['0:0:first'], 6, 1, false]);
      rows.append(encoder.encode('next'));
      expect(dump(rows)).toEqual(['0:0:first', '1:0:next']);
      expect(rowsOf(long, { wrap }).dropOpenLine()).toBe(false);
    }
    const cut = rowsOf(encoder.encode('a\nж').subarray(0, 3));
    expect([cut.dropOpenLine(), cut.byteLength]).toEqual([true, 2]);
    cut.append(encoder.encode('b'));
    expect(dump(cut)).toEqual(['0:0:a', '1:0:b']);
    expect(rowsOf('').dropOpenLine()).toBe(false);
  });

  it('copies text between two places', () => {
    const rows = rowsOf('abcdef\r\ngh\r\nij', { wrap: 4 });
    expect(rows.all()).toBe('abcdef\ngh\nij');
    expect(rows.slice({ line: 0, column: 2 }, { line: 1, column: 1 })).toBe('cdef\ng');
    expect(rows.slice({ line: 0, column: 2 }, { line: 0, column: 5 })).toBe('cde');
    expect(rows.slice({ line: 0, column: 1 }, { line: 0, column: 3 })).toBe('bc');
    expect(rows.slice({ line: 0, column: 6 }, { line: 1, column: 0 })).toBe('\n');
    expect(rows.slice({ line: 0, column: 99 }, { line: 1, column: 0 })).toBe('\n');
    expect(rows.slice({ line: 1, column: 0 }, { line: 9, column: 0 })).toBe('gh\nij');
    expect(rows.slice({ line: 1, column: 1 }, { line: 0, column: 0 })).toBe('');
  });

  it('gives the text in chunks that end at rows', () => {
    const rows = rowsOf('aa\r\nbb\ncccccc\nd');
    expect(rows.chunk(0, 7)).toEqual({ text: 'aa\r\nbb\n', next: 2 });
    expect(rows.chunk(2, 1)).toEqual({ text: 'cccccc\n', next: 3 });
    expect(rows.chunk(3, 100)).toEqual({ text: 'd', next: 4 });
  });
});
