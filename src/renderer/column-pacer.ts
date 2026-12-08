// How often the shown terminal's column count may change while the sidebar is dragged (no DOM:
// unit-tested). Each column change reflows the scrollback in the window and in main's headless
// terminal and sends SIGWINCH to the program, which a full-screen program answers with a redraw.
// A drag would do that on every animation frame; paced, the columns still follow the drag, at
// most once per interval, and the final size is applied at once when the drag ends. Rows are
// never held back (as VS Code's terminal does: its TerminalResizeDebouncer delays only columns).

/** While pacing, column changes are at least this far apart (VS Code's debouncer waits 100 ms). */
export const COLUMN_CHANGE_INTERVAL_MS = 100;

/** The time source and timer the pacer uses (the window's in the app, a fake one in tests). */
export interface PacerClock {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

export class ColumnPacer {
  private pacing = false;
  /** When columns last changed while pacing. */
  private lastChange = -Infinity;
  private timer: unknown = null;

  /** `refit` fits the shown terminal again: called when a held column change may be applied. */
  constructor(
    private readonly clock: PacerClock,
    private readonly refit: () => void,
  ) {}

  /** Starts or ends pacing (a sidebar drag); ending it refits at once, to the final size. */
  setPacing(pacing: boolean): void {
    if (pacing === this.pacing) return;
    this.pacing = pacing;
    this.cancel();
    this.lastChange = -Infinity;
    if (!pacing) this.refit();
  }

  /**
   * Whether the terminal may change its columns now; a `true` counts as a change. When it may
   * not, a refit is scheduled for the moment it may (one at a time).
   */
  mayChangeColumns(): boolean {
    if (!this.pacing) return true;
    const now = this.clock.now();
    const wait = this.lastChange + COLUMN_CHANGE_INTERVAL_MS - now;
    if (wait <= 0) {
      this.cancel();
      this.lastChange = now;
      return true;
    }
    if (this.timer === null) {
      this.timer = this.clock.setTimer(() => {
        this.timer = null;
        this.refit();
      }, wait);
    }
    return false;
  }

  private cancel(): void {
    if (this.timer === null) return;
    this.clock.clearTimer(this.timer);
    this.timer = null;
  }
}
