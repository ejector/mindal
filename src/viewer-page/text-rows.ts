// The text a text page holds: UTF-8 bytes in one buffer and an index of its rows. A row is what the
// page draws in one line of the screen: a line of the file, or a piece of a line that is too long
// (or, wrapped, too wide). Text is decoded only when it is asked for, so 50 MB cost 50 MB. No DOM.
//
// Lines are counted from 0 and keep their number while lines are dropped from the top (`firstLine`
// grows), rows are counted from the first one held. A column is an offset in UTF-16 units in its
// line, as in a JavaScript string.

/** The longest row in bytes: a longer line takes several rows, so one line cannot freeze the page. */
export const MAX_ROW_BYTES = 4096;

const TAB_CELLS = 8;
const LF = 10;
const CR = 13;
const TAB = 9;

/** A place in the held text by line, which holds while lines are appended, dropped or wrapped anew. */
export interface TextPlace {
  line: number;
  column: number;
}

/** A place in the held text by row. */
export interface RowPlace {
  row: number;
  offset: number;
}

type NumberArray = Float64Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;

/** Numbers appended at the end and dropped from the start. */
class Numbers<A extends NumberArray> {
  private head = 0;
  private tail = 0;
  private data: A;

  constructor(private readonly make: (size: number) => A) {
    this.data = make(256);
  }

  get length(): number {
    return this.tail - this.head;
  }

  at(i: number): number {
    return this.data[this.head + i]!;
  }

  push(value: number): void {
    if (this.tail === this.data.length) {
      const live = this.data.subarray(this.head, this.tail);
      const grown = this.length > this.data.length / 2 ? this.make(this.data.length * 2) : this.data;
      grown.set(live);
      this.data = grown;
      this.tail -= this.head;
      this.head = 0;
    }
    this.data[this.tail++] = value;
  }

  drop(count: number): void {
    this.head += count;
  }

  /** Keeps the first `length` numbers. */
  truncate(length: number): void {
    this.tail = this.head + length;
  }

  clear(): void {
    this.head = this.tail = 0;
  }
}

/** The character `readChar` read; -1 when the bytes end inside it. */
let codePoint = 0;

/**
 * Reads the character at `at` into `codePoint` and returns its length in bytes, as `TextDecoder`
 * decodes it: bytes that are no character give U+FFFD for the longest start of one they hold.
 */
