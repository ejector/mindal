// The session bar: one line under the terminal that draws the selected session's bar items
// (`Session.bar`, set by `session.setBar`; Claude Code fills it through `mindal bar report`). Each
// item is a `span` drawn back to back: text as written (its spaces kept), `│` for a separator,
// `▰▱` for a meter, the time left for a countdown (in whole minutes), a clock time for a time
// item. Items outside their `from`/`until` are hidden; one timer redraws the line at its next
// change (a countdown's minute, a time item's rollover or midnight, an item's `from`/`until`).
// The line has no height when the session has no items, or none but separators shown now. See
// `src/core/bar.ts`.
import { barItemText, barShown, itemVisible, nextBarChange } from '../core/bar';
import type { BarItem } from '../core/types';

/** The longest wait for the timer: `setTimeout` fires at once past 2^31 − 1 ms. */
const MAX_TIMER_MS = 3_600_000;
/** How long after a change the timer fires, so the change has surely happened. */
const TIMER_MARGIN_MS = 10;

/** Unix seconds now, with the milliseconds: a timer fired just past a boundary sees it passed. */
function nowSeconds(): number {
  return Date.now() / 1000;
}

export class SessionBar {
  private items: readonly BarItem[] = [];
  /** The drawn items as JSON: a report that changes nothing rebuilds nothing. */
  private drawn = '';
  /** Each item's span, for the redraws. */
  private spans: { span: HTMLSpanElement; item: BarItem }[] = [];
  private timer = 0;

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
    this.refresh();
  }

  /** The line's text as drawn: the shown spans' text ('' when hidden). E2E tests and diagnostics (`mindalDebug.bar()`). */
  text(): string {
    if (this.element.hidden) return '';
    return this.spans
      .filter(({ span }) => !span.hidden)
      .map(({ span }) => span.textContent ?? '')
      .join('');
  }

  private build(): void {
    this.spans = this.items.map((item) => {
      const span = document.createElement('span');
      span.className = `bar-${item.type}`;
      if (item.type === 'separator') return { span, item };
      if (item.color !== undefined) {
        if (item.color.startsWith('#')) span.style.color = item.color;
        else span.dataset.color = item.color;
      }
      if (item.title !== undefined) span.title = item.title;
      if (item.type === 'meter') {
        span.setAttribute('role', 'meter');
        span.setAttribute('aria-valuemin', '0');
        span.setAttribute('aria-valuemax', '100');
        span.setAttribute('aria-valuenow', String(Math.round(item.value * 100)));
        if (item.title !== undefined) span.setAttribute('aria-label', item.title);
      }
      return { span, item };
    });
    this.element.replaceChildren(...this.spans.map(({ span }) => span));
  }

  /** Writes the texts and visibility that changed as of now, and arms the timer for the next change. */
  private refresh(): void {
    const now = nowSeconds();
    for (const { span, item } of this.spans) {
      const visible = itemVisible(item, now);
      if (span.hidden === visible) span.hidden = !visible;
      const text = barItemText(item, now);
      if (span.textContent !== text) span.textContent = text;
    }
    // The line goes while no item but separators is shown, as for an empty bar.
    const shown = barShown(this.items, now);
    if (this.element.hidden === shown) this.element.hidden = !shown;
    // The error message keeps clear of the line only while it is shown.
    document.body.classList.toggle('has-session-bar', shown);
    clearTimeout(this.timer);
    this.timer = 0;
    const next = nextBarChange(this.items, now);
    if (next === undefined) return;
    const delay = Math.min(Math.max(0, (next - now) * 1000) + TIMER_MARGIN_MS, MAX_TIMER_MS);
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      this.refresh();
    }, delay);
  }
}
