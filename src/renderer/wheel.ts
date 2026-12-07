// Wheel movement over a program that tracks the mouse (a TUI such as Claude Code's fullscreen
// mode), turned into whole rows: one wheel report per row the content would scroll, as Ghostty
// and iTerm2 send. xterm.js sends at most one report per wheel event and slows a trackpad down to
// 30%, so such a program scrolled a fraction of the distance. No DOM: unit-tested.

/** `WheelEvent.deltaMode` values. */
export const DELTA_PIXEL = 0;
export const DELTA_LINE = 1;
export const DELTA_PAGE = 2;

/** Adds up a wheel's movement and hands out whole rows; the rest waits for the next event. */
export class WheelRows {
  private partial = 0;

  /**
   * Whole rows for one wheel event: negative up, positive down. `cellHeight` is a row's height in
   * the event's pixels (CSS pixels), `rows` the terminal's height (a page).
   */
  add(deltaY: number, deltaMode: number, cellHeight: number, rows: number): number {
    if (deltaY === 0 || !(cellHeight > 0)) return 0;
    const amount = deltaMode === DELTA_LINE ? deltaY : deltaMode === DELTA_PAGE ? deltaY * rows : deltaY / cellHeight;
    // A change of direction starts afresh: what is left of the other way is not owed.
    if (Math.sign(amount) !== Math.sign(this.partial)) this.partial = 0;
    this.partial += amount;
    const whole = Math.trunc(this.partial);
    this.partial -= whole;
    return whole === 0 ? 0 : whole; // not -0
  }

  reset(): void {
    this.partial = 0;
  }
}
