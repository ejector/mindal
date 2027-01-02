// The selection of the diff page. The library draws only the rows near the view, each file in a shadow
// root of its own, so the browser's selection would lose its ends: the page keeps them as places in
// the diff, moves them with the mouse itself, and has the browser's selection show the part that is
// drawn. Copying takes the text from the diff. DOM.
import type { CodeView } from '@pierre/diffs';
import type { Side } from './changes';
import { comparePlaces, copiedText, lineOf, rowPlace, wholeDiff, wordAt, type TextPlace } from './diff-copy';
import type { DiffFile } from './diff-files';

/** What a press selects at once: nothing yet, a word (double click) or a line (triple click). */
type Unit = 'place' | 'word' | 'line';

/** What a unit covers; a place is both its ends. */
type Span = readonly [from: TextPlace, to: TextPlace];

interface Selected {
  /** The side it stays on in two columns; null for both sides, or for one column. */
  readonly side: Side | null;
  readonly unit: Unit;
  readonly anchor: Span;
  readonly focus: Span;
}

type Point = readonly [node: Node, offset: number];

/** The drawn rows of a file, top to bottom. */
interface DrawnFile {
  readonly file: number;
  readonly rows: readonly HTMLElement[];
}

/** A press that moves no further than this is still a click. */
const CLICK_PX = 3;

/** How far inside the view's edges a drag begins to scroll: in a full-screen window nothing is past them. */
const EDGE_PX = 20;

export interface DiffSelectionOptions {
  /** The height of the file's name that sticks at the view's top. */
  headerHeight(): number;
  lineHeight(): number;
  /** Gives the diff the keyboard. */
  focus(): void;
}

