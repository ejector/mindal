// Plain text search in the held rows, upper and lower case the same: in slices with a pause between
// them, so the page stays responsive, and going on where it stopped when text is appended. No DOM.
import { MAX_ROW_BYTES, type TextPlace, type TextRows } from './text-rows';

/** The most matches kept, the first ones; a search that finds more says so (`more`). */
export const MAX_MATCHES = 1_000_000;

/** How much text is searched before a pause. */
const SLICE_BYTES = 1024 * 1024;

/** A match lies in one line; `column` and `length` are in UTF-16 units. */
export interface TextMatch {
  line: number;
  column: number;
  length: number;
}

export interface TextSearchOptions {
  /** The rows held now: the object changes when the file is read again. */
  rows(): TextRows;
  /** Called after each slice that found something, and when a search starts and ends. */
  changed(): void;
  pause?(): Promise<void>;
  maxMatches?: number;
  sliceBytes?: number;
}

/** The query as a regular expression that matches its characters only. */
export function queryPattern(query: string): RegExp {
  return new RegExp(query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'giu');
}

export class TextSearch {
  private readonly lines: number[] = [];
  private readonly columns: number[] = [];
  private readonly lengths: number[] = [];
  private query = '';
  /** Where the search goes on: everything before it is searched. */
  private at: TextPlace = { line: 0, column: 0 };
  /** The search under way; another query or other rows make it stale. */
  private running: object | null = null;
  private full = false;

  private readonly pause: () => Promise<void>;
  private readonly maxMatches: number;
  private readonly sliceBytes: number;

  constructor(private readonly options: TextSearchOptions) {
    this.pause = options.pause ?? (() => new Promise((resolve) => setTimeout(resolve)));
    this.maxMatches = options.maxMatches ?? MAX_MATCHES;
    this.sliceBytes = options.sliceBytes ?? SLICE_BYTES;
  }

  /** The number of matches found so far. */
  get count(): number {
    return this.lines.length;
  }

  /** Whether the text has more matches than are kept. */
  get more(): boolean {
    return this.full;
  }

  /** Whether text is still being searched. */
  get searching(): boolean {
    return this.running !== null;
  }

  match(index: number): TextMatch {
    return { line: this.lines[index]!, column: this.columns[index]!, length: this.lengths[index]! };
  }

  /** The index of the first match at or after a place; `count` when there is none. */
  indexFrom({ line, column }: TextPlace): number {
    let low = 0;
    let high = this.count;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.lines[middle]! > line || (this.lines[middle] === line && this.columns[middle]! >= column)) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  /** Searches all the rows, dropping an earlier search; resolves when it ends or is dropped. */
  async start(query: string): Promise<void> {
    this.query = query;
    this.running = null;
    this.forget(this.count);
    this.full = false;
    this.at = { line: this.options.rows().firstLine, column: 0 };
    if (query === '') this.options.changed();
    else await this.run(true);
  }

  /** The file was read again: the same query over the new rows. */
  async restart(): Promise<void> {
    if (this.query !== '') await this.start(this.query);
  }

  /**
   * Rows were appended, and some perhaps dropped from the top or a cut line from the end: only the
   * new text is searched.
   */
  async grown(): Promise<void> {
    if (this.query === '') return;
    const rows = this.options.rows();
    if (this.at.line >= rows.nextLine) this.at = { line: rows.nextLine, column: 0 };
    const gone = this.indexFrom({ line: rows.nextLine, column: 0 });
    if (gone < this.count) {
      for (const list of [this.lines, this.columns, this.lengths]) list.length = gone;
      this.options.changed();
    }
    const kept = this.indexFrom({ line: rows.firstLine, column: rows.length === 0 ? 0 : rows.columnOf(0) });
    if (kept > 0) {
      this.forget(kept);
      this.options.changed();
    }
    await this.run();
  }

  /** Forgets the first matches. */
  private forget(count: number): void {
    for (const list of [this.lines, this.columns, this.lengths]) list.splice(0, count);
  }

  /** Searches up to the end; `tells` that the search is under way, before anything is found. */
  private async run(tells = false): Promise<void> {
    if (this.running || this.query === '') return;
    const token = {};
    this.running = token;
    if (tells) this.options.changed();
    const pattern = queryPattern(this.query);
    for (;;) {
      const before = this.count;
      if (!this.searchSlice(pattern)) break;
      if (this.count > before) this.options.changed();
      await this.pause();
      if (this.running !== token) return;
    }
    this.running = null;
    this.options.changed();
  }

  /** Searches the next slice; false when there is nothing more to search for now. */
  private searchSlice(pattern: RegExp): boolean {
    const rows = this.options.rows();
    const { row, offset } = rows.rowOf(this.at.line, this.at.column);
    if (row >= rows.length) return false;
    // Always enough to go on past the row's start and the part searched twice (3 bytes a unit at most).
    const { text, next } = rows.chunk(row, Math.max(this.sliceBytes, 3 * this.query.length + 5 * MAX_ROW_BYTES));
    let line = rows.lineOf(row);
    // The offset in `text` where column 0 of `line` is (or would be).
    let lineStart = -rows.columnOf(row);
    let searched = offset;
    let nextBreak = text.indexOf('\n');
    pattern.lastIndex = offset;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      while (nextBreak !== -1 && nextBreak < match.index) {
        line++;
        lineStart = nextBreak + 1;
        nextBreak = text.indexOf('\n', lineStart);
      }
      if (this.count >= this.maxMatches) {
        this.full = true;
        this.at = { line, column: match.index - lineStart };
        return false;
      }
      this.lines.push(line);
      this.columns.push(match.index - lineStart);
      this.lengths.push(match[0].length);
      searched = pattern.lastIndex;
    }
    this.full = false;
    for (; nextBreak !== -1; nextBreak = text.indexOf('\n', lineStart)) {
      line++;
      lineStart = nextBreak + 1;
    }
    // A match may lie across the end of the slice when its line goes on: its start is searched again.
    const again = Math.max(searched, lineStart, text.length - this.query.length + 1);
    this.at = { line, column: Math.min(again, text.length) - lineStart };
    return next < rows.length;
  }
}
