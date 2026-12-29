// Keeps the keyboard focus in a viewer's frame while its page loads and the window gets the focus.
// No DOM: the viewer gives it what to check and what to do.
//
// The app's page cannot tell that a frame lost the keyboard: a new page may come in a new frame
// process, and when the window becomes active at that very moment the frame stays the page's active
// element (`document.hasFocus()` true too) while the keys go to the app's page. Only main knows
// (`webContents.focusedFrame`), and a `focus()` made too early in that change is lost as well. So
// main is asked a few times until things have settled, and the frame takes the keyboard whenever
// it does not have it.

/** The pauses before each check, ms: 0.75 s in all. */
export const KEYBOARD_CHECKS_MS: readonly number[] = [0, 50, 100, 200, 400];

export interface KeyboardHoldOptions {
  /** Whether the frame should have the keyboard: it is the page's active element. */
  wanted: () => boolean;
  /** Whether a viewer's frame has the keyboard, by main. */
  has: () => Promise<boolean>;
  /** Gives the frame the keyboard. */
  take: () => void;
}

export class KeyboardHold {
  private run = 0;

  constructor(private readonly options: KeyboardHoldOptions) {}

  /** Checks through `KEYBOARD_CHECKS_MS`; a new call replaces the one under way, and it ends once the focus went elsewhere. */
  async start(): Promise<void> {
    const run = ++this.run;
    const { wanted, has, take } = this.options;
    const going = () => run === this.run && wanted();
    for (const pause of KEYBOARD_CHECKS_MS) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (!going()) return;
      const held = await has();
      if (!going()) return;
      if (!held) take();
    }
  }

  stop(): void {
    this.run++;
  }
}