export class DiffSelection {
  private on = true;
  private files: readonly DiffFile[] = [];
  /** The files' indexes by their ids. */
  private indexes: ReadonlyMap<string, number> = new Map();
  private twoColumns = false;
  private selected: Selected | null = null;
  /** Where the mouse is while its button is down and selects; where it was pressed until it has moved further than a click does. */
  private pointer: { x: number; y: number } | null = null;
  /** How far the mouse has been to each side since the press. */
  private reached = { left: 0, right: 0, top: 0, bottom: 0 };
  /** When the view was last scrolled for a pointer at its edge. */
  private scrolledAt = 0;
  /** A press outside the lines: its click, unless it was a scrollbar's, takes the selection away. */
  private pressedBeside = false;
  /** Whether the browser's selection is to be set once the library has drawn. */
  private waiting = false;
  /** What the browser's selection was last set to, and what the browser made of it. */
  private painted: { wanted: readonly Point[]; got: StaticRange | undefined } | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly view: CodeView<undefined, undefined>,
    private readonly options: DiffSelectionOptions,
  ) {
    root.addEventListener('mousedown', (event) => this.press(event));
    root.addEventListener('click', () => {
      if (this.pressedBeside) this.clear();
    });
    window.addEventListener('pointermove', (event) => this.move(event));
    window.addEventListener('pointerup', (event) => {
      this.follows(event);
      if (this.pointer) this.extend(this.pointer.x, this.pointer.y);
      this.pointer = null;
    });
    // Another window's focus does not end a drag, as it ends none of the browser's own.
    root.addEventListener('lostpointercapture', () => (this.pointer = null));
    // Select All, by its key or the menu, begins at the body or at a file's element; what the mouse
    // begins comes from within one, or from a file's name.
    document.addEventListener('selectstart', (event) => {
      if (!this.on) return;
      const { target } = event;
      const all = target === document.body || (target instanceof Element && target.matches('diffs-container'));
      if (!all && !(target instanceof Node && root.contains(target))) return;
      event.preventDefault();
      if (all) this.selectAll();
    });
    // The browser's selection is only a picture of this one: what else changes it (a right click
    // selects a word on macOS, Shift and an arrow move an end) is put right.
    document.addEventListener('selectionchange', () => this.paint());
    document.addEventListener('focusin', ({ target }) => {
      // As with the browser's own selection, there is one: the field's.
      if (target instanceof HTMLInputElement) this.clear();
      else this.paint();
    });
    // With no selected row drawn the browser has nothing selected, and would not copy.
    document.addEventListener('beforecopy', (event) => {
      if (this.range) event.preventDefault();
    });
    document.addEventListener('copy', (event) => {
      const { text } = this;
      if (text === '' || !event.clipboardData) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    });
  }

  /** The selected text, the code alone. */
  get text(): string {
    const { range } = this;
    return range ? copiedText(this.files, ...range, this.selected!.side) : '';
  }

  /** Takes a new diff; the selection stays when the same text is at its place there. */
  show(files: readonly DiffFile[]): void {
    const { selected, text, files: before } = this;
    this.files = files;
    this.indexes = new Map(files.map(({ id }, index) => [id, index]));
    if (!selected) return;
    const indexNow = ({ file }: TextPlace): number => this.indexes.get(before[file]!.id) ?? -1;
    const moved = ([from, to]: Span): Span => [{ ...from, file: indexNow(from) }, { ...to, file: indexNow(to) }];
    this.selected = { ...selected, anchor: moved(selected.anchor), focus: moved(selected.focus) };
    const all = [...this.selected.anchor, ...this.selected.focus];
    if (all.some(({ file }) => file === -1) || this.text !== text) this.clear();
  }

  /** Off while the page shows something else in the diff's place, whose selection is the browser's own. Either way nothing is selected at first. */
  enable(on: boolean): void {
    // Clearing takes the browser's selection away too, the one of what stood in the diff's place.
    this.on = true;
    this.clear();
    this.on = on;
  }

  /** Other columns hold other lines: nothing is selected then. */
  setColumns(two: boolean): void {
    this.twoColumns = two;
    this.clear();
  }

  clear(): void {
    this.pointer = null;
    this.select(null);
  }

  /** The library drew rows: those that are selected are shown so. */
  drawn(): void {
    if (this.waiting) return;
    this.waiting = true;
    // A drawing calls once for each file.
    queueMicrotask(() => {
      this.waiting = false;
      this.paint();
    });
  }

  private selectAll(): void {
    if (this.files.length === 0) return;
    const [first, last] = wholeDiff(this.files);
    this.pointer = null;
    this.select({ side: null, unit: 'place', anchor: [first, first], focus: [last, last] });
  }

  private select(selected: Selected | null): void {
    this.selected = selected;
    // In two columns the browser's selection passes over the other side.
    const side = selected?.side ?? null;
    this.root.style.setProperty('--select-old', side === 'additions' ? 'none' : 'text');
    this.root.style.setProperty('--select-new', side === 'deletions' ? 'none' : 'text');
    this.paint();
  }

  /** The two ends in the diff's order; null when nothing is between them. */
  private get range(): Span | null {
    if (!this.selected) return null;
    const { anchor, focus, side } = this.selected;
    const [from, to] = this.compare(focus[0], anchor[0], side) < 0 ? [focus[0], anchor[1]] : [anchor[0], this.compare(focus[1], anchor[1], side) < 0 ? anchor[1] : focus[1]];
    return this.compare(from, to, side) < 0 ? [from, to] : null;
  }

  private compare(one: TextPlace, other: TextPlace, side: Side | null): number {
    return comparePlaces(this.files, one, other, side);
  }

  // -------------------------------------------------------------------------------------------
  // The mouse

  private press(event: MouseEvent): void {
    const { button, ctrlKey, shiftKey, clientX: x, clientY: y, detail } = event;
    const path = event.composedPath().filter((target) => target instanceof HTMLElement);
    this.pressedBeside = false;
    // Ctrl and a click is macOS's right click.
    if (button !== 0 || (ctrlKey && navigator.platform.startsWith('Mac'))) return;
    // A file's name, and the button of a cut line.
    if (path.some((element) => element.matches('.file, button'))) return;
    const [target] = path;
    // A scrollbar's press comes to the element that scrolls, as one below the last line does.
    if (!target || target === this.root || 'code' in target.dataset) {
      this.pressedBeside = target === this.root;
      return;
    }
    // The browser would begin a selection of its own.
    event.preventDefault();
    this.options.focus();
    if (shiftKey && this.selected) {
      const { anchor, unit } = this.selected;
      this.select({ side: this.twoColumns ? anchor[0].side : null, unit, anchor, focus: anchor });
    } else {
      const side = this.twoColumns ? this.sideAt(path, x) : null;
      const unit = detail === 1 ? 'place' : detail === 2 ? 'word' : 'line';
      const span = this.spanAt(x, y, side, unit, null);
      if (!span) return;
      this.select({ side, unit, anchor: span, focus: span });
    }
    this.pointer = { x, y };
    this.reached = { left: x, right: x, top: y, bottom: y };
    this.extend(x, y);
    this.scrolledAt = performance.now();
    requestAnimationFrame(this.follow);
  }

  private move(event: PointerEvent): void {
    if ((event.buttons & 1) === 0) this.pointer = null;
    this.follows(event);
  }

  /**
   * Takes the mouse's new place for a drag. A click moves a little too, and a press comes in whole
   * pixels while these events do not: neither may select the character next to it.
   */
  private follows({ clientX: x, clientY: y, pointerId }: PointerEvent): void {
    if (!this.pointer) return;
    // Beyond the frame's edge the mouse is the frame's only with a capture: the browser makes none for
    // a press that the page took. A click, which would go to the captor too, is left where it is.
    if (!this.root.hasPointerCapture(pointerId)) {
      if (Math.hypot(x - this.pointer.x, y - this.pointer.y) <= CLICK_PX) return;
      this.root.setPointerCapture(pointerId);
    }
    this.pointer = { x, y };
    const { left, right, top, bottom } = this.reached;
    this.reached = { left: Math.min(left, x), right: Math.max(right, x), top: Math.min(top, y), bottom: Math.max(bottom, y) };
  }

  private sideAt(path: readonly HTMLElement[], x: number): Side {
    const code = path.find(({ dataset }) => 'code' in dataset);
    if (code) return 'deletions' in code.dataset ? 'deletions' : 'additions';
    const { left, width } = this.root.getBoundingClientRect();
    return x < left + width / 2 ? 'deletions' : 'additions';
  }

  /** While the button is down: the selection follows the mouse, over a turned wheel too, and the view follows the mouse at its edge. */
  private readonly follow = (now: number): void => {
    if (!this.pointer) return;
    const { x, y } = this.pointer;
    this.extend(x, y);
    this.scrollTowards(x, y, Math.min(100, Math.max(0, now - this.scrolledAt)) / 1000);
    this.scrolledAt = now;
    requestAnimationFrame(this.follow);
  };

  /**
   * Scrolls when the mouse is near an edge or beyond it, the faster the further it is. It must have
   * moved towards that edge: a drag along the view's last line does not scroll down.
   */
  private scrollTowards(x: number, y: number, seconds: number): void {
    const { top, bottom } = this.textArea();
    const by = (beyond: number): number => Math.sign(beyond) * Math.ceil((60 + 40 * Math.abs(beyond)) * seconds);
    const beyond = (at: number, from: number, to: number, least: number, most: number): number => {
      const edge = Math.min(EDGE_PX, (to - from) / 4);
      if (at < from + edge && at < most - CLICK_PX) return at - from - edge;
      return at > to - edge && at > least + CLICK_PX ? at - to + edge : 0;
    };
    const { reached } = this;
    const down = by(beyond(y, top, bottom, reached.top, reached.bottom));
    if (down !== 0) this.root.scrollTop += down;
    const { row } = this.rowAt(Math.max(top, Math.min(bottom - 1, y)), this.selected!.side);
    if (!row) return;
    const { code, left, right } = codeArea(row);
    const across = by(beyond(x, left, right, reached.left, reached.right));
    if (across !== 0) code.scrollLeft += across;
  }

  /** Where the lines show: below the name of the file at the top. */
  private textArea(): { top: number; bottom: number } {
    const { top } = this.root.getBoundingClientRect();
    return { top: top + this.options.headerHeight(), bottom: top + this.root.clientHeight };
  }

  private extend(x: number, y: number): void {
    const { selected } = this;
    if (!selected) return;
    const { side, unit, anchor, focus } = selected;
    const span = this.spanAt(x, y, side, unit, anchor[0]);
    if (!span || span.every((place, end) => place.file === focus[end]!.file && this.compare(place, focus[end]!, side) === 0)) return;
    this.select({ ...selected, focus: span });
  }

  // -------------------------------------------------------------------------------------------
  // The places of the drawn rows

  private drawnFiles(side: Side | null): DrawnFile[] {
    const column = side === null ? '' : `[data-${side}] `;
    return this.view.getRenderedItems().flatMap(({ id, element }) => {
      const file = this.indexes.get(id);
      const rows = element.shadowRoot?.querySelectorAll<HTMLElement>(`${column}[data-content] > [data-line]`);
      return file === undefined || !rows || rows.length === 0 ? [] : [{ file, rows: [...rows] }];
    });
  }

  /** The drawn row at a height, or the rows that a gap at that height is between. */
  private rowAt(y: number, side: Side | null): { row?: HTMLElement; above?: HTMLElement; below?: HTMLElement } {
    const rows = this.drawnFiles(side).flatMap((drawn) => drawn.rows);
    const next = firstIndex(rows, (row) => row.getBoundingClientRect().bottom > y);
    const row = rows[next];
    return row && row.getBoundingClientRect().top <= y ? { row } : { above: rows[next - 1], below: row };
  }

  /**
   * What a unit covers at a point of the window; beyond the view's edge at the nearest point in it.
   * Between two rows (at a file's name, at a hunk's `@@`) it is the end nearer to `anchor`, so that
   * nothing is selected on the way there; without one the start of the row below.
   */
  private spanAt(x: number, y: number, side: Side | null, unit: Unit, anchor: TextPlace | null): Span | null {
    const area = this.textArea();
    const at = Math.max(area.top, Math.min(area.bottom - 1, y));
    const { row, above, below } = this.rowAt(at, side);
    if (row) return this.spanIn(row, x, at, unit);
    const start = below && this.placeIn(below, 0);
    const end = above && this.placeIn(above, Infinity);
    const place = start && (!end || !anchor || this.compare(start, anchor, side) <= 0) ? start : end;
    return place ? [place, place] : null;
  }

  private spanIn(row: HTMLElement, x: number, y: number, unit: Unit): Span {
    const place = this.placeIn(row, 0);
    const text = lineOf(this.files[place.file]!, place);
    if (unit === 'line') return [place, { ...place, column: text.length }];
    const { column, on } = this.columnAt(row, x, y, text.length);
    const [from, to] = unit === 'place' ? [column, column] : wordAt(text, on);
    return [{ ...place, column: from }, { ...place, column: to }];
  }

  /** The column of the gap between two characters nearest to a point, and of the character the point is on. */
  private columnAt(row: HTMLElement, x: number, y: number, length: number): { column: number; on: number } {
    const { left, right } = codeArea(row);
    const inside = Math.max(left + 1, Math.min(right - 1, x));
    const caret = document.caretPositionFromPoint(inside, y, { shadowRoots: [row.getRootNode() as ShadowRoot] });
    // A cut line has a button at its end that shows the rest: past it is the line's real end.
    const more = row.querySelector('button')?.getBoundingClientRect();
    if (!caret || !row.contains(caret.offsetNode) || (more && y > more.top && x > more.right)) return { column: x <= left ? 0 : length, on: length };
    const before = new Range();
    before.setStart(row, 0);
    before.setEnd(caret.offsetNode, caret.offset);
    const column = Math.min(length, before.toString().length);
    return { column, on: this.isBefore(row, column, inside, y) ? column - 1 : column };
  }

  /** Whether a point is on the character before a column. Where a line wraps, that one is at the end of the row above. */
  private isBefore(row: HTMLElement, column: number, x: number, y: number): boolean {
    const character = new Range();
    character.setEnd(...pointIn(row, column));
    // Half an emoji and an accent of its own have no width: the character begins further back.
    for (let from = column - 1; from >= 0; from--) {
      character.setStart(...pointIn(row, from));
      const box = [...character.getClientRects()].find(({ width }) => width > 0);
      // The box is as high as the letters, not as the line.
      if (box) return x < box.right && Math.abs(y - (box.top + box.bottom) / 2) <= this.options.lineHeight() / 2;
    }
    return false;
  }

  private placeIn(row: HTMLElement, column: number): TextPlace {
    const { host } = row.getRootNode() as ShadowRoot;
    const { id } = this.view.getRenderedItems().find(({ element }) => element === host)!;
    return { file: this.indexes.get(id)!, ...lineIn(row), column };
  }

  // -------------------------------------------------------------------------------------------
  // The browser's selection

  /** Has the browser's selection cover the selected rows that are drawn; it stays alone while a field or a button has the keyboard. */
  private paint(): void {
    if (!this.on) return;
    const { activeElement } = document;
    const selection = document.getSelection();
    if (!selection || (activeElement !== document.body && activeElement !== this.root)) return;
    const wanted = this.drawnRange();
    const shadowRoots = this.view.getRenderedItems().flatMap(({ element }) => element.shadowRoot ?? []);
    const now = (): StaticRange | undefined => selection.getComposedRanges({ shadowRoots })[0];
    if (!wanted) {
      this.painted = null;
      if (selection.rangeCount > 0) selection.removeAllRanges();
      return;
    }
    const { painted } = this;
    if (painted && samePoints(painted.wanted, wanted) && sameRange(painted.got, now())) return;
    const [start, end] = wanted;
    selection.setBaseAndExtent(...start, ...end);
    this.painted = { wanted, got: now() };
  }

  /** The ends of what is selected of the drawn rows. */
  private drawnRange(): readonly [start: Point, end: Point] | null {
    const { range } = this;
    if (!range) return null;
    const [from, to] = range;
    const { side } = this.selected!;
    let start: Point | null = null;
    let end: Point | null = null;
    for (const { file: index, rows } of this.drawnFiles(side)) {
      if (index < from.file || index > to.file) continue;
      const file = this.files[index]!;
      const numberOf = (row: HTMLElement): number => rowPlace(file, { file: index, ...lineIn(row), column: 0 }, side).row;
      const first = index === from.file ? rowPlace(file, from, side) : { row: 0, column: 0 };
      const last = index === to.file ? rowPlace(file, to, side) : { row: Infinity, column: Infinity };
      const [one, other] = [firstIndex(rows, (row) => numberOf(row) >= first.row), firstIndex(rows, (row) => numberOf(row) > last.row) - 1];
      if (one > other) continue;
      start ??= pointIn(rows[one]!, numberOf(rows[one]!) === first.row ? first.column : 0);
      end = pointIn(rows[other]!, numberOf(rows[other]!) === last.row ? last.column : Infinity);
    }
    return start && end && [start, end];
  }
}

