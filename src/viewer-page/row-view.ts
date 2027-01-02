// Draws a text page's rows: only those in view, and a screen around them, are in the document; the
// document itself scrolls. A selection is kept as places in the text, and the rows that hold its
// ends stay in the document, so it goes on over any distance; copying takes the text from
// `TextRows`. A page without a size (its pane is not shown) draws and scrolls nothing until it has one.
// Lines run off the right edge, or are wrapped at the page's width.
import type { HighlightRun } from './text-highlight';
import { RowGeometry, rowHeightOf, ShownTop } from './row-geometry';
import { TextRows, type TextPlace } from './text-rows';
import type { TextMatch } from './text-search';

/** The cells beside a row's number and its text: the paddings of `.number` and `.code`. */
const PADDING_CELLS = 5.5;

/** Lines are wrapped no narrower than this. */
const MIN_WRAP = 20;

/** A larger text is wrapped anew only once the page's width has stayed the same for a moment: it takes up to 0.25 s. */
const QUICK_WRAP_BYTES = 2 * 1024 * 1024;
const WRAP_WAIT_MS = 150;

/** Of a row with more characters only the matches near the page's width are marked: thousands of marks take seconds. */
const LONG_ROW = 400;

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
  /** Whether a tab at the text's end is drawn without a width. */
  lastTab: boolean;
}

