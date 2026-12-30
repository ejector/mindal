// Draws a text page's rows: only those in view, and a screen around them, are in the document; the
// document itself scrolls. A selection is kept as places in the text, and the rows that hold its
// ends stay in the document, so it goes on over any distance; copying takes the text from
// `TextRows`. A page without a size (its pane is not shown) draws and scrolls nothing until it has one.
import type { HighlightRun } from './text-highlight';
import { RowGeometry } from './row-geometry';
import { TextRows, type TextPlace } from './text-rows';

/** A row's height in text sizes. */
const LINE_HEIGHT = 1.4;

/** Where the view is: the place of the row at its top, and how far the view's top lies below that row's. */
interface ViewPlace {
  place: TextPlace;
  offset: number;
  left: number;
}

interface Selected {
  anchor: TextPlace;
  focus: TextPlace;
}

/** The marked place: a line, and a column in it. Both counted from 0. */
export interface Mark {
  line: number;
  column: number | null;
}

/** A drawn row. */
interface RowElement {
  line: number;
  column: number;
  readonly element: HTMLElement;
  readonly number: HTMLElement;
  readonly code: HTMLElement;
  /** What `code` shows, and its colours; null while it is new. */
  text: string | null;
  colours: string;
}

export interface RowViewOptions {
  /** The number shown for a line, null while it is not known. */
  numberOf(line: number): number | null;
  /** The colours of a piece of a line that starts at `column`; the runs' starts are columns of the line. */
  runs(line: number, column: number, text: string): HighlightRun[];
  /**
   * The height that the page's bottom line covers when it shows: the last rows scroll up to above it.
   * It is the same while the line is hidden, so that a scroll which hides it moves no text.
   */
  covered(): number;
  /** Whether the view stays at the text's end, whatever its size and its text become. */
  staysAtEnd(): boolean;
  /** The user scrolled: to the text's end, or up or down to another place. */
  userScrolled(to: 'end' | 'up' | 'down'): void;
}

function before(a: TextPlace, b: TextPlace): boolean {
  return a.line < b.line || (a.line === b.line && a.column < b.column);
}

function same(a: TextPlace, b: TextPlace): boolean {
  return a.line === b.line && a.column === b.column;
}

function div(className: string, parent: HTMLElement): HTMLDivElement {
  const element = document.createElement('div');
  element.className = className;
  parent.append(element);
  return element;
}

export class RowView {
  /** As high as the whole text. */
  private readonly canvas: HTMLElement;
  /** The drawn rows, laid at the view's place in `canvas`. */
  private readonly block: HTMLElement;
  private readonly page = document.documentElement;

  private rows = new TextRows();
  private readonly drawn = new Map<string, RowElement>();
  private readonly elements = new WeakMap<Element, RowElement>();
  private rowHeight = 18;
  private geometry = new RowGeometry(this.rowHeight, 0, 0);
  /** The widest rows drawn so far: the page keeps their width, so scrolling sideways stays put. */
  private width = 0;

  private at: ViewPlace = { place: { line: 0, column: 0 }, offset: 0, left: 0 };
  /**
   * The scroll position the page itself left or the user was last seen at, and the page's height
   * then: another position at the same height is the user's scrolling.
   */
  private known = { scroll: 0, height: 0 };
  /** Whether the text is being changed: what is drawn meanwhile would be of two texts. */
  private updating = false;
  private mark: Mark | null = null;
  /** Whether a mouse button is down: a drag may be selecting. */
  private pressed = false;
  /** The place to go to once the page has a size. */
  private goal: Mark | null = null;

  constructor(
    parent: HTMLElement,
    private readonly options: RowViewOptions,
  ) {
    this.canvas = div('text', parent);
    this.block = div('rows', this.canvas);
    document.addEventListener('scroll', () => this.scrolled());
    window.addEventListener('resize', () => this.resized());
    // New colours replace a row's text, and the selection in it is then set again, which ends a
    // drag's selecting in Chromium: colours that come meanwhile are drawn after the drag.
    document.addEventListener('mousedown', () => (this.pressed = true));
    for (const end of ['mouseup', 'dragend', 'blur'] as const) {
      window.addEventListener(end, () => {
        if (!this.pressed) return;
        this.pressed = false;
        this.redraw(true);
      });
    }
    document.addEventListener('selectstart', (event) => {
      // Select All (the key and the menu's role) starts at the body, which the text covers, so that
      // no press of the mouse starts there.
      if (event.target !== document.body) return;
      event.preventDefault();
      this.selectAll();
    });
    // The rows of the selection's ends stay, those of its earlier ends go.
    document.addEventListener('selectionchange', () => this.redraw(false));
    document.addEventListener('copy', (event) => {
      const text = this.selectedText();
      if (text === '' || !event.clipboardData) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    });
    document.addEventListener('dragstart', (event) => event.dataTransfer?.setData('text/plain', this.selectedText()));
  }