function readChar(bytes: Uint8Array, at: number, end: number): number {
  const lead = bytes[at]!;
  codePoint = lead;
  if (lead < 0x80) return 1;
  codePoint = 0xfffd;
  if (lead < 0xc2 || lead > 0xf4) return 1;
  const size = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  let value = lead & (0x7f >> size);
  for (let i = 1; i < size; i++) {
    if (at + i >= end) {
      codePoint = -1;
      return i;
    }
    const next = bytes[at + i]!;
    const low = i > 1 ? 0x80 : lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const high = i > 1 ? 0xbf : lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    if (next < low || next > high) return i;
    value = (value << 6) | (next & 0x3f);
  }
  codePoint = value;
  return size;
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/**
 * Where a row that is full at `at` ends: before the character `at` lies in. A `\r` there stays in
 * the row: it may be a line break's, and no row is made for that alone.
 */
function cutNear(bytes: Uint8Array, at: number): number {
  if (bytes[at] === CR) return at + 1;
  for (let cut = at; cut > at - 4; cut--) if (!isContinuation(bytes[cut]!)) return cut;
  return at;
}

/** The end of the whole characters among bytes: a character cut at `end` is left out. */
function wholeEnd(bytes: Uint8Array, start: number, end: number): number {
  for (let at = end - 1; at >= Math.max(start, end - 3); at--) {
    if (isContinuation(bytes[at]!)) continue;
    readChar(bytes, at, end);
    return codePoint === -1 ? at : end;
  }
  return end;
}

/** How many UTF-16 units the bytes decode to (`from` and `to` lie between characters). */
function unitsOf(bytes: Uint8Array, from: number, to: number): number {
  let units = 0;
  for (let at = from; at < to; units++) {
    at += readChar(bytes, at, to);
    if (codePoint > 0xffff) units++;
  }
  return units;
}

/** East Asian wide characters, as pairs of first and last; emoji are told by their property. */
const WIDE = [
  0x1100, 0x115f, 0x2329, 0x232a, 0x2e80, 0x303e, 0x3041, 0x4dbf, 0x4e00, 0xa4cf, 0xa960, 0xa97f, 0xac00, 0xd7a3, 0xf900, 0xfaff,
  0xfe10, 0xfe19, 0xfe30, 0xfe6f, 0xff00, 0xff60, 0xffe0, 0xffe6, 0x16fe0, 0x18dff, 0x1aff0, 0x1b2ff, 0x1f200, 0x1f2ff, 0x20000, 0x3fffd,
];
const EMOJI = /^\p{Emoji_Presentation}$/u;
const NO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

/** Widths already told, plus one. */
const widths = new Uint8Array(0x110000);

/** How many cells of a terminal's grid a character takes: 0, 1 or 2 (a tab is the caller's). */
function cellsOf(char: number): number {
  if (char < 0x300) return 1;
  const known = widths[char]!;
  if (known > 0) return known - 1;
  let cells = 1;
  const text = String.fromCodePoint(char);
  if (NO_WIDTH.test(text)) cells = 0;
  else if (EMOJI.test(text)) cells = 2;
  else for (let i = 0; i < WIDE.length; i += 2) if (char >= WIDE[i]! && char <= WIDE[i + 1]!) cells = 2;
  widths[char] = cells + 1;
  return cells;
}

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export class TextRows {
  /** The bytes held: `bytes[at - origin]` for each byte offset `from <= at < end`. */
  private bytes: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  private origin = 0;
  private from = 0;
  private end = 0;
  /** The end of the bytes that are in rows: a character cut at `end` waits for its rest. */
  private indexed = 0;

  /** Each row's first byte, its line and its column in that line. */
  private readonly starts = new Numbers((n) => new Float64Array(n));
  private readonly lines = new Numbers((n) => new Uint32Array(n));
  private readonly columns = new Numbers((n) => new Uint32Array(n));

  /** The number the next line gets. */
  private next = 0;
  /** Whether the last line has no line break yet: appended bytes go on with it. */
  private open = false;
  /** The cells and the UTF-16 units the last row takes (wrapped only). */
  private cells = 0;
  private units = 0;
  private wrapAt: number | null;

  constructor(wrap: number | null = null) {
    this.wrapAt = wrap;
  }

  /** How many rows there are. */
  get length(): number {
    return this.starts.length;
  }

  /** The bytes held, a cut character at their end included. */
  get byteLength(): number {
    return this.end - this.from;
  }

  get lineCount(): number {
    return this.length === 0 ? 0 : this.next - this.firstLine;
  }

  /** The first line held (its start may be dropped: `columnOf(0)`). */
  get firstLine(): number {
    return this.length === 0 ? this.next : this.lines.at(0);
  }

  /** The line after the last one: what an appended line gets. */
  get nextLine(): number {
    return this.next;
  }

  /** Whether the last line has no line break yet, so that appended text goes on with it. */
  get lastLineOpen(): boolean {
    return this.open;
  }

  /** The width in cells lines are wrapped at; null when they are not. */
  get wrap(): number | null {
    return this.wrapAt;
  }

  /** Makes room for `size` more bytes at once. */
  reserve(size: number): void {
    const live = this.byteLength;
    if (this.end - this.origin + size <= this.bytes.length) return;
    // Bytes dropped from the start are given back when there are enough of them to pay for the move.
    if (live + size <= this.bytes.length * 0.9) this.bytes.copyWithin(0, this.from - this.origin, this.end - this.origin);
    else {
      const grown = new Uint8Array(Math.max(live + size, Math.ceil(live * 1.25), 4096));
      grown.set(this.bytes.subarray(this.from - this.origin, this.end - this.origin));
      this.bytes = grown;
    }
    this.origin = this.from;
  }

  append(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.bytes.set(bytes, this.end - this.origin);
    this.end += bytes.length;
    this.index();
  }

  /** Drops `count` lines from the top; returns how many rows went. */
  dropLines(count: number): number {
    return this.dropRows(this.firstRowOf(this.firstLine + count));
  }

  /**
   * Drops lines from the top until at most `maxBytes` and `maxLines` are left, and the start of the
   * last line when it alone is longer; returns how many rows went.
   */
  dropTo(maxBytes: number, maxLines: number): number {
    const last = this.length - 1;
    let row = this.firstRow((r) => this.end - this.starts.at(r) <= maxBytes);
    row = Math.max(row, this.firstRowOf(this.next - maxLines));
    if (row === 0 || last < 0) return 0;
    if (row <= last && this.columns.at(row) > 0) {
      const nextLine = this.firstRowOf(this.lines.at(row) + 1);
      if (nextLine <= last) row = nextLine;
    }
    return this.dropRows(row);
  }

  /**
   * Takes back what was appended after the last line break; false, and nothing goes, when no whole
   * line is held.
   */
  dropOpenLine(): boolean {
    if (this.lineCount < (this.open ? 2 : 1)) return false;
    if (this.open) {
      const row = this.firstRowOf(--this.next);
      this.indexed = this.starts.at(row);
      for (const numbers of [this.starts, this.lines, this.columns]) numbers.truncate(row);
      this.open = false;
    }
    this.end = this.indexed;
    return true;
  }

  /** The last row always stays: appended text may go on with it. */
  private dropRows(count: number): number {
    const dropped = Math.min(count, this.length - 1);
    if (dropped <= 0) return 0;
    this.starts.drop(dropped);
    this.lines.drop(dropped);
    this.columns.drop(dropped);
    this.from = this.starts.at(0);
    return dropped;
  }

  /** The first row that `matches`, which holds from some row on; `length` when none does. */
  private firstRow(matches: (row: number) => boolean): number {
    let low = 0;
    let high = this.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (matches(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  private firstRowOf(line: number): number {
    return this.firstRow((row) => this.lines.at(row) >= line);
  }

  /** The line of a row. */
  lineOf(row: number): number {
    return this.lines.at(row);
  }

  /** The column a row starts at: 0 for a line's first row, the only one with a number. */
  columnOf(row: number): number {
    return this.columns.at(row);
  }

  /**
   * The row that holds a place, and the offset in it, which may lie past the row's text. A place
   * before the held text gives its start, one after the last line the row after the last one.
   */
  rowOf(line: number, column: number): RowPlace {
    if (line < this.firstLine) return { row: 0, offset: 0 };
    if (line >= this.next) return { row: this.length, offset: 0 };
    const after = this.firstRow((row) => this.lines.at(row) > line || (this.lines.at(row) === line && this.columns.at(row) > column));
    const row = Math.max(0, after - 1);
    return { row, offset: Math.max(0, column - this.columns.at(row)) };
  }

  private decode(from: number, to: number): string {
    return decoder.decode(this.bytes.subarray(from - this.origin, to - this.origin));
  }

  private endOf(row: number): number {
    return row + 1 < this.length ? this.starts.at(row + 1) : this.indexed;
  }

  /** The text of a row, without the line break. */
  text(row: number): string {
    const start = this.starts.at(row);
    let end = this.endOf(row);
    const byteBefore = (at: number): number => (at > start ? this.bytes[at - 1 - this.origin]! : -1);
    if (byteBefore(end) === LF) end--;
    if ((row + 1 === this.length || this.lines.at(row + 1) !== this.lines.at(row)) && byteBefore(end) === CR) end--;
    return this.decode(start, end);
  }

  /**
   * The text between two places, as copying gives it: the rows of one line joined, lines joined by
   * `\n`, a `\r` at a line's end dropped.
   */
  slice(from: TextPlace, to: TextPlace): string {
    const first = this.rowOf(from.line, from.column);
    const last = this.rowOf(to.line, to.column);
    if (first.row >= this.length || last.row < first.row) return '';
    const tail = last.row < this.length ? this.text(last.row).slice(0, last.offset) : '';
    if (first.row === last.row) return tail.slice(first.offset);
    const end = last.row < this.length ? this.starts.at(last.row) : this.indexed;
    const offset = Math.min(first.offset, this.text(first.row).length);
    return this.decode(this.starts.at(first.row), end).slice(offset).replace(/\r\n/g, '\n') + tail;
  }

  /** All the held text, as `slice` gives it. */
  all(): string {
    return this.slice({ line: this.firstLine, column: 0 }, { line: this.next, column: 0 });
  }

  /**
   * The text of the rows from `row` on, as many as fit in `maxBytes` and at least one, with their
   * line breaks as they are; `next` is the row after them.
   */
  chunk(row: number, maxBytes: number): { text: string; next: number } {
    const start = this.starts.at(row);
    const next = Math.max(row + 1, this.firstRow((r) => this.endOf(r) - start > maxBytes));
    return { text: this.decode(start, this.endOf(next - 1)), next };
  }

  /** Wraps lines at a width in cells (tabs to the next stop of 8, wide characters 2), or not. */
  setWrap(columns: number | null): void {
    const wrap = columns === null ? null : Math.max(1, columns);
    if (wrap === this.wrapAt) return;
    this.wrapAt = wrap;
    if (this.length === 0) return;
    const line = this.lines.at(0);
    const column = this.columns.at(0);
    this.starts.clear();
    this.lines.clear();
    this.columns.clear();
    this.indexed = this.from;
    this.next = line;
    this.startLine(this.from, column);
    this.index();
  }

  private pushRow(start: number, line: number, column: number): void {
    this.starts.push(start);
    this.lines.push(line);
    this.columns.push(column);
    this.cells = 0;
    this.units = 0;
  }

  private startLine(start: number, column = 0): void {
    this.pushRow(start, this.next++, column);
    this.open = true;
  }

  /** Goes on with the last line in a new row at `at`, after `units` of the last row; returns `at`. */
  private continueLine(at: number, units: number): number {
    const last = this.length - 1;
    this.pushRow(at, this.lines.at(last), this.columns.at(last) + units);
    return at;
  }

  /** Indexes the bytes appended since the last time. */
  private index(): void {
    const to = this.origin + wholeEnd(this.bytes, this.indexed - this.origin, this.end - this.origin);
    if (this.wrapAt === null) this.indexLines(to);
    else this.indexWrapped(to, this.wrapAt);
    this.indexed = to;
  }

  private indexLines(to: number): void {
    const { bytes, origin } = this;
    const stop = to - origin;
    let at = this.indexed - origin;
    while (at < stop) {
      if (!this.open) this.startLine(at + origin);
      while (at < stop && bytes[at] !== LF) at++;
      for (let start = this.starts.at(this.length - 1) - origin; at - start > MAX_ROW_BYTES; ) {
        const cut = cutNear(bytes, start + MAX_ROW_BYTES);
        if (cut >= at) break;
        start = this.continueLine(cut + origin, unitsOf(bytes, start, cut)) - origin;
      }
      if (at < stop) {
        this.open = false;
        at++;
      }
    }
  }

  private indexWrapped(to: number, wrap: number): void {
    const { bytes, origin } = this;
    const stop = to - origin;
    for (let at = this.indexed - origin; at < stop; ) {
      if (!this.open) this.startLine(at + origin);
      // Most text is plain ASCII: as much of it as the row takes, at once.
      const plain = Math.min(stop, at + wrap - this.cells, this.starts.at(this.length - 1) - origin + MAX_ROW_BYTES);
      const before = at;
      while (at < plain && bytes[at]! >= 0x20 && bytes[at]! < 0x7f) at++;
      this.cells += at - before;
      this.units += at - before;
      if (at === stop) break;
      const size = readChar(bytes, at, stop);
      if (codePoint === LF) this.open = false;
      else {
        const tab = codePoint === TAB;
        const cells = tab ? 1 : codePoint === CR ? 0 : cellsOf(codePoint);
        const start = this.starts.at(this.length - 1) - origin;
        const longest = MAX_ROW_BYTES + (codePoint === CR ? 1 : 0);
        if (at > start && (this.cells + cells > wrap || at + size - start > longest)) this.continueLine(at + origin, this.units);
        // A tab at a row's end goes on past the edge, where nothing is drawn.
        this.cells = tab ? Math.min(wrap, this.cells + TAB_CELLS - (this.cells % TAB_CELLS)) : this.cells + cells;
        this.units += codePoint > 0xffff ? 2 : 1;
      }
      at += size;
    }
  }
}
