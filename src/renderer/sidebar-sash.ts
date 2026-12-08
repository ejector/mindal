// The drag handle on the sidebar's right edge (`#sidebar-sash`): dragging it sets the sidebar's
// width live, a double-click resets it, and the chosen width is kept in `localStorage`. The width
// rules live in sidebar-width.ts; the terminal refits through its own ResizeObserver, and
// `onDrag` tells it when a drag starts and ends (it paces column changes in between).
import {
  DEFAULT_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  dragWidth,
  parseSavedWidth,
} from './sidebar-width';

/** A drag in progress: the pointer that holds the sash, where it was pressed and the width then. */
interface Drag {
  pointerId: number;
  startX: number;
  startWidth: number;
}

export class SidebarSash {
  /** The width the user chose; the shown width is this, clamped to the window. */
  private preference: number;
  /** The width the sidebar shows now. */
  private shown = DEFAULT_SIDEBAR_WIDTH;
  private drag: Drag | null = null;

  constructor(
    private readonly sash: HTMLElement,
    private readonly sidebar: HTMLElement,
    private readonly storage: Storage,
    /** Called with true when a drag starts and with false when it ends. */
    private readonly onDrag: (dragging: boolean) => void = () => {},
  ) {
    this.preference = parseSavedWidth(this.load());
    this.apply();

    // A press on the sash never moves the keyboard focus (it stays in the terminal) and never
    // starts a text selection, whatever the button.
    sash.addEventListener('mousedown', (event) => event.preventDefault());
    sash.addEventListener('pointerdown', (event) => this.start(event));
    sash.addEventListener('pointermove', (event) => this.move(event));
    sash.addEventListener('pointerup', (event) => this.end(event.pointerId));
    sash.addEventListener('pointercancel', (event) => this.end(event.pointerId));
    sash.addEventListener('lostpointercapture', (event) => this.end(event.pointerId));
    sash.addEventListener('dblclick', (event) => {
      event.preventDefault();
      this.preference = DEFAULT_SIDEBAR_WIDTH;
      this.apply();
      this.save();
    });
    // The preference is kept: the sidebar returns to it when the window grows again.
    window.addEventListener('resize', () => this.apply());
  }

  private start(event: PointerEvent): void {
    if (event.button !== 0 || this.drag !== null) return;
    event.preventDefault();
    // Without the capture (the pointer is no longer active) there is no drag: it could not end.
    try {
      this.sash.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    this.drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: this.shown };
    this.sash.classList.add('dragging');
    document.body.classList.add('sidebar-resizing');
    this.onDrag(true);
  }

  private move(event: PointerEvent): void {
    const drag = this.drag;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    // The release can be missed (let go in another app, or while a dialog had the input): a move
    // without the primary button ends the drag instead of resizing.
    if ((event.buttons & 1) === 0) {
      this.end(drag.pointerId);
      return;
    }
    this.preference = dragWidth(drag.startWidth, drag.startX, event.clientX, window.innerWidth);
    this.apply();
  }

  /** Ends the drag (once, whichever of pointerup and lostpointercapture comes first) and saves. */
  private end(pointerId: number): void {
    if (this.drag === null || pointerId !== this.drag.pointerId) return;
    this.drag = null;
    if (this.sash.hasPointerCapture(pointerId)) this.sash.releasePointerCapture(pointerId);
    this.sash.classList.remove('dragging');
    document.body.classList.remove('sidebar-resizing');
    this.onDrag(false);
    this.save();
  }

  /** Shows the preference, clamped to the window's width. */
  private apply(): void {
    const width = clampSidebarWidth(this.preference, window.innerWidth);
    if (width === this.shown && this.sidebar.style.width !== '') return;
    this.shown = width;
    this.sidebar.style.width = `${width}px`;
  }

  /** The saved width; a storage that throws counts as nothing saved. */
  private load(): string | null {
    try {
      return this.storage.getItem(SIDEBAR_WIDTH_KEY);
    } catch {
      return null;
    }
  }

  /** Saves the preference; when the storage fails, the width still holds for this window. */
  private save(): void {
    try {
      this.storage.setItem(SIDEBAR_WIDTH_KEY, String(this.preference));
    } catch {
      // Nothing to do: the width is lost at the next launch only.
    }
  }
}