  private get hasSize(): boolean {
    return this.page.clientHeight > 0 && this.page.clientWidth > 0;
  }

  /** Takes a new font size; the row at the view's top stays there. */
  setFont(family: string, size: number): void {
    const from = this.whereNow(0);
    document.body.style.fontFamily = family;
    document.body.style.fontSize = `${size}px`;
    this.rowHeight = Math.ceil(size * LINE_HEIGHT);
    document.body.style.lineHeight = `${this.rowHeight}px`;
    this.forgetWidth();
    this.goBack({ ...from, offset: Math.min(from.offset, this.rowHeight - 1) });
  }

  /**
   * Shows another text in place of the held one. The view stays at its line, the selection too when
   * its text is still the same. `shift` is what a line's index grew by for the same number; the
   * mark is the caller's to place (`setMark`).
   */
  replace(rows: TextRows, shift: number): void {
    this.noticeBeforeUpdate();
    const from = this.whereNow(0);
    const selected = this.selected();
    const text = selected && this.textOf(selected);
    const moved = (place: TextPlace): TextPlace => ({ line: Math.max(0, place.line + shift), column: place.column });
    if (shift !== 0) this.dropRows(() => true);
    this.rows = rows;
    if (this.goal) this.goal = { ...this.goal, line: this.goal.line + shift };
    if (from.left === 0) this.forgetWidth();
    const kept = selected && { anchor: moved(selected.anchor), focus: moved(selected.focus) };
    const stays = kept !== null && this.textOf(kept) === text;
    this.goBack({ ...from, place: moved(from.place) }, stays ? kept : null);
    if (selected && !stays) document.getSelection()?.removeAllRanges();
  }

  /** Text was appended, and `dropped` rows left the top. */
  grown(dropped: number): void {
    this.noticeBeforeUpdate();
    this.goBack(this.whereNow(dropped));
  }

  /** Draws the rows again where their numbers or colours changed. */
  refresh(): void {
    if (!this.updating) this.redraw(true);
  }

  /** Marks another place, or none, from the next drawing on. */
  setMark(mark: Mark | null): void {
    this.mark = mark;
  }

  /** Scrolls to a place, at once or once the page has a size, and marks it. */
  goTo(place: Mark, marked: boolean): void {
    this.mark = marked ? place : null;
    this.goal = place;
    if (this.hasSize) this.reachGoal();
  }

  private selectAll(): void {
    if (this.rows.length === 0) return;
    this.redraw(false, { anchor: { line: this.rows.firstLine, column: 0 }, focus: this.endOfRow(this.rows.length - 1) });
  }

  // -------------------------------------------------------------------------------------------
  // The view's place

  /** The view's place now, in rows of which `dropped` have left the top since they were drawn. */
  private whereNow(dropped: number): ViewPlace {
    if (!this.hasSize || this.geometry.rowCount === 0 || this.goal) return this.at;
    const top = this.geometry.topAt(this.page.scrollTop);
    const row = this.geometry.rowAt(top);
    const now = Math.max(0, Math.min(this.rows.length - 1, row - dropped));
    return { place: this.startOfRow(now), offset: top - this.geometry.rowTop(row), left: this.page.scrollLeft };
  }

  private get isAtEnd(): boolean {
    return this.geometry.scrollAt(this.geometry.maxTop) - this.page.scrollTop < 1;
  }

  /**
   * Tells when the user scrolled up or down since the last look. The page's own positions are known,
   * and one that came with another height is the browser's: a `resize` event follows.
   */
  private noticeScroll(): void {
    if (!this.hasSize || this.goal || this.page.clientHeight !== this.known.height) return;
    const scroll = this.page.scrollTop;
    if (Math.abs(scroll - this.known.scroll) < 1) return;
    const to = this.isAtEnd ? 'end' : scroll < this.known.scroll ? 'up' : 'down';
    this.known.scroll = scroll;
    this.options.userScrolled(to);
  }