/** The index of the first item for which it holds, as it does for all that follow; the length for none. */
function firstIndex<T>(items: readonly T[], holds: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (holds(items[middle]!)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Between which edges a drawn row's column shows its code: right of the numbers, which cover a line that is scrolled sideways. */
function codeArea(row: HTMLElement): { code: HTMLElement; left: number; right: number } {
  const code = row.closest<HTMLElement>('[data-code]')!;
  const box = row.getBoundingClientRect();
  const left = Math.max(box.left, code.querySelector('[data-gutter]')!.getBoundingClientRect().right);
  // Two wrapped columns are parts of one grid, without a box of their own.
  const right = code.clientWidth > 0 ? Math.min(box.right, code.getBoundingClientRect().left + code.clientWidth) : box.right;
  return { code, left, right };
}

/** The line of a drawn row, by the side whose number the row shows. */
function lineIn(row: HTMLElement): { side: Side; line: number } {
  const old = row.dataset.lineType === 'change-deletion' || row.closest('[data-deletions]') !== null;
  return { side: old ? 'deletions' : 'additions', line: Number(row.dataset.line) };
}

/** The point at a column of a drawn row, at most the end of what it shows. */
function pointIn(row: HTMLElement, column: number): Point {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let last: Point = [row, 0];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const { length } = node.textContent!;
    if (column <= length) return [node, column];
    column -= length;
    last = [node, length];
  }
  return last;
}

function samePoints(some: readonly Point[], others: readonly Point[]): boolean {
  return some.every(([node, offset], i) => node === others[i]![0] && offset === others[i]![1]);
}

function sameRange(one: StaticRange | undefined, other: StaticRange | undefined): boolean {
  if (!one || !other) return one === other;
  return one.startContainer === other.startContainer && one.startOffset === other.startOffset && one.endContainer === other.endContainer && one.endOffset === other.endOffset;
}
