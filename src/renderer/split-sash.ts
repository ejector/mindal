// A divider between two neighbour panes of the shown split (`.split-sash`): dragging it moves the
// boundary between them live (the sizes come from `dragSizes` in split-layout.ts, computed by the
// terminal area), and the release ends the drag (the area sends `split.resize` then). A press never
// moves the keyboard focus (it stays in the focused pane's terminal) and never starts a text
// selection. The drag follows the pointer in CSS px from where it was pressed, as the sidebar's
// sash does.

/** What a divider's drag does: the terminal area's side. */
export interface SplitSashHandler {
  /** A drag of divider `index` (right of pane `index`) starts; false when none can start. */
  start(index: number): boolean;
  /** The pointer is `deltaPx` CSS px right (negative: left) of where it was pressed. */
  move(index: number, deltaPx: number): void;
  /** The drag ends (released, cancelled or the capture lost). */
  end(index: number): void;
}

/** A drag in progress: the pointer that holds the divider and where it was pressed. */
interface Drag {
  pointerId: number;
  startX: number;
}

export class SplitSash {
  readonly element: HTMLDivElement;
  /** The pane this divider follows (0-based), left to right. */
  index: number;
  private drag: Drag | null = null;

  constructor(
    container: HTMLElement,
    index: number,
    private readonly handler: SplitSashHandler,
  ) {
    this.index = index;
    this.element = document.createElement('div');
    this.element.className = 'split-sash';
    this.element.setAttribute('role', 'separator');
    this.element.setAttribute('aria-orientation', 'vertical');
    this.element.setAttribute('aria-label', 'Resize the panes');
    container.appendChild(this.element);
    const sash = this.element;
    sash.addEventListener('mousedown', (event) => event.preventDefault());
    sash.addEventListener('pointerdown', (event) => this.start(event));
    sash.addEventListener('pointermove', (event) => this.move(event));
    sash.addEventListener('pointerup', (event) => this.end(event.pointerId));
    sash.addEventListener('pointercancel', (event) => this.end(event.pointerId));
    sash.addEventListener('lostpointercapture', (event) => this.end(event.pointerId));
  }

  /** Whether a drag of this divider is in progress. */
  get dragging(): boolean {
    return this.drag !== null;
  }

  private start(event: PointerEvent): void {
    if (event.button !== 0 || this.drag !== null) return;
    event.preventDefault();
    // Without the capture (the pointer is no longer active) there is no drag: it could not end.
    try {
      this.element.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    if (!this.handler.start(this.index)) {
      this.element.releasePointerCapture(event.pointerId);
      return;
    }
    this.drag = { pointerId: event.pointerId, startX: event.clientX };
    this.element.classList.add('dragging');
    document.body.classList.add('pane-resizing');
  }

  private move(event: PointerEvent): void {
    const drag = this.drag;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    // A missed release (let go in another app, or while a dialog had the input): a move without
    // the primary button ends the drag instead of resizing.
    if ((event.buttons & 1) === 0) {
      this.end(drag.pointerId);
      return;
    }
    this.handler.move(this.index, event.clientX - drag.startX);
  }

  /** Ends the drag once, whichever of pointerup and lostpointercapture comes first. */
  private end(pointerId: number): void {
    if (this.drag === null || pointerId !== this.drag.pointerId) return;
    this.drag = null;
    if (this.element.hasPointerCapture(pointerId)) this.element.releasePointerCapture(pointerId);
    this.element.classList.remove('dragging');
    document.body.classList.remove('pane-resizing');
    this.handler.end(this.index);
  }

  /** Removes the divider (the split shows fewer panes); a drag in progress ends first. */
  dispose(): void {
    if (this.drag !== null) this.end(this.drag.pointerId);
    this.element.remove();
  }
}
