// Keeps the library's rows of a long file few: they are made as they are drawn, and dropped once the
// view has moved on. The library has no public call for either, so this wraps two private methods; when
// a new version of the library has other ones, the page does not start, which every E2E of it sees.
import { DiffHunksRenderer, type FileDiffMetadata } from '@pierre/diffs';

/** How many lines the view moves on before the rows made until then are dropped. */
const KEEP_LINES = 3000;

/** A row's cell as the library describes it: the same `children` object again leaves its DOM alone. */
interface Cell {
  children: unknown[];
}
interface Row {
  key: string;
  gutter: Cell;
  content: Cell;
}
interface Drawn {
  columns: Partial<Record<'unified' | 'deletions' | 'additions', Row[]>>;
  /** Whether the page replaces all of the rows in its document. */
  allRowsChanged: boolean;
}
/** What is private in the library's renderer of one file. */
interface FileRows {
  /** The cells made so far, and which of them are drawn. */
  layout?: object;
  /** The lines' rows made so far, from the result of the highlighting. */
  rowSource?: { result: object };
  renderDiffWithHighlighter(diff: FileDiffMetadata, highlighter: unknown, plain?: boolean, lazy?: boolean): unknown;
  layoutResult(diff: FileDiffMetadata, range: { startingLine: number }, result: object, lines?: object): Drawn;
}

const library = DiffHunksRenderer.prototype as unknown as FileRows;
const { renderDiffWithHighlighter, layoutResult } = library;
const fields = new DiffHunksRenderer();
if (typeof renderDiffWithHighlighter !== 'function' || typeof layoutResult !== 'function' || !('layout' in fields) || !('rowSource' in fields)) {
  throw new Error('This version of @pierre/diffs makes its rows in another way.');
}

// The library makes a missing row from its line. By itself it makes those of plain text all at once,
// 72 MB for a file of 121,000 lines.
library.renderDiffWithHighlighter = function (diff, highlighter, plain, lazy) {
  const rowsOf = plain ? { ...diff, hunks: [], additionLines: [], deletionLines: [] } : diff;
  return renderDiffWithHighlighter.call(this, rowsOf, highlighter, plain, lazy);
};

/**
 * What each file drew last, and the first line of the view when its rows were dropped last. By the file's
 * `rowSource`, which the library drops once the file leaves the view: its renderer lives as long as the diff.
 */
const last = new WeakMap<object, { drawn: Drawn; keptFrom: number }>();

// By itself the library keeps every row it has drawn until the file leaves the view: about 1 KB each.
library.layoutResult = function (diff, range, result, lines) {
  const before = this.rowSource && last.get(this.rowSource);
  const from = range.startingLine;
  const sameRows = before !== undefined && this.rowSource?.result === result;
  if (!sameRows || Math.abs(from - before.keptFrom) < KEEP_LINES) {
    const drawn = layoutResult.call(this, diff, range, result, lines);
    last.set(this.rowSource!, { drawn, keptFrom: sameRows ? before.keptFrom : from });
    return drawn;
  }
  this.layout = undefined;
  this.rowSource = undefined;
  const drawn = layoutResult.call(this, diff, range, result, lines);
  // The library takes the rows for new ones and would write them all again, and what is selected or
  // marked in them would be lost.
  drawn.allRowsChanged = false;
  for (const column of ['unified', 'deletions', 'additions'] as const) {
    const old = new Map(before.drawn.columns[column]?.map((row) => [row.key, row]));
    for (const row of drawn.columns[column] ?? []) {
      const same = old.get(row.key);
      if (!same) continue;
      keepChildren(same.gutter, row.gutter);
      keepChildren(same.content, row.content);
    }
  }
  last.set(this.rowSource!, { drawn, keptFrom: from });
  return drawn;
};

function keepChildren(from: Cell, to: Cell): void {
  if (JSON.stringify(from.children) === JSON.stringify(to.children)) to.children = from.children;
}
