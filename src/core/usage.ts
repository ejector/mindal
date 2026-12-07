// Claude subscription limits: the 5-hour and the weekly window that Claude Code passes to its
// status line command (`rate_limits` in the JSON on its stdin, claude.ai Pro/Max/Ultra only;
// https://code.claude.com/docs/en/statusline). `mindal usage report` is that command (installed
// by `mindal setup claude`): it reads the JSON and sends the windows with `usage.report`; the Model
// keeps the latest (`mergeWindow`) and the window's usage bar shows them (`windowView`).
// No Node APIs: the renderer imports this module.
import type { Usage, UsageWindow } from './types';

/** The usage before any report. */
export const NO_USAGE: Usage = { fiveHour: null, sevenDay: null, at: null };

/** The windows a report carries; an absent one was not reported. */
export interface UsageReport {
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
}

/**
 * Two reset times closer than this name the same window. The next 5-hour window resets at least
 * five hours after the last one, so a gap of an hour separates windows safely while tolerating a
 * reset time that moves a little between reports.
 */
export const SAME_WINDOW_SECONDS = 3600;

/** A window from a value of any shape: `{usedPercentage, resetsAt}`, or null when it is not one. */
export function toUsageWindow(value: unknown): UsageWindow | null {
  if (typeof value !== 'object' || value === null) return null;
  const { usedPercentage, resetsAt } = value as Record<string, unknown>;
  if (typeof usedPercentage !== 'number' || !Number.isFinite(usedPercentage)) return null;
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  return { usedPercentage: Math.min(100, Math.max(0, usedPercentage)), resetsAt };
}

/**
 * The windows in Claude Code's status line JSON (`rate_limits.five_hour` / `seven_day` with
 * `used_percentage` and `resets_at`), or null when it has none: an API-key login, or no answer
 * from the API yet in that Claude session.
 */
export function usageFromStatusLine(input: unknown): UsageReport | null {
  if (typeof input !== 'object' || input === null) return null;
  const limits = (input as Record<string, unknown>).rate_limits;
  if (typeof limits !== 'object' || limits === null) return null;
  const window = (value: unknown): UsageWindow | null => {
    if (typeof value !== 'object' || value === null) return null;
    const { used_percentage, resets_at } = value as Record<string, unknown>;
    return toUsageWindow({ usedPercentage: used_percentage, resetsAt: resets_at });
  };
  const report: UsageReport = {};
  const fiveHour = window((limits as Record<string, unknown>).five_hour);
  const sevenDay = window((limits as Record<string, unknown>).seven_day);
  if (fiveHour) report.fiveHour = fiveHour;
  if (sevenDay) report.sevenDay = sevenDay;
  return fiveHour || sevenDay ? report : null;
}

/**
 * The window to keep after a report of `incoming` at `now` (Unix seconds). Every Claude Code
 * session on the machine reports, an idle one with what it saw at its last answer, so a report
 * never takes the usage back: a report for a window that is already over, or for an earlier
 * window than the one kept, is ignored; a later window replaces the kept one (the old one reset);
 * for the same window the higher usage wins.
 */
export function mergeWindow(stored: UsageWindow | null, incoming: UsageWindow, now: number): UsageWindow | null {
  if (incoming.resetsAt <= now) return stored;
  if (stored === null || stored.resetsAt <= now) return incoming;
  if (incoming.resetsAt > stored.resetsAt + SAME_WINDOW_SECONDS) return incoming;
  if (incoming.resetsAt < stored.resetsAt - SAME_WINDOW_SECONDS) return stored;
  return { usedPercentage: Math.max(stored.usedPercentage, incoming.usedPercentage), resetsAt: incoming.resetsAt };
}

/**
 * Time left as its two largest units, counting from the largest that is not zero: `1d 4h`,
 * `2h 15m`, `15m 30s`, `45s`. Seconds are floored; nothing left is `0s`.
 */
export function formatRemaining(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

/** How much of a window is left, by colour: plenty, low (25 % or less), critical (10 % or less). */
export type UsageLevel = 'ok' | 'low' | 'critical';

export const LOW_FRACTION = 0.25;
export const CRITICAL_FRACTION = 0.1;

/**
 * What the usage bar shows for one window at `now`: `none` (never reported: empty bar, `—`),
 * `reset` (its reset time has passed and no new report came: a full bar, `—`) or `active` (the
 * part left and the time to the reset).
 */
export type UsageWindowView =
  | { state: 'none'; left: 0; label: '—' }
  | { state: 'reset'; left: 1; label: '—'; level: 'ok'; resetsAt: number }
  | { state: 'active'; left: number; label: string; level: UsageLevel; usedPercentage: number; resetsAt: number };

export function windowView(window: UsageWindow | null, now: number): UsageWindowView {
  if (window === null) return { state: 'none', left: 0, label: '—' };
  if (now >= window.resetsAt) return { state: 'reset', left: 1, label: '—', level: 'ok', resetsAt: window.resetsAt };
  const left = Math.min(1, Math.max(0, 1 - window.usedPercentage / 100));
  const level: UsageLevel = left <= CRITICAL_FRACTION ? 'critical' : left <= LOW_FRACTION ? 'low' : 'ok';
  return { state: 'active', left, label: formatRemaining(window.resetsAt - now), level, usedPercentage: window.usedPercentage, resetsAt: window.resetsAt };
}

/** Filled segments of a bar of `segments` for the part `left`; anything left shows at least one. */
export function filledSegments(left: number, segments: number): number {
  if (left <= 0) return 0;
  return Math.min(segments, Math.max(1, Math.round(left * segments)));
}