  /** A scroll whose event is still to come counts before the text changes under it. */
  private noticeBeforeUpdate(): void {
    this.updating = true;
    this.noticeScroll();
    this.updating = false;
  }

  /** Measures the page anew and has the view at a place, or at the end it stays at, with the rows drawn. */
  private goBack(at: ViewPlace, selected?: Selected | null): void {
    this.at = at;
    if (!this.hasSize) return;
    const last = Math.max(0, this.rows.length - 1);
    const row = Math.min(last, this.rows.rowOf(at.place.line, at.place.column).row);
    this.drawAt(() => (this.options.staysAtEnd() ? this.geometry.maxTop : this.geometry.rowTop(row) + at.offset), selected);
    if (this.page.scrollLeft !== at.left) this.page.scrollLeft = at.left;
    this.at = this.whereNow(0);
  }

  private measure(): void {
    const covered = this.options.covered();
    this.canvas.style.marginBottom = `${covered}px`;
    this.page.style.scrollPaddingBottom = `${covered}px`;
    this.geometry = new RowGeometry(this.rowHeight, this.rows.length, this.page.clientHeight - covered);
    this.canvas.style.height = `${this.geometry.canvasHeight}px`;
  }

  /**
   * Whether the view still has the height it was measured with. The page gets no event when the
   * rows' width brings or takes a scrollbar along.
   */
  private get isMeasured(): boolean {
    return this.page.clientHeight - this.options.covered() === this.geometry.viewHeight;
  }

  /** Measures the page anew and draws it at a top, again when the drawn rows changed the view's height. */
  private drawAt(top: () => number, selected?: Selected | null): void {
    // At most: a scrollbar goes with the old rows, and a row that the higher view shows brings one back.
    for (let tries = 0; tries < 3; tries++) {
      this.measure();
      this.scrollTo(top());
      this.draw(true, selected);
      if (this.isMeasured) break;
    }
    this.known = { scroll: this.page.scrollTop, height: this.page.clientHeight };
  }

  /** Draws where the view is; when its height changed, the page's end stays its end, any other row its place. */
  private redraw(all: boolean, selected?: Selected): void {
    this.noticeScroll();
    this.draw(all, selected);
    const stays = this.options.staysAtEnd();
    if (!this.hasSize || (this.isMeasured && (!stays || this.isAtEnd))) return;
    const { maxTop } = this.geometry;
    if (stays) this.drawAt(() => this.geometry.maxTop);
    else if (maxTop > 0 && !this.goal && this.geometry.topAt(this.page.scrollTop) >= maxTop) this.drawAt(() => this.geometry.maxTop);
    else this.goBack(this.whereNow(0));
  }

  private scrollTo(top: number): void {
    const scroll = this.geometry.scrollAt(top);
    // Chromium keeps scroll positions in device pixels: the same place is not set again.
    if (Math.abs(this.page.scrollTop - scroll) >= 1) this.page.scrollTop = scroll;
  }

  private scrolled(): void {
    if (!this.hasSize) return;
    this.redraw(false);
    this.at = this.whereNow(0);
  }

  /** The page has another size: its first one, or its pane was hidden, shown or resized. */
  private resized(): void {
    if (!this.hasSize) return;
    if (this.goal) this.reachGoal();
    else this.goBack(this.at);
  }

  private reachGoal(): void {
    const goal = this.goal;
    if (!goal || this.rows.length === 0) return;
    this.goal = null;
    const { row, offset } = this.rows.rowOf(goal.line, goal.column ?? 0);
    this.page.scrollLeft = 0;
    this.drawAt(() => this.geometry.centred(row));
    if (goal.column !== null) this.showSideways(row, offset);
    this.at = this.whereNow(0);
  }

  /** Scrolls sideways when the character at an offset of a drawn row is out of view. */
  private showSideways(row: number, offset: number): void {
    const drawn = this.drawnRow(row);
    if (!drawn) return;
    const { left, right } = characterRange(drawn.code, offset).getBoundingClientRect();
    const start = drawn.number.getBoundingClientRect().right;
    const end = this.page.clientWidth;
    if (left < start || right > end) this.page.scrollLeft += left - (start + end) / 2;
  }

