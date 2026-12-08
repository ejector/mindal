// The session bar: one line under the terminal that draws the selected session's bar items
// (`Session.bar`, set by `session.setBar`; Claude Code fills it through `mindal bar report`). Each
// item is a `span` drawn back to back: text as written (its spaces kept), `│` for a separator,
// `▰▱` for a meter, the time left for a countdown (counted down every second while one has time
// left).
// The line has no height when the session has no items. See `src/core/bar.ts`.
import { barItemText } from '../core/bar';
import type { BarItem } from '../core/types';

/** Unix seconds now. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export class SessionBar {
  private items: readonly BarItem[] = [];
  /** The drawn items as JSON: a report that changes nothing rebuilds nothing. */
  private drawn = '';
  /** The countdowns' spans with their items, for the ticks. */
  private countdowns: { span: HTMLSpanElement; item: BarItem & { type: 'countdown' } }[] = [];
  private tick = 0;

  constructor(private readonly element: HTMLElement) {
    element.hidden = true;
    element.setAttribute('aria-label', 'Session bar');
    // A click on the line does not take the keyboard focus.
    element.addEventListener('mousedown', (event) => event.preventDefault());
  }

  /** Draws `items` (the selected session's bar); an empty list hides the line. */
  show(items: readonly BarItem[]): void {
    this.items = items;
    const json = JSON.stringify(items);
    if (json !== this.drawn) {
      this.drawn = json;
      this.build();
    }
    const now = nowSeconds();
    this.updateCountdowns(now);
    this.schedule(now);
  }

  /** The line's text as shown ('' when hidden): E2E tests and diagnostics (`mindalDebug.bar()`). */
  text(): string {
    return this.element.hidden ? '' : (this.element.textContent ?? '');
  }

  private build(): void {
    const now = nowSeconds();
    this.countdowns = [];
    const spans = this.items.map((item) => {
      const span = document.createElement('span');
      span.className = `bar-${item.type}`;
      span.textContent = barItemText(item, now);
      if (item.type === 'separator') return span;
      if (item.color !== undefined) span.dataset.color = item.color;
      if (item.title !== undefined) span.title = item.title;
      if (item.type === 'meter') {
        span.setAttribute('role', 'meter');
        span.setAttribute('aria-valuemin', '0');
        span.setAttribute('aria-valuemax', '100');
        span.setAttribute('aria-valuenow', String(Math.round(item.value * 100)));
        if (item.title !== undefined) span.setAttribute('aria-label', item.title);
      }
      if (item.type === 'countdown') this.countdowns.push({ span, item });
      return span;
    });
    this.element.replaceChildren(...spans);
    const shown = this.items.length > 0;
    this.element.hidden = !shown;
    // The error message keeps clear of the line only while it is shown.
    document.body.classList.toggle('has-session-bar', shown);
  }

  /** Writes the countdowns' texts that changed, as of `now`. */
  private updateCountdowns(now: number): void {
    for (const { span, item } of this.countdowns) {
      const text = barItemText(item, now);
      if (span.textContent !== text) span.textContent = text;
    }
  }

  /**
   * Ticks just after each whole second while a shown countdown has time left (a tick a little
   * late never skips a second); none otherwise: a passed countdown shows its fixed `done` text,
   * and a later `show()` with new items arms the tick again. `now` is the time the texts were
   * written for, so a countdown never stops one second short.
   */
  private schedule(now: number): void {
    if (!this.countdowns.some(({ item }) => item.to > now)) {
      clearTimeout(this.tick);
      this.tick = 0;
      return;
    }
    if (this.tick !== 0) return;
    this.tick = window.setTimeout(
      () => {
        this.tick = 0;
        const now = nowSeconds();
        this.updateCountdowns(now);
        this.schedule(now);
      },
      1000 - (Date.now() % 1000) + 10,
    );
  }
}
