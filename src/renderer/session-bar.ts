// The session bar: one line under a pane's terminal that draws its session's bar items
// (`Session.bar`, set by `session.setBar`; Claude Code fills it through `mindal bar report`). Each
// item is a `span` drawn back to back: text as written (its spaces kept), `│` for a separator,
// `▰▱` for a meter (a graphic one, `style: 'graphic'`, keeps that text invisible and is drawn by
// CSS as a rounded track filled to its value: `data-style`, `--meter-empty`), the time left for a
// countdown (in whole minutes), a clock time for a time item. Items outside their `from`/`until`
// are hidden; one timer redraws the line at its next change (a countdown's minute, a time item's
// rollover or midnight, an item's `from`/`until`).
// The line has no height when the session has no items, or none but separators and spacers shown
// now. A spacer is an empty inline-block whose width `layout()` sets from the line's free width
// (the line keeps its inline layout, so a too-long line is still cut at the right with `…`). See
// `src/core/bar.ts`.
import {
  barItemText,
  barShown,
  DEFAULT_METER_STYLE,
  itemVisible,
  joinBarParts,
  nextBarChange,
} from '../core/bar';
import type { BarItem } from '../core/types';

/** The longest wait for the timer: `setTimeout` fires at once past 2^31 − 1 ms. */
const MAX_TIMER_MS = 3_600_000;
/** How long after a change the timer fires, so the change has surely happened. */
const TIMER_MARGIN_MS = 10;

/** Unix seconds now, with the milliseconds: a timer fired just past a boundary sees it passed. */
function nowSeconds(): number {
  return Date.now() / 1000;
}

/**
 * The part of a graphic meter's track left unfilled at the right (the fill's width is the rest):
 * exactly `(1 − value)` of the length, but for a value above 0 at least a 2 px sliver of fill;
 * the whole track for 0.
 */
function meterEmpty(value: number): string {
  if (value <= 0) return '100%';
  const empty = `${Number(((1 - value) * 100).toFixed(4))}%`;
  return `min(${empty}, calc(100% - 2px))`;
}

export class SessionBar {
  private items: readonly BarItem[] = [];
  /** The drawn items as JSON: a report that changes nothing rebuilds nothing. */
  private drawn = '';
  /** Each item's span, for the redraws. */
  private spans: { span: HTMLSpanElement; item: BarItem }[] = [];
  private timer = 0;
  private readonly observer: ResizeObserver;

  constructor(
    private readonly element: HTMLElement,
    /** Called when the line comes or goes (also by its timer). */
    private readonly onShownChange: () => void = () => {},
  ) {
    element.hidden = true;
    element.setAttribute('aria-label', 'Session bar');
    // A click on the line does not take the keyboard focus.
    element.addEventListener('mousedown', (event) => event.preventDefault());
    // The free width changes with the window, the sidebar and the fonts once they load.
    this.observer = new ResizeObserver(() => this.layout());
    this.observer.observe(element);
    void document.fonts.ready.then(() => this.layout());
  }

  /** Whether the line is shown. */
  get shown(): boolean {
    return !this.element.hidden;
  }

  /** Stops the timer and the observer (the pane's session closed). */
  dispose(): void {
    clearTimeout(this.timer);
    this.timer = 0;
    this.observer.disconnect();
  }

  /** Draws `items` (the pane's session's bar); an empty list hides the line. */
  show(items: readonly BarItem[]): void {
    this.items = items;
    const json = JSON.stringify(items);
    const rebuilt = json !== this.drawn;
    if (rebuilt) {
      this.drawn = json;
      this.build();
    }
    this.refresh(rebuilt);
  }

  /**
   * The line's text as drawn, read from the shown spans and joined with `barText`'s spacer rule
   * (`joinBarParts`: a run of spacers between two of them as two spaces; '' when hidden). E2E tests
   * and diagnostics (`mindalDebug.bar()`): it changes only when the line is redrawn.
   */
  text(): string {
    if (this.element.hidden) return '';
    return joinBarParts(
      this.spans
        .filter(({ span }) => !span.hidden)
        .map(({ span, item }) => ({ spacer: item.type === 'spacer', text: span.textContent ?? '' })),
    );
  }

  /**
   * Gives the spacers the line's free width: the content width minus the drawn items' width (both
   * fractional, from `getBoundingClientRect()`; `clientWidth` is rounded and may be wider than the
   * box), shared equally and floored (never negative), so the spacers never make the line overflow and
   * shrink to nothing first when it is too narrow. Runs after a rebuild or a redraw that changed a
   * span's text or visibility (not on every `show`: it forces a layout), on a resize of the line, once the fonts load and when the app settings change (the text size). Nothing is
   * measured while the line is hidden.
   */
  layout(): void {
    if (this.element.hidden) return;
    const spacers = this.spans.filter(({ span, item }) => item.type === 'spacer' && !span.hidden).map(({ span }) => span);
    if (spacers.length === 0) return;
    for (const spacer of spacers) spacer.style.width = '0px';
    const shown = this.spans.filter(({ span }) => !span.hidden).map(({ span }) => span);
    const first = shown[0];
    const last = shown[shown.length - 1];
    if (first === undefined || last === undefined) return;
    const style = getComputedStyle(this.element);
    const content =
      this.element.getBoundingClientRect().width -
      parseFloat(style.borderLeftWidth) -
      parseFloat(style.borderRightWidth) -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight);
    const drawn = last.getBoundingClientRect().right - first.getBoundingClientRect().left;
    const width = Math.floor(Math.max(0, content - drawn) / spacers.length);
    for (const spacer of spacers) spacer.style.width = `${width}px`;
  }

  private build(): void {
    this.spans = this.items.map((item) => {
      const span = document.createElement('span');
      span.className = `bar-${item.type}`;
      if (item.type === 'separator' || item.type === 'spacer') return { span, item };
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
        span.dataset.style = item.style ?? DEFAULT_METER_STYLE;
        if (item.style === 'graphic') span.style.setProperty('--meter-empty', meterEmpty(item.value));
      }
      return { span, item };
    });
    this.element.replaceChildren(...this.spans.map(({ span }) => span));
  }

  /**
   * Writes the texts and visibility that changed as of now, lays the spacers out again when
   * something changed (or `rebuilt`: new spans), and arms the timer for the next change.
   */
  private refresh(rebuilt = false): void {
    const now = nowSeconds();
    let changed = rebuilt;
    for (const { span, item } of this.spans) {
      const visible = itemVisible(item, now);
      if (span.hidden === visible) {
        span.hidden = !visible;
        changed = true;
      }
      const text = barItemText(item, now);
      if (span.textContent !== text) {
        span.textContent = text;
        changed = true;
      }
    }
    // The line goes while no item but separators and spacers is shown, as for an empty bar.
    const shown = barShown(this.items, now);
    const toggled = this.element.hidden === shown;
    if (toggled) {
      this.element.hidden = !shown;
      changed = true;
    }
    if (changed) this.layout();
    if (toggled) this.onShownChange();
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
