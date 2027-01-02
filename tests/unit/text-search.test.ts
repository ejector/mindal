import { describe, expect, it } from 'vitest';
import { MAX_ROW_BYTES, TextRows } from '../../src/viewer-page/text-rows';
import { TextSearch, type TextSearchOptions } from '../../src/viewer-page/text-search';

const encoder = new TextEncoder();

function rowsOf(text: string, wrap: number | null = null): TextRows {
  const rows = new TextRows(wrap);
  rows.append(encoder.encode(text));
  return rows;
}

function searchIn(rows: TextRows, options: Partial<TextSearchOptions> = {}): TextSearch {
  return new TextSearch({ rows: () => rows, changed: () => undefined, pause: () => Promise.resolve(), ...options });
}

/** The matches as `line:column:length`. */
function found(search: TextSearch): string[] {
  return Array.from({ length: search.count }, (_, i) => search.match(i)).map((match) => `${match.line}:${match.column}:${match.length}`);
}

describe('TextSearch', () => {
  it('finds text in any case, also Cyrillic', async () => {
    const search = searchIn(rowsOf('Error and ERROR\r\nnone\r\nan error\nОшибка ошибка'));
    await search.start('error');
    expect(found(search)).toEqual(['0:0:5', '0:10:5', '2:3:5']);
    await search.start('ОШИБКА');
    expect(found(search)).toEqual(['3:0:6', '3:7:6']);
    await search.start('');
    expect(search.count).toBe(0);
    await search.start('nothing');
    expect([search.count, search.searching, search.more]).toEqual([0, false, false]);
  });

  it('takes special characters as they are', async () => {
    const text = 'a.b*c [x](y) {1,2} ^$ a|b \\d+ // - ? 😀';
    const search = searchIn(rowsOf(`${text}\naxb 5`));
    for (const query of ['a.b*c', '[x](y)', '{1,2}', '^$', 'a|b', '\\d+', '//', '-', '?', '😀', text]) {
      await search.start(query);
      expect(found(search), query).toEqual([`0:${text.indexOf(query)}:${query.length}`]);
    }
  });

  it('finds matches that do not overlap', async () => {
    const search = searchIn(rowsOf('aaaaa'));
    await search.start('aa');
    expect(found(search)).toEqual(['0:0:2', '0:2:2']);
  });

  it('finds a match across the rows of one line', async () => {
    const search = searchIn(rowsOf('one\nabcdefgh', 3));
    await search.start('CDEFG');
    expect(found(search)).toEqual(['1:2:5']);
  });

  it('finds every match once when a long line is searched in slices', async () => {
    const line = 'needle in a haystack, '.repeat(5000);
    const rows = rowsOf(`x\n${line}\nneedle`);
    let slices = 0;
    const search = searchIn(rows, {
      sliceBytes: 1,
      pause: () => {
        slices++;
        return Promise.resolve();
      },
    });
    const expected = [...line.matchAll(/needle/g)].map((match) => `1:${match.index}:6`);
    await search.start('needle');
    expect(found(search)).toEqual([...expected, '2:0:6']);
    expect(slices).toBeGreaterThan(3);
    // Longer than a slice's row; Node 22 refuses a pattern of about 15,000 characters (the find field takes 1,000).
    const long = 'needle in a haystack, '.repeat(250).trimEnd();
    await search.start(long);
    expect(search.count).toBe(20);
  });

  it('keeps the first matches up to the cap and goes on when old ones are dropped', async () => {
    const rows = rowsOf('a\n'.repeat(10));
    const search = searchIn(rows, { maxMatches: 4 });
    await search.start('a');
    expect([found(search), search.more]).toEqual([['0:0:1', '1:0:1', '2:0:1', '3:0:1'], true]);
    rows.dropLines(7);
    await search.grown();
    expect([found(search), search.more]).toEqual([['7:0:1', '8:0:1', '9:0:1'], false]);
    const exact = searchIn(rows, { maxMatches: 3 });
    await exact.start('a');
    expect([exact.count, exact.more]).toEqual([3, false]);
  });

  it('searches appended text alone, a match across the old end included', async () => {
    const rows = rowsOf('error\nan err');
    const search = searchIn(rows);
    await search.start('error');
    expect(found(search)).toEqual(['0:0:5']);
    const chunks: number[] = [];
    const { chunk } = rows;
    rows.chunk = (row, bytes) => {
      chunks.push(row);
      return chunk.call(rows, row, bytes);
    };
    rows.append(encoder.encode('or\nerror\n'));
    await search.grown();
    rows.append(encoder.encode('last error'));
    await search.grown();
    expect(found(search)).toEqual(['0:0:5', '1:3:5', '2:0:5', '3:5:5']);
    expect(chunks).toEqual([1, 3]);
  });

  it('takes the matches of dropped lines along', async () => {
    const rows = rowsOf('a\nb a\na');
    const search = searchIn(rows);
    await search.start('a');
    rows.dropLines(1);
    rows.append(encoder.encode('\na'));
    await search.grown();
    expect(found(search)).toEqual(['1:2:1', '2:0:1', '3:0:1']);
  });

  it('forgets the matches of a cut line that was taken back', async () => {
    const rows = rowsOf('a\nb a a');
    const search = searchIn(rows);
    await search.start('a');
    expect(search.count).toBe(3);
    rows.dropOpenLine();
    await search.grown();
    expect(found(search)).toEqual(['0:0:1']);
    rows.append(encoder.encode('a a\n'));
    await search.grown();
    expect(found(search)).toEqual(['0:0:1', '1:0:1', '1:2:1']);
  });

  it('tells at once that a search is under way, with nothing found yet', async () => {
    const states: [number, boolean][] = [];
    const search: TextSearch = searchIn(rowsOf('a a'), { changed: () => states.push([search.count, search.searching]) });
    await search.start('a');
    expect(states).toEqual([[0, true], [2, false]]);
    await search.start('');
    expect(states.at(-1)).toEqual([0, false]);
  });

  it('drops a search when another query comes, and searches again over new rows', async () => {
    let rows = rowsOf(`${'x'.repeat(MAX_ROW_BYTES * 20)}\nab`);
    let changes = 0;
    const search = new TextSearch({ rows: () => rows, changed: () => changes++, sliceBytes: 1, pause: () => new Promise((resolve) => setTimeout(resolve)) });
    const first = search.start('x');
    expect(search.searching).toBe(true);
    const second = search.start('b');
    await Promise.all([first, second]);
    expect(found(search)).toEqual(['1:1:1']);
    rows = rowsOf('b\n');
    changes = 0;
    await search.restart();
    expect(found(search)).toEqual(['0:0:1']);
    expect(changes).toBeGreaterThan(0);
  });

  it('goes on with the text that is appended while it searches', async () => {
    const rows = rowsOf('b\n'.repeat(20_000));
    const search = searchIn(rows, { sliceBytes: 1, pause: () => new Promise((resolve) => setTimeout(resolve)) });
    const running = search.start('b');
    rows.append(encoder.encode('b\n'));
    await search.grown();
    await running;
    expect(search.count).toBe(20_001);
  });

  it('finds the match at or after a place', async () => {
    const search = searchIn(rowsOf('a a\nb\na'));
    await search.start('a');
    expect(search.indexFrom({ line: 0, column: 0 })).toBe(0);
    expect(search.indexFrom({ line: 0, column: 1 })).toBe(1);
    expect(search.indexFrom({ line: 1, column: 0 })).toBe(2);
    expect(search.indexFrom({ line: 2, column: 1 })).toBe(3);
  });
});