export interface RowViewOptions {
  /** The number shown for a line, null while it is not known. */
  numberOf(line: number): number | null;
  /** The colours of a piece of a line that starts at `column`; the runs' starts are columns of the line. */
  runs(line: number, column: number, text: string): HighlightRun[];
  /** The matches of the search in a piece of a line, those that only reach into it too. */
  matches(line: number, from: number, to: number): TextMatch[];
  /** The search's current match. */
  current(): TextMatch | null;
  /**
   * The heights that the search field and the bottom line cover: the first rows scroll down to below
   * the one, the last ones up to above the other.
   */
  covered(): { top: number; bottom: number };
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

/** Has a named CSS highlight at some ranges, none when there are none. */
function setHighlight(name: string, ranges: AbstractRange[], priority: number): void {
  if (ranges.length === 0) {
    CSS.highlights.delete(name);
    return;
  }
  const highlight = new Highlight();
  for (const range of ranges) highlight.add(range);
  highlight.priority = priority;
  CSS.highlights.set(name, highlight);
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
  /** 100 cells of the text's grid, to tell a cell's width by. */
  private readonly cells: HTMLElement;
  private readonly page = document.documentElement;

  private rows = new TextRows();
  private readonly drawn = new Map<string, RowElement>();
  private readonly elements = new WeakMap<Element, RowElement>();
  private rowHeight = 18;
  private geometry = new RowGeometry(this.rowHeight, 0, 0);
  private readonly shown = new ShownTop();
  /** The widest rows drawn so far: the page keeps their width, so scrolling sideways stays put. */
  private width = 0;

  private at: ViewPlace = { place: { line: 0, column: 0 }, offset: 0, left: 0 };
  /**
   * The scroll position the page itself left or the user was last seen at, and the page's height
   * then: another position at the same height is the user's scrolling. Height 0: the position is
   * nobody's, until the page puts the view at a place (`drawAt`).
   */
  private known = { scroll: 0, height: 0 };
  /** Whether the window said that the page's pane is hidden. */
  private isHidden = false;
  /** Whether a frame is asked for, to go to the view's place once its pane is shown. */
  private awaitsFrame = false;
  /** Whether the text is being changed: what is drawn meanwhile would be of two texts. */
  private updating = false;
  private mark: Mark | null = null;
  /** Whether a mouse button is down: a drag may be selecting. */
  private pressed = false;
  /** The place to go to once the page has a size. */
  private goal: Mark | null = null;
  private wraps = false;
  /** The width in cells a large text is to be wrapped at once the page's width has stayed, and whether it has. */
  private rewrap: { columns: number; timer: ReturnType<typeof setTimeout>; due: boolean } | null = null;

  constructor(
    parent: HTMLElement,
    private readonly options: RowViewOptions,
  ) {
    this.canvas = div('text', parent);
    this.block = div('rows', this.canvas);
    this.cells = div('cells', this.canvas);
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
    document.addEventListener('dragstart', (event) => {
      const text = this.selectedText();
      if (text !== '') event.dataTransfer?.setData('text/plain', text);
    });
    document.addEventListener('keydown', (event) => this.pageKey(event));
  }

  /**
   * Whether the page is laid out. In a pane hidden after it was shown the browser keeps the page's
   * size (`clientHeight`) and has its scroll position at 0, without an event: only its boxes are gone.
   */
  private get hasSize(): boolean {
    return !this.isHidden && this.page.clientHeight > 0 && this.page.clientWidth > 0 && this.page.getClientRects().length > 0;
  }

  /**
   * The page's pane is about to be hidden, or is shown again. The browser may leave a page shown
   * again at its top, which is no scroll of the user's: the view goes back to its place itself.
   */
  setHidden(hidden: boolean): void {
    if (hidden) this.noticeScroll();
    this.isHidden = hidden;
    if (!hidden) this.awaitFrame();
  }

  /**
   * The scroll position is not the user's until the view is at its place again. It goes there in the
   * next frame, which comes once the pane is shown: no event need come then.
   */
  private awaitFrame(): void {
    this.known.height = 0;
    if (this.awaitsFrame) return;
    this.awaitsFrame = true;
    requestAnimationFrame(() => {
      this.awaitsFrame = false;
      this.resized();
    });
  }

  /** Takes a new font size; the row at the view's top stays there. */
  setFont(family: string, size: number): void {
    const from = this.whereNow(0);
    document.body.style.fontFamily = family;
    document.body.style.fontSize = `${size}px`;
    this.rowHeight = rowHeightOf(size);
    document.body.style.lineHeight = `${this.rowHeight}px`;
    this.forgetWidth();
    this.goBack({ ...from, offset: Math.min(from.offset, this.rowHeight - 1) });
  }

  /**
   * Shows another text in place of the held one. The view stays at its line, the selection too when
   * its text is still the same. `shift` is what a line's index grew by for the same line; null when
   * that is not known: the view stays at its index then, and nothing is selected. The mark is the
   * caller's to place (`setMark`).
   */
  replace(rows: TextRows, shift: number | null): void {
    this.noticeBeforeUpdate();
    const from = this.whereNow(0);
    const selected = this.selected();
    const text = selected && this.textOf(selected);
    const moved = (place: TextPlace): TextPlace => ({ line: Math.max(0, place.line + (shift ?? 0)), column: place.column });
    if (shift !== 0) this.dropRows(() => true);
    this.rows = rows;
    if (this.goal) this.goal = { ...this.goal, line: this.goal.line + (shift ?? 0) };
    if (from.left === 0) this.forgetWidth();
    const kept = shift !== null && selected && { anchor: moved(selected.anchor), focus: moved(selected.focus) };
    const stays = kept && this.textOf(kept) === text;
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
    if (this.updating) return;
    // The numbers may take another width.
    if (this.wraps && this.hasSize && this.columns() !== this.rows.wrap) this.layoutChanged();
    else this.redraw(true);
  }

  /** What covers the page's top or bottom has another height: the text stays where it is. */
  layoutChanged(): void {
    this.noticeBeforeUpdate();
    this.goBack(this.whereNow(0));
  }

  get wrapping(): boolean {
    return this.wraps;
  }

  /** Wraps lines at the page's width, or lets them run off its edge; the line at the view's top stays there. */
  setWrapping(wraps: boolean): void {
    this.noticeBeforeUpdate();
    this.wraps = wraps;
    this.page.classList.toggle('wrapped', wraps);
    this.keepAt({ ...this.at, left: 0 });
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
    else this.awaitFrame();
  }

  /** Has a match in view, scrolling only when it is not. */
  reveal({ line, column, length }: TextMatch): void {
    this.goal = { line, column };
    if (!this.hasSize || this.rows.length === 0) return;
    this.goal = null;
    const { row, offset } = this.rows.rowOf(line, column);
    const { covered, viewHeight } = this.geometry;
    const top = this.geometry.rowTop(row) - this.shownTop;
    if (top < covered || top + this.rowHeight > viewHeight) this.drawAt(() => this.geometry.centred(row));
    else this.draw(false);
    this.showSideways(row, offset, length);
    this.at = this.whereNow(0);
  }

  /** Selects a match in the text. */
  select({ line, column, length }: TextMatch): void {
    this.redraw(false, { anchor: { line, column }, focus: { line, column: column + length } });
  }

  /** The selected text and its start, null without a selection. */
  get selection(): { text: string; from: TextPlace } | null {
    const selected = this.selected();
    if (!selected) return null;
    const { anchor, focus } = selected;
    return { text: this.textOf(selected), from: before(focus, anchor) ? focus : anchor };
  }

  private selectAll(): void {
    if (this.rows.length === 0) return;
    this.redraw(false, { anchor: { line: this.rows.firstLine, column: 0 }, focus: this.endOfRow(this.rows.length - 1) });
  }

  // -------------------------------------------------------------------------------------------
  // The view's place

  /** The place of the first row that shows, also of one that the search field covers a corner of. */
  get top(): TextPlace {
    if (!this.hasSize || this.rows.length === 0) return this.at.place;
    const { geometry } = this;
    // A row of which the larger part shows counts.
    const row = geometry.rowAt(this.shownTop + this.rowHeight / 2);
    return this.startOfRow(Math.min(row, this.rows.length - 1));
  }

  /** The top of the text that shows at the scroll position. */
  private get shownTop(): number {
    return this.shown.at(this.geometry, this.page.scrollTop);
  }

  /** The view's place now, in rows of which `dropped` have left the top since they were drawn. */
  private whereNow(dropped: number): ViewPlace {
    // Shown again and not yet put at a place (`awaitFrame`), the page is where the browser left it.
    if (!this.hasSize || this.known.height === 0 || this.geometry.rowCount === 0 || this.goal) return this.at;
    const top = this.shownTop;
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
    if (!this.hasSize) return this.awaitFrame();
    if (this.goal || this.page.clientHeight !== this.known.height) return;
    const scroll = this.page.scrollTop;
    if (Math.abs(scroll - this.known.scroll) < 1) return;
    const to = this.isAtEnd ? 'end' : scroll < this.known.scroll ? 'up' : 'down';
    this.known.scroll = scroll;
    this.at = this.whereNow(0);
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
    this.fitWrap();
    const last = Math.max(0, this.rows.length - 1);
    const row = Math.min(last, this.rows.rowOf(at.place.line, at.place.column).row);
    this.drawAt(() => (this.options.staysAtEnd() ? this.geometry.maxTop : this.geometry.rowTop(row) + at.offset), selected);
    if (this.page.scrollLeft !== at.left) this.page.scrollLeft = at.left;
    this.at = this.whereNow(0);
  }

  /**
   * `goBack` when only the page's size or the wrapping changed: the place stays the kept one also
   * where the view could not have it, so that many sizes in a row do not carry it away.
   */
  private keepAt(at: ViewPlace): void {
    this.goBack(at);
    if (!this.options.staysAtEnd()) this.at = at;
  }

  /** How many cells a wrapped row may take at the page's width. */
  private columns(): number {
    const cell = this.cells.getBoundingClientRect().width / 100;
    return Math.max(MIN_WRAP, Math.floor(this.page.clientWidth / cell - this.digits - PADDING_CELLS));
  }

  /** Has the rows wrapped at the page's width, or not wrapped; a large text once the width has stayed. */
  private fitWrap(): void {
    const { rows, rewrap } = this;
    const columns = this.wraps ? this.columns() : null;
    if (columns !== null && columns !== rows.wrap && rows.wrap !== null && rows.byteLength > QUICK_WRAP_BYTES) {
      if (rewrap?.columns !== columns) {
        clearTimeout(rewrap?.timer);
        const timer = setTimeout(() => {
          this.rewrap!.due = true;
          this.resized();
        }, WRAP_WAIT_MS);
        this.rewrap = { columns, timer, due: false };
        return;
      }
      if (!rewrap.due) return;
    }
    clearTimeout(rewrap?.timer);
    this.rewrap = null;
    if (columns === rows.wrap) return;
    rows.setWrap(columns);
    this.forgetWidth();
  }

  private measure(): void {
    const { top, bottom } = this.options.covered();
    this.canvas.style.marginBottom = `${bottom}px`;
    this.page.style.scrollPadding = `${top}px 0 ${bottom}px`;
    this.geometry = new RowGeometry(this.rowHeight, this.rows.length, this.page.clientHeight - bottom, top);
    this.canvas.style.height = `${this.geometry.canvasHeight}px`;
  }

  /**
   * Whether the view still has the height it was measured with. The page gets no event when the
   * rows' width brings or takes a scrollbar along.
   */
  private get isMeasured(): boolean {
    return this.page.clientHeight - this.options.covered().bottom === this.geometry.viewHeight;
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
    if (stays || (maxTop > 0 && !this.goal && this.shownTop >= maxTop)) {
      this.drawAt(() => this.geometry.maxTop);
      this.at = this.whereNow(0);
    } else this.goBack(this.whereNow(0));
  }

  private scrollTo(top: number): void {
    const scroll = this.geometry.scrollAt(top);
    // Chromium keeps scroll positions in device pixels: the same place is not set again.
    if (Math.abs(this.page.scrollTop - scroll) >= 1) this.page.scrollTop = scroll;
    this.shown.goneTo(this.geometry, top, this.page.scrollTop);
  }

  private scrolled(): void {
    if (!this.hasSize) return;
    this.redraw(false);
    this.at = { ...this.at, left: this.page.scrollLeft };
  }

  /**
   * Page Down, Page Up and Space move by a page of text also where Chromium's own page of the scroll
   * position is more than that.
   */
  private pageKey(event: KeyboardEvent): void {
    const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
    if (!this.geometry.isScaled || altKey || ctrlKey || metaKey) return;
    const space = key === ' ' && event.target === document.body;
    if (!space && (shiftKey || (key !== 'PageDown' && key !== 'PageUp'))) return;
    event.preventDefault();
    const { covered, viewHeight } = this.geometry;
    const page = viewHeight - covered - this.rowHeight;
    const up = space ? shiftKey : key === 'PageUp';
    this.page.scrollTop = this.geometry.scrollAt(this.shownTop + (up ? -page : page));
  }

  /** The page has another size: its first one, or its pane was hidden, shown or resized. */
  private resized(): void {
    if (!this.hasSize) return;
    if (this.goal) this.reachGoal();
    else this.keepAt(this.at);
  }

  private reachGoal(): void {
    const goal = this.goal;
    if (!goal || this.rows.length === 0) return;
    this.goal = null;
    this.fitWrap();
    const { row, offset } = this.rows.rowOf(goal.line, goal.column ?? 0);
    this.page.scrollLeft = 0;
    this.drawAt(() => this.geometry.centred(row));
    if (goal.column !== null) this.showSideways(row, offset);
    this.at = this.whereNow(0);
  }

  /** Scrolls sideways when the text at an offset of a drawn row is out of view: to the left when it shows there. */
  private showSideways(row: number, offset: number, length?: number): void {
    const drawn = this.drawnRow(row);
    if (!drawn) return;
    const { left, right } = characterRange(drawn.code, offset, length).getBoundingClientRect();
    const start = drawn.number.getBoundingClientRect().right;
    const end = this.page.clientWidth;
    if (left >= start && right <= end) return;
    const { scrollLeft } = this.page;
    if (right + scrollLeft <= end) this.page.scrollLeft = 0;
    else this.page.scrollLeft = scrollLeft + left - Math.max(start, Math.min((start + end) / 2, end - (right - left)));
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
    const top = this.shownTop;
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
    this.drawMatches();
    if (selected) this.setSelection(selected);
  }

  private newRow(row: number): RowElement {
    const element = document.createElement('div');
    element.className = 'row';
    const number = document.createElement('span');
    number.className = 'number';
    const code = document.createElement('span');
    code.className = 'code';
    element.append(number, code);
    const drawn: RowElement = { line: this.rows.lineOf(row), column: this.rows.columnOf(row), element, number, code, text: null, colours: '', lastTab: false };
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
    // A tab at a wrapped row's end may reach past the page's edge: it is given no width.
    const lastTab = this.rows.wrap !== null && text.endsWith('\t');
    if (drawn.text === text && drawn.lastTab === lastTab && (drawn.colours === colours || this.pressed)) return;
    drawn.text = text;
    drawn.colours = colours;
    drawn.lastTab = lastTab;
    const nodes: Node[] = [];
    const addSpan = (className: string, content: string): void => {
      const span = document.createElement('span');
      span.className = className;
      span.textContent = content;
      nodes.push(span);
    };
    const end = lastTab ? text.length - 1 : text.length;
    let at = 0;
    for (const run of runs) {
      const start = run.start - column;
      if (start >= end) break;
      if (start > at) nodes.push(new Text(text.slice(at, start)));
      at = Math.min(end, start + run.length);
      addSpan(run.className, text.slice(start, at));
    }
    if (at < end) nodes.push(new Text(text.slice(at, end)));
    if (lastTab) addSpan('tab', '\t');
    // An empty line needs something that a selection can start and end at.
    if (text === '') nodes.push(document.createElement('br'));
    code.replaceChildren(...nodes);
  }

  /** The numbers' width: that of the last one, at least three digits. */
  private get digits(): number {
    const last = this.options.numberOf(Math.max(0, this.rows.nextLine - 1)) ?? this.rows.nextLine;
    return Math.max(3, String(last).length);
  }

  private setDigits(): void {
    const digits = String(this.digits);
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
    if (drawn) setHighlight('column', [characterRange(drawn.code, offset)], 0);
  }

  /** Marks the search's matches in the drawn rows, the current one apart. */
  drawMatches(): void {
    const current = this.options.current();
    const all: AbstractRange[] = [];
    const one: AbstractRange[] = [];
    for (const { line, column, code, text } of this.drawn.values()) {
      const length = text?.length ?? 0;
      const [from, to] = length > LONG_ROW ? this.nearView(code, length) : [0, length];
      const matches = this.options.matches(line, column + from, column + to);
      if (matches.length === 0) continue;
      const ranges = textRanges(code, matches.map((match) => [Math.max(0, match.column - column), Math.min(length, match.column + match.length - column)]));
      matches.forEach((match, i) => (current !== null && same(match, current) ? one : all).push(ranges[i]!));
    }
    setHighlight('match', all, 1);
    setHighlight('current', one, 2);
  }

  /** The offsets of a long row's text between which it lies in the page's width or up to half of it beside. */
  private nearView(code: HTMLElement, length: number): [from: number, to: number] {
    const { clientWidth } = this.page;
    const offsetAt = (x: number): number => {
      let low = 0;
      let high = length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (characterRange(code, middle, 1).getBoundingClientRect().right > x) high = middle;
        else low = middle + 1;
      }
      return low;
    };
    return [offsetAt(-clientWidth / 2), offsetAt(clientWidth * 1.5)];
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
  private setSelection(selected: Selected): void {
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
    return this.selection?.text ?? '';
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

/** The range of the character at an offset of an element's text, or of `length` units there; empty at its end. */
function characterRange(element: HTMLElement, offset: number, length?: number): Range {
  const size = length ?? ((element.textContent!.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1);
  const range = new Range();
  range.setStart(...textPoint(element, offset));
  range.setEnd(...textPoint(element, offset + size));
  return range;
}

/** The ranges between pairs of offsets of an element's text, in one walk: the pairs go up and do not overlap. */
function textRanges(element: HTMLElement, pairs: [from: number, to: number][]): StaticRange[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  let start = 0;
  const point = (offset: number, isEnd: boolean): [Node, number] => {
    for (; node; node = walker.nextNode()) {
      const { length } = node.textContent!;
      if (offset < start + length || (isEnd && offset === start + length)) return [node, offset - start];
      start += length;
    }
    return [element, element.childNodes.length];
  };
  return pairs.map(([from, to]) => {
    const [startContainer, startOffset] = point(from, false);
    const [endContainer, endOffset] = point(to, true);
    return new StaticRange({ startContainer, startOffset, endContainer, endOffset });
  });
}
