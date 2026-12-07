// The usage bar under the terminal: the Claude 5-hour limit above the weekly one, each a
// segmented meter of the part left and the time to its reset (`1d 4h`, `2h 15m`, `15m 30s`,
// `45s`), counted down every second. Without a report the meters are empty and grey with `—`.
// The numbers come from `app.state` and `usage.updated` (see `src/core/usage.ts`).
import type { Usage, UsageWindow } from '../core/types';
import { filledSegments, windowView, type UsageWindowView } from '../core/usage';

/** Segments of a meter (5 % each). */
export const USAGE_SEGMENTS = 20;

interface Row {
  key: 'fiveHour' | 'sevenDay';
  /** The limit's name in the tooltip. */
  title: string;
  element: HTMLElement;
  meter: HTMLElement;
  segments: HTMLElement[];
  reset: HTMLElement;
  /** What the row shows now, to skip DOM writes that change nothing. */
  shown: string;
}

function localDateTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function ago(seconds: number): string {
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
}

/** The row's tooltip. */
function tooltip(title: string, view: UsageWindowView, usage: Usage, now: number): string {
  if (view.state === 'none') {
    return `${title}: no data yet.\nClaude Code reports it (claude.ai Pro, Max and Ultra plans) through its status line; run \`mindal setup claude\` to install it.`;
  }
  const updated = usage.at === null ? '' : `\nUpdated ${ago(now - usage.at)}`;
  if (view.state === 'reset') return `${title}: reset at ${localDateTime(view.resetsAt)}; no report since${updated}`;
  return `${title}: ${Math.round(view.usedPercentage)}% used, ${Math.round(view.left * 100)}% left\nResets ${localDateTime(view.resetsAt)}${updated}`;
}

export class UsageBar {
  private usage: Usage = { fiveHour: null, sevenDay: null, at: null };
  private readonly rows: Row[];

  constructor(container: HTMLElement) {
    const panel = document.createElement('div');
    panel.className = 'usage';
    this.rows = [
      this.row('fiveHour', '5h', '5-hour limit'),
      this.row('sevenDay', 'Week', 'Weekly limit'),
    ];
    panel.append(...this.rows.map((r) => r.element));
    container.appendChild(panel);
    this.render();
    // The countdown: whole seconds, so a tick a little late never skips a second.
    window.setInterval(() => this.render(), 1000);
  }

  update(usage: Usage): void {
    this.usage = usage;
    this.render();
  }

  /** What each row shows (E2E tests and diagnostics): its label and filled segments. */
  text(): { fiveHour: string; sevenDay: string; filled: [number, number] } {
    const [five, seven] = this.rows as [Row, Row];
    const filled = (r: Row): number => r.segments.filter((s) => s.classList.contains('filled')).length;
    return { fiveHour: five.reset.textContent ?? '', sevenDay: seven.reset.textContent ?? '', filled: [filled(five), filled(seven)] };
  }

  private row(key: Row['key'], name: string, title: string): Row {
    const element = document.createElement('div');
    element.className = 'usage-row';
    element.dataset.window = key;
    const label = document.createElement('span');
    label.className = 'usage-name';
    label.textContent = name;
    const meter = document.createElement('span');
    meter.className = 'usage-meter';
    meter.setAttribute('role', 'meter');
    meter.setAttribute('aria-label', title);
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', '100');
    const segments = Array.from({ length: USAGE_SEGMENTS }, () => {
      const segment = document.createElement('i');
      meter.appendChild(segment);
      return segment;
    });
    const reset = document.createElement('span');
    reset.className = 'usage-reset';
    element.append(label, meter, reset);
    return { key, title, element, meter, segments, reset, shown: '' };
  }

  private render(): void {
    const now = Math.floor(Date.now() / 1000);
    for (const row of this.rows) this.renderRow(row, this.usage[row.key], now);
  }

  private renderRow(row: Row, limit: UsageWindow | null, now: number): void {
    const view = windowView(limit, now);
    const level = view.state === 'none' ? 'none' : view.level;
    const filled = filledSegments(view.left, USAGE_SEGMENTS);
    const updatedMinute = this.usage.at === null ? '' : Math.floor((now - this.usage.at) / 60);
    const shown = `${level}|${filled}|${view.label}|${updatedMinute}|${limit?.resetsAt}|${limit?.usedPercentage}`;
    if (shown === row.shown) return;
    row.shown = shown;
    row.element.dataset.level = level;
    row.segments.forEach((segment, i) => segment.classList.toggle('filled', i < filled));
    row.reset.textContent = view.label;
    row.element.title = tooltip(row.title, view, this.usage, now);
    if (view.state === 'none') row.meter.removeAttribute('aria-valuenow');
    else row.meter.setAttribute('aria-valuenow', String(Math.round(view.left * 100)));
  }
}