  // -------------------------------------------------------------------------------------------
  // Drawing

  private drawnRow(row: number): RowElement | undefined {
    return this.drawn.get(`${this.rows.lineOf(row)}:${this.rows.columnOf(row)}`);
  }

  private dropRows(goes: (key: string) => boolean): void {
    for (const [key, { element }] of this.drawn) {
      if (!goes(key)) continue;
      element.remove();
      this.drawn.delete(key);
    }
  }

  /**
   * Draws the rows at the scroll position; `all` draws those already there again too. The selection
   * stays in its places: the document's own one, or `selected`.
   */
  private draw(all: boolean, selected: Selected | null = this.selected()): void {
    if (!this.hasSize) return;
    const { geometry, rows } = this;
    const scroll = this.page.scrollTop;
    const top = geometry.topAt(scroll);
    const { from, to } = geometry.rowsAt(top);
    const wanted: number[] = [];
    for (let row = from; row < to; row++) wanted.push(row);
    if (selected && rows.length > 0) {
      for (const place of [selected.anchor, selected.focus]) {
        const row = Math.min(rows.length - 1, rows.rowOf(place.line, place.column).row);
        if (!wanted.includes(row)) wanted.push(row);
      }
      wanted.sort((a, b) => a - b);
    }

    const keys = new Set(wanted.map((row) => `${rows.lineOf(row)}:${rows.columnOf(row)}`));
    this.dropRows((key) => !keys.has(key));
    this.setDigits();
    this.block.style.top = `${scroll + geometry.rowTop(from) - top}px`;
    let next = this.block.firstChild;
    for (const row of wanted) {
      let drawn = this.drawnRow(row);
      const isNew = !drawn;
      if (!drawn) {
        drawn = this.newRow(row);
        this.block.insertBefore(drawn.element, next);
      } else next = drawn.element.nextSibling;
      if (isNew || all) this.fill(drawn, row);
      // A row that only holds an end of the selection lies at its own place, out of the others' way.
      const far = row < from || row >= to;
      drawn.element.classList.toggle('far', far);
      drawn.element.style.top = far ? `${geometry.scrollAt(geometry.rowTop(row)) - scroll - geometry.rowTop(from) + top}px` : '';
    }
    this.keepWidth();
    this.drawMark();
    if (selected) this.select(selected);
  }

  private newRow(row: number): RowElement {
    const element = document.createElement('div');
    element.className = 'row';
    const number = document.createElement('span');
    number.className = 'number';
    const code = document.createElement('span');
    code.className = 'code';
    element.append(number, code);
    const drawn: RowElement = { line: this.rows.lineOf(row), column: this.rows.columnOf(row), element, number, code, text: null, colours: '' };
    this.drawn.set(`${drawn.line}:${drawn.column}`, drawn);
    this.elements.set(element, drawn);
    return drawn;
  }

  /** Puts a row's number, mark, text and colours into its element, touching only what changed. */
  private fill(drawn: RowElement, row: number): void {
    const { line, column, element, number, code } = drawn;
    element.classList.toggle('marked', this.mark?.line === line);
    const shown = column === 0 ? String(this.options.numberOf(line) ?? '') : '';
    if (number.dataset.number !== shown) number.dataset.number = shown;

    const text = this.rows.text(row);
    const runs = this.options.runs(line, column, text);
    const colours = runs.map((run) => `${run.start} ${run.length} ${run.className}`).join();
    if (drawn.text === text && (drawn.colours === colours || this.pressed)) return;
    drawn.text = text;
    drawn.colours = colours;
    const nodes: Node[] = [];
    let at = 0;
    for (const run of runs) {
      const start = run.start - column;
      if (start > at) nodes.push(new Text(text.slice(at, start)));
      const span = document.createElement('span');
      span.className = run.className;
      span.textContent = text.slice(start, start + run.length);
      nodes.push(span);
      at = start + run.length;
    }
    if (at < text.length) nodes.push(new Text(text.slice(at)));
    // An empty line needs something that a selection can start and end at.
    if (text === '') nodes.push(document.createElement('br'));
    code.replaceChildren(...nodes);
  }

  /** The numbers' width: that of the last one, at least three digits. */
  private setDigits(): void {
    const last = this.options.numberOf(Math.max(0, this.rows.nextLine - 1)) ?? this.rows.nextLine;
    const digits = String(Math.max(3, String(last).length));
    if (this.block.style.getPropertyValue('--digits') !== digits) this.block.style.setProperty('--digits', digits);
  }

