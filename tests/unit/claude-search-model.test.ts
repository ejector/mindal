// The search in Claude conversations: its state (`src/renderer/claude-search-model.ts`).
import { describe, expect, it } from 'vitest';
import type { ClaudeSearchRow, ClaudeSearchUpdate } from '../../src/core/types';
import { ClaudeSearchModel, SEARCH_HINT } from '../../src/renderer/claude-search-model';

const row = (id: string): ClaudeSearchRow => ({ id, title: id, mtime: 0, folder: null, deleted: false, who: 'user', snippet: id, marks: [] });

/** An update with the rows of these ids, by default the search's last one. */
function update(ids: string[], more: Partial<ClaudeSearchUpdate> = {}): ClaudeSearchUpdate {
  return { rows: ids.map(row), found: ids.length, read: 10, total: 10, done: true, ...more };
}

/** A model whose latest search found these ids. */
function found(...ids: string[]): { model: ClaudeSearchModel; search: number } {
  const model = new ClaudeSearchModel();
  const { search } = model.type('word');
  model.receive({ search, ...update(ids) });
  return { model, search };
}

const activeId = (model: ClaudeSearchModel): string | null => (model.active === null ? null : model.rows[model.active]!.id);

describe('ClaudeSearchModel', () => {
  it('starts with the hint and no rows', () => {
    const model = new ClaudeSearchModel();
    expect(model).toMatchObject({ query: '', rows: [], stale: false, status: SEARCH_HINT, active: null, openable: null });
    model.move(1);
    model.page(5);
    expect(model.active).toBeNull();
  });

  it('gives every query a new number and ignores the messages of the others', () => {
    const model = new ClaudeSearchModel();
    const first = model.type('one');
    const second = model.type('one two');
    expect(second).toEqual({ search: first.search + 1, query: 'one two' });
    expect(model.receive({ search: first.search, ...update(['late']) })).toBe(false);
    expect(model.receive({ search: first.search, failed: true })).toBe(false);
    expect(model.rows).toEqual([]);
    expect(model.receive({ search: second.search, ...update(['a']) })).toBe(true);
    expect(activeId(model)).toBe('a');
  });

  it('keeps the rows and the status of the older query, not to be opened, until the first update of the new one', () => {
    const { model } = found('a', 'b');
    model.move(1);
    const { search } = model.type('words');
    expect(model).toMatchObject({ stale: true, status: '2 conversations', openable: null });
    expect(model.rows.map((r) => r.id)).toEqual(['a', 'b']);
    // The keys do not move over them.
    model.move(-1);
    expect(activeId(model)).toBe('b');
    // The new query starts at its first row, also when the old active one is among its rows.
    model.receive({ search, ...update(['c', 'b'], { done: false }) });
    expect(model).toMatchObject({ stale: false, openable: 'c' });
  });

  it('drops the older rows with a first update that has none', () => {
    const { model } = found('a', 'b');
    const { search } = model.type('words');
    model.receive({ search, ...update([], { read: 3, done: false }) });
    expect(model).toMatchObject({ rows: [], stale: false, active: null, openable: null, status: 'Searching… 3 of 10' });
  });

  it('shows the hint at once without words to search, and asks main only to end the search', () => {
    for (const query of ['', '  ', '"', '""']) {
      const { model, search } = found('a');
      expect(model.type(query)).toEqual({ search: search + 1, query: '' });
      expect(model).toMatchObject({ query, rows: [], stale: false, status: SEARCH_HINT });
      expect(model.receive({ search, ...update(['a']) })).toBe(false);
    }
  });

  it('ends its search when it closes; the same words searched anew bring fresh rows', () => {
    const { model, search } = found('a');
    expect(model.stop()).toEqual({ search: search + 1, query: '' });
    expect(model.receive({ search, ...update(['a', 'b']) })).toBe(false);
    expect(model.openable).toBeNull();
    const again = model.type(model.query);
    expect(again).toEqual({ search: search + 2, query: 'word' });
    model.receive({ search: again.search, ...update(['b', 'a']) });
    expect(model.openable).toBe('b');
  });

  it('keeps the first row active while rows arrive, until the user moves it', () => {
    const { model, search } = found('b');
    model.receive({ search, ...update(['a', 'b']) });
    expect(activeId(model)).toBe('a');
    model.move(1);
    model.receive({ search, ...update(['x', 'a', 'y', 'b', 'z']) });
    expect(activeId(model)).toBe('b');
    expect(model.active).toBe(3);
    // Moved back to the first row, it is followed too.
    model.move(-3);
    model.receive({ search, ...update(['new', 'x', 'a']) });
    expect(activeId(model)).toBe('x');
  });

  it('keeps the place of an active row that is pushed out of the list', () => {
    const { model, search } = found('a', 'b', 'c');
    model.move(-1);
    expect(activeId(model)).toBe('c');
    model.receive({ search, ...update(['x', 'y']) });
    expect(activeId(model)).toBe('y');
    model.receive({ search, ...update(['z', 'x', 'y']) });
    expect(activeId(model)).toBe('y');
  });

  it('wraps by rows and stops at the ends by pages', () => {
    const { model } = found('a', 'b', 'c', 'd', 'e');
    model.move(-1);
    expect(activeId(model)).toBe('e');
    model.move(1);
    expect(activeId(model)).toBe('a');
    model.page(3);
    expect(activeId(model)).toBe('d');
    model.page(3);
    expect(activeId(model)).toBe('e');
    model.page(-10);
    expect(activeId(model)).toBe('a');
  });

  it('says how the search goes', () => {
    const model = new ClaudeSearchModel();
    const { search } = model.type('word');
    const status = (message: ClaudeSearchUpdate): string => {
      model.receive({ search, ...message });
      return model.status;
    };
    // The files are not listed yet.
    expect(status(update([], { read: 0, total: 0, done: false }))).toBe('Searching…');
    expect(status(update(['a'], { read: 120, total: 240, done: false }))).toBe('Searching… 120 of 240');
    expect(status(update(['a']))).toBe('1 conversation');
    expect(status(update(['a', 'b', 'c']))).toBe('3 conversations');
    expect(status(update(['a', 'b'], { found: 345 }))).toBe('Showing 2 of 345 conversations');
    expect(status(update([]))).toBe('No conversations found');
    expect(status(update([], { read: 0, total: 0 }))).toBe('No Claude conversations on this computer');
    model.receive({ search, failed: true });
    expect(model).toMatchObject({ status: 'Searching failed', rows: [], openable: null });
  });
});
