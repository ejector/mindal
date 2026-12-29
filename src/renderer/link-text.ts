// The text a link is searched in: a terminal's row joined with the rows it is soft-wrapped with,
// and the way back from offsets in that text to cells. No DOM and no xterm.js import: the few
// members read of its buffer are the interfaces below (unit-tested).
import { MAX_LINK_TEXT } from '../core/terminal-links';

/** The part of xterm.js's `IBufferCell` read here. */
export interface TextCell {
  getChars(): string;
  getWidth(): number;
}

/** The part of xterm.js's `IBufferLine` read here. */
export interface TextRow {
  readonly isWrapped: boolean;
  readonly length: number;
  getCell(x: number): TextCell | undefined;
}

/** The part of xterm.js's `IBuffer` read here. */
export interface TextBuffer {
  readonly length: number;
  getLine(y: number): TextRow | undefined;
}

/** xterm.js's `IBufferRange`: 1-based cells, the end included. */
export interface CellRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

export interface LinkText {
  text: string;
  /** The offsets of the asked row in `text`. */
  row: { start: number; end: number };
  /**
   * All that the links depend on: the text, the rows it lies on and where it was cut. Two readings
   * with the same key have the same links in the same cells.
   */
  key: string;
  /**
   * The cells of `text[start..end)`, or null when the text was cut there: a line longer than
   * `MAX_LINK_TEXT`, or one whose start the scrollback dropped, goes on past the text's edge, so
   * what no space separates from the edge may be half a link (its end cut off at a `.`, say).
   */
  cells(start: number, end: number): CellRange | null;
}

interface RowText {
  text: string;
  /** For each UTF-16 unit of `text`: its cell's column and width. */
  columns: number[];
  widths: number[];
}

function readRow(row: TextRow, next: TextRow | undefined, cols: number): RowText {
  const read: RowText = { text: '', columns: [], widths: [] };
  // A row may keep more cells than the terminal is wide.
  const length = Math.min(row.length, cols);
  for (let x = 0; x < length; x++) {
    const cell = row.getCell(x);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) continue; // the second half of a wide character
    let chars = cell.getChars();
    if (chars === '') {
      // A wide character that did not fit leaves the last cell blank and starts the next row.
      if (x === length - 1 && next?.isWrapped && next.getCell(0)?.getWidth() === 2) break;
      chars = ' ';
    }
    for (let i = 0; i < chars.length; i++) {
      read.columns.push(x);
      read.widths.push(width);
    }
    read.text += chars;
  }
  return read;
}

/**
 * The text of the buffer's row `y` (0-based) with the rows it is wrapped over, as many on each side
 * as fit in `MAX_LINK_TEXT`; null when there is no such row.
 */
export function linkText(buffer: TextBuffer, y: number, cols: number): LinkText | null {
  // Past its ends xterm.js's buffer may answer with a row of its other end.
  const rowAt = (at: number): TextRow | undefined => (at >= 0 && at < buffer.length ? buffer.getLine(at) : undefined);
  const line = rowAt(y);
  if (!line) return null;
  const read = (at: number, row: TextRow): RowText => readRow(row, rowAt(at + 1), cols);
  const rows = [read(y, line)];
  let first = y;
  let last = y;
  let length = rows[0]!.text.length;
  let cutStart = false;
  let cutEnd = false;
  let up = line.isWrapped;
  let down = true;
  // Alternately up and down, so that a long line keeps the text on both sides of the row.
  while (up || down) {
    if (up) {
      const row = rowAt(first - 1);
      const above = row && read(first - 1, row);
      // No row above: the scrollback dropped the line's start.
      if (!above || length + above.text.length > MAX_LINK_TEXT) {
        up = false;
        cutStart = true;
      } else {
        rows.unshift(above);
        first--;
        length += above.text.length;
        up = row.isWrapped;
      }
    }
    if (down) {
      const row = rowAt(last + 1);
      const below = row?.isWrapped ? read(last + 1, row) : undefined;
      if (!below) down = false;
      else if (length + below.text.length > MAX_LINK_TEXT) {
        down = false;
        cutEnd = true;
      } else {
        rows.push(below);
        last++;
        length += below.text.length;
      }
    }
  }

  const starts: number[] = [];
  let text = '';
  for (const row of rows) {
    starts.push(text.length);
    text += row.text;
  }
  // Between them no link was cut.
  let wholeFrom = 0;
  let wholeTo = text.length;
  if (cutStart) while (wholeFrom < text.length && !/\s/.test(text[wholeFrom]!)) wholeFrom++;
  if (cutEnd) while (wholeTo > 0 && !/\s/.test(text[wholeTo - 1]!)) wholeTo--;
  const rowStart = starts[y - first]!;
  /** The row that holds the offset. */
  const rowOf = (offset: number): number => {
    let i = starts.length - 1;
    while (i > 0 && (starts[i]! > offset || rows[i]!.text === '')) i--;
    return i;
  };
  return {
    text,
    row: { start: rowStart, end: rowStart + rows[y - first]!.text.length },
    key: `${y} ${first} ${wholeFrom} ${wholeTo} ${starts.join()} ${text}`,
    cells(start, end) {
      if (start < 0 || end <= start || end > text.length) return null;
      if (start < wholeFrom || end > wholeTo) return null;
      const from = rowOf(start);
      const to = rowOf(end - 1);
      const lastUnit = end - 1 - starts[to]!;
      return {
        start: { x: rows[from]!.columns[start - starts[from]!]! + 1, y: first + from + 1 },
        end: { x: rows[to]!.columns[lastUnit]! + rows[to]!.widths[lastUnit]!, y: first + to + 1 },
      };
    },
  };
}