  private forgetWidth(): void {
    this.width = 0;
    this.block.style.minWidth = '';
  }

  private keepWidth(): void {
    const width = this.block.offsetWidth;
    if (width <= this.page.clientWidth || width <= this.width) return;
    this.width = width;
    this.block.style.minWidth = `max(100%, ${width}px)`;
  }

  /** Marks the column asked for: one character. */
  private drawMark(): void {
    CSS.highlights.delete('column');
    if (this.mark === null || this.mark.column === null || this.rows.length === 0) return;
    const { row, offset } = this.rows.rowOf(this.mark.line, this.mark.column);
    if (row >= this.rows.length) return;
    const drawn = this.drawnRow(row);
    if (drawn) CSS.highlights.set('column', new Highlight(characterRange(drawn.code, offset)));
  }

  // -------------------------------------------------------------------------------------------
  // Selection

  private startOfRow(row: number): TextPlace {
    return { line: this.rows.lineOf(row), column: this.rows.columnOf(row) };
  }

  private endOfRow(row: number): TextPlace {
    return { line: this.rows.lineOf(row), column: this.rows.columnOf(row) + this.rows.text(row).length };
  }

  /** The document's selection as places, null without one. */
  private selected(): Selected | null {
    const selection = document.getSelection();
    if (!selection || !selection.anchorNode || !selection.focusNode || this.drawn.size === 0) return null;
    if (!this.canvas.contains(selection.anchorNode) && !this.canvas.contains(selection.focusNode)) return null;
    return { anchor: this.placeAt(selection.anchorNode, selection.anchorOffset), focus: this.placeAt(selection.focusNode, selection.focusOffset) };
  }

  /** The place of a point of the document: one between rows is the start of the next one. */
  private placeAt(node: Node, offset: number): TextPlace {
    const point = new Range();
    point.setStart(node, offset);
    let last: TextPlace = { line: 0, column: 0 };
    for (const element of this.block.children) {
      const { line, column, code } = this.elements.get(element)!;
      const text = new Range();
      text.selectNodeContents(code);
      if (point.compareBoundaryPoints(Range.START_TO_START, text) <= 0) return { line, column };
      if (point.compareBoundaryPoints(Range.END_TO_START, text) <= 0) {
        text.setEnd(node, offset);
        return { line, column: column + text.toString().length };
      }
      last = { line, column: column + code.textContent!.length };
    }
    return last;
  }

  /** The point of the document at a place whose row is drawn. */
  private pointAt(place: TextPlace): [Node, number] | null {
    if (this.rows.length === 0) return null;
    const found = this.rows.rowOf(place.line, place.column);
    const past = found.row >= this.rows.length;
    const drawn = this.drawnRow(past ? this.rows.length - 1 : found.row);
    return drawn ? textPoint(drawn.code, past ? Infinity : found.offset) : null;
  }

  /** Has the document's selection at two places whose rows are drawn; does nothing when it is there. */
  private select(selected: Selected): void {
    const now = this.selected();
    if (now && same(now.anchor, selected.anchor) && same(now.focus, selected.focus)) return;
    const anchor = this.pointAt(selected.anchor);
    const focus = this.pointAt(selected.focus);
    if (anchor && focus) document.getSelection()?.setBaseAndExtent(...anchor, ...focus);
  }

  private textOf({ anchor, focus }: Selected): string {
    return before(focus, anchor) ? this.rows.slice(focus, anchor) : this.rows.slice(anchor, focus);
  }

  private selectedText(): string {
    const selected = this.selected();
    return selected ? this.textOf(selected) : '';
  }
}

/** The point at an offset of an element's text, at most its end. */
function textPoint(element: HTMLElement, offset: number): [Node, number] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let last: Node | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent!.length;
    if (offset <= length) return [node, offset];
    offset -= length;
    last = node;
  }
  return last ? [last, last.textContent!.length] : [element, 0];
}

/** The range of the character at an offset of an element's text; empty at its end. */
function characterRange(element: HTMLElement, offset: number): Range {
  const size = (element.textContent!.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
  const range = new Range();
  range.setStart(...textPoint(element, offset));
  range.setEnd(...textPoint(element, offset + size));
  return range;
}
