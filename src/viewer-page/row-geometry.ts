// Where the rows of a text page lie. Every row has the same height, so a row's place is a product,
// and only the rows in view need elements. The page's element is as high as all rows together, up to
// what Chromium still draws exactly; past that the scroll position is scaled. No DOM.

/** The highest element: Chromium places what lies further down (2^24 px) only to the nearest 2 px. */
export const MAX_CANVAS_PX = 16_000_000;

/** The height of a row of text in CSS pixels; the diff page's rows have it too. */
export function rowHeightOf(fontSize: number): number {
  return Math.ceil(fontSize * 1.4);
}

/** The space above the first row and below the last one. */
export const ROWS_PADDING = 6;

/**
 * The page's measures in CSS pixels. A *top* is a distance from the start of the text as if the
 * element had no limit; a *scroll position* is the document's.
 */
export class RowGeometry {
  constructor(
    readonly rowHeight: number,
    readonly rowCount: number,
    /** The height in which rows show. */
    readonly viewHeight: number,
    /** How much of it something covers at the top: the text begins that much lower. */
    readonly covered = 0,
    private readonly maxCanvas = MAX_CANVAS_PX,
  ) {}

  private get fullHeight(): number {
    return this.rowCount * this.rowHeight + this.covered + 2 * ROWS_PADDING;
  }

  /** Whether the text is higher than the element: a pixel of the scroll position is more than one of the text. */
  get isScaled(): boolean {
    return this.fullHeight > this.maxCanvas;
  }

  /** The height of the element that holds the rows. */
  get canvasHeight(): number {
    return Math.min(this.fullHeight, this.maxCanvas);
  }

  /** The furthest top the text scrolls to. */
  get maxTop(): number {
    return Math.max(0, this.fullHeight - this.viewHeight);
  }

  /** Tops per pixel of the scroll position: 1 up to the element's limit. */
  private get scale(): number {
    return this.isScaled ? this.maxTop / (this.maxCanvas - this.viewHeight) : 1;
  }

  /** The top a scroll position shows. */
  topAt(scroll: number): number {
    return Math.min(this.maxTop, Math.max(0, scroll) * this.scale);
  }

  /** The scroll position that shows a top. */
  scrollAt(top: number): number {
    return Math.min(this.maxTop, Math.max(0, top)) / this.scale;
  }

  /** The top of a row. */
  rowTop(row: number): number {
    return this.covered + ROWS_PADDING + row * this.rowHeight;
  }

  /** The row at a top, the nearest one outside the rows; 0 without rows. */
  rowAt(top: number): number {
    return Math.max(0, Math.min(this.rowCount - 1, Math.floor((top - this.rowTop(0)) / this.rowHeight)));
  }

  /** The rows to draw at a top, `from <= row < to`: those in view and a screen more on each side. */
  rowsAt(top: number): { from: number; to: number } {
    const spare = Math.max(10, Math.ceil(this.viewHeight / this.rowHeight));
    return {
      from: Math.max(0, this.rowAt(top) - spare),
      to: Math.min(this.rowCount, this.rowAt(top + this.viewHeight) + spare + 1),
    };
  }

  /** The top that has a row in the middle of the view's free part. */
  centred(row: number): number {
    return Math.max(0, Math.min(this.maxTop, this.rowTop(row) - (this.covered + this.viewHeight - this.rowHeight) / 2));
  }
}

/**
 * The top that shows. A scaled scroll position gives a top only roughly (the browser rounds it, and
 * its scale changes with every row), so the top that the page itself went to is kept beside the
 * position it left there: text that grows below stays exactly still. Any other position is the user's.
 */
export class ShownTop {
  private went: { top: number; scroll: number } | null = null;

  /** The page went to a top, which left the document at a scroll position. */
  goneTo(geometry: RowGeometry, top: number, scroll: number): void {
    this.went = { top: Math.min(geometry.maxTop, Math.max(0, top)), scroll };
  }

  at(geometry: RowGeometry, scroll: number): number {
    return geometry.isScaled && scroll === this.went?.scroll ? this.went.top : geometry.topAt(scroll);
  }
}
