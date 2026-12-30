// The text page's search as the reader sees it: the first match by the place of the view, steps
// round the ends, what the count says, and a file that grows, loses its oldest lines or is rewritten.
import { describe, expect, it } from 'vitest';
import { TextFinder, type SearchOrigin, type TextFinderOptions } from '../../src/viewer-page/text-finder';
import { MAX_ROW_BYTES, TextRows } from '../../src/viewer-page/text-rows';

const encoder = new TextEncoder();

function rowsOf(text: string): TextRows {
  const rows = new TextRows();
  rows.append(encoder.encode(text));
  return rows;
}

/** A finder over a text, with the view at `at`; `shown` are the matches it went to, as `line:column`. */
function finderOver(text: string, at: SearchOrigin = { line: 0, column: 0 }, options: Partial<TextFinderOptions> = {}) {
  const page = { rows: rowsOf(text), at, shown: [] as string[], changes: 0 };
  const finder = new TextFinder({
    rows: () => page.rows,
    origin: () => page.at,
    show: ({ line, column }) => page.shown.push(`${line}:${column}`),
    changed: () => page.changes++,
    pause: () => Promise.resolve(),
    ...options,
  });
  return { page, finder, status: () => finder.status(false) };
}

/** Lets a search over several slices end. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('TextFinder', () => {
  const text = 'an error\nfine\nError again\nfine\nlast error\nfine';

  it('goes to the first match at or below the top of the view, and round the end', () => {
    const { page, finder, status } = finderOver(text, { line: 1, column: 0 });
    finder.type('error');
    expect([page.shown, status()]).toEqual([['2:0'], '2 of 3']);
    page.at = { line: 5, column: 0 };
    finder.moved();
    finder.type('erro');
    expect([page.shown.at(-1), status()]).toEqual(['0:3', '1 of 3']);
  });

  it('goes to the last match while the page is at its end, and up from there', () => {
    const { page, finder, status } = finderOver(text, 'end');
    finder.type('error');
    expect([page.shown, status()]).toEqual([['4:5'], '3 of 3']);
    finder.step('previous');
    finder.step('previous');
    expect([page.shown.at(-1), status()]).toEqual(['0:3', '1 of 3']);
    finder.step('previous');
    expect(page.shown.at(-1)).toBe('4:5');
    finder.step('next');
    expect(page.shown.at(-1)).toBe('0:3');
  });

  it('looks from where the search began while more is typed, also after a step or a scroll', () => {
    const { page, finder } = finderOver('ab\na\nabc\na\nabc', 'end');
    finder.type('a');
    expect(page.shown).toEqual(['4:0']);
    // The view is at a match now, no more at the end.
    page.at = { line: 0, column: 0 };
    finder.type('ab');
    expect(page.shown.at(-1)).toBe('4:0');
    finder.step('previous');
    expect(page.shown.at(-1)).toBe('2:0');
    finder.type('abc');
    expect(page.shown.at(-1)).toBe('2:0');
    finder.moved();
    page.at = { line: 3, column: 0 };
    finder.type('a');
    expect(page.shown.at(-1)).toBe('3:0');
  });

  it('starts from a selection', () => {
    const { page, finder, status } = finderOver(text);
    finder.type('error', { line: 4, column: 5 });
    expect([page.shown, status()]).toEqual([['4:5'], '3 of 3']);
  });

  it('marks and counts without moving, and then steps from the view', () => {
    const { page, finder, status } = finderOver(text, { line: 1, column: 0 });
    finder.mark('error');
    expect([page.shown, finder.current, status()]).toEqual([[], null, '3 matches']);
    finder.step('previous');
    expect(page.shown).toEqual(['0:3']);
    finder.mark('last');
    expect(status()).toBe('1 match');
    finder.clear();
    expect([status(), finder.matchesIn(0, 0, 100)]).toEqual(['', []]);
    finder.step('next');
    expect(page.shown).toEqual(['0:3']);
  });

  it('says that nothing is found, and that only a part is searched', () => {
    const { page, finder } = finderOver(text);
    finder.type('nothing');
    expect([page.shown, finder.status(false), finder.status(true)]).toEqual([[], 'No matches', 'No matches in this part']);
    finder.type('error');
    expect(finder.status(true)).toBe('1 of 3 in this part');
  });

  it('counts the matches of appended lines and stays at its match', () => {
    const { page, finder, status } = finderOver(text, 'end');
    finder.type('error');
    page.rows.append(encoder.encode('\nerror error'));
    finder.grown();
    expect([page.shown, status()]).toEqual([['4:5'], '3 of 5']);
    finder.step('next');
    expect(page.shown.at(-1)).toBe('6:0');
  });

  it('forgets a match whose line left the page', () => {
    const { page, finder, status } = finderOver(text);
    finder.type('error');
    page.rows.dropLines(1);
    finder.grown();
    expect([finder.current, status()]).toEqual([null, '2 matches']);
  });

  it('has the same match after a rewrite, or the next one, without moving the view', () => {
    const { page, finder, status } = finderOver(text);
    finder.type('error');
    finder.step('next');
    expect(status()).toBe('2 of 3');
    page.shown = [];
    page.rows = rowsOf(text.replace('last error', 'no more'));
    finder.replaced(0);
    expect([finder.current, status()]).toEqual([{ line: 2, column: 0, length: 5 }, '2 of 2']);
    // Another part of the file: the same line has another index.
    page.rows = rowsOf(text.split('\n').slice(2).join('\n'));
    finder.replaced(-2);
    expect([finder.current, status()]).toEqual([{ line: 0, column: 0, length: 5 }, '1 of 2']);
    page.rows = rowsOf('nothing\n');
    finder.replaced(0);
    expect([finder.current, status(), page.shown]).toEqual([null, 'No matches', []]);
  });

  it('waits for the match it wants while a large text is searched', async () => {
    const filler = `${'x'.repeat(99)}\n`.repeat(30_000);
    const { page, finder, status } = finderOver(`needle\n${filler}needle\n${filler}needle`, 'end');
    finder.type('needle');
    // Found: the first one only.
    expect([page.shown, status()]).toEqual([[], '1 match']);
    await settled();
    expect([page.shown, status()]).toEqual([['60002:0'], '3 of 3']);
    page.shown = [];
    finder.type('nothing');
    expect(status()).toBe('');
    finder.moved();
    page.at = { line: 5, column: 0 };
    finder.type('needle');
    await settled();
    expect(page.shown).toEqual(['30001:0']);
  });

  it('moves nothing by typing past the most matches kept; a step goes round', () => {
    const { page, finder, status } = finderOver('a\n'.repeat(10), 'end', { maxMatches: 4 });
    finder.type('a');
    expect([page.shown, status()]).toEqual([[], '4+ matches']);
    finder.step('previous');
    expect([page.shown, status()]).toEqual([['3:0'], '4 of 4+']);
    finder.step('next');
    expect(page.shown.at(-1)).toBe('0:0');
  });

  it('gives the matches of a row, those that reach into it too', () => {
    const { finder } = finderOver(`${'x'.repeat(MAX_ROW_BYTES - 2)}needle needle\nneedle`);
    finder.mark('needle');
    const columns = (from: number, to: number): number[] => finder.matchesIn(0, from, to).map((match) => match.column - MAX_ROW_BYTES);
    expect(columns(0, MAX_ROW_BYTES)).toEqual([-2]);
    expect(columns(MAX_ROW_BYTES, 2 * MAX_ROW_BYTES)).toEqual([-2, 5]);
    expect(columns(MAX_ROW_BYTES + 4, 2 * MAX_ROW_BYTES)).toEqual([5]);
  });
});
