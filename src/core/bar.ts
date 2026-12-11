// A session's bar: the items the window draws in one line under the selected session's terminal
// (`Session.bar`, set by `session.setBar`). `parseBarItems` checks and normalizes items from any
// program (the Model calls it); the text helpers give the line as plain text (`mindal bar show`)
// and the pieces the window draws.
// No Node APIs: the renderer and the CLI import this module.
import { BAR_COLORS, BAR_METER_STYLES, BAR_TIME_DAYS, isBarColor, MindalError, type BarColor, type BarItem, type BarItemStyle, type BarMeterStyle, type BarTimeDay } from './types';

/** Most items in a bar. */
export const MAX_BAR_ITEMS = 64;
/** Most characters of a `text` item (and of a countdown's `done`). */
export const MAX_BAR_TEXT = 200;
/** Most characters of a tooltip. */
export const MAX_BAR_TITLE = 500;
/** `session.setBar`'s `memo` is at most this many bytes as JSON. */
export const MAX_BAR_MEMO_BYTES = 4096;
/** A meter's width in cells: the default and the range. */
export const DEFAULT_METER_WIDTH = 6;
export const MIN_METER_WIDTH = 1;
export const MAX_METER_WIDTH = 20;
/** How a meter without `style` is drawn: with `▰▱` characters. */
export const DEFAULT_METER_STYLE: BarMeterStyle = 'text';
/** The largest Unix time (seconds, either sign) a `Date` holds: `at`, `to`, `from` and `until` stay within it. */
export const MAX_BAR_TIME = 8.64e12;
/** What a countdown shows once its time is reached, unless it says otherwise. */
export const DEFAULT_COUNTDOWN_DONE = '—';
/** A countdown's or a time's `repeat` in seconds: the range (a minute to a year). */
export const MIN_BAR_REPEAT = 60;
export const MAX_BAR_REPEAT = 31_536_000;

const BAR_ITEM_TYPES = ['text', 'meter', 'countdown', 'time', 'separator', 'spacer'] as const;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

// C0 and C1 control characters: `mindal bar show` prints the text raw (the rule names follow).
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/g;

/** A plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` kept within `min`–`max`. */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function fail(what: string, problem: string): never {
  throw new MindalError('invalid_params', `${what}: ${problem}`);
}

/** A string field without control characters, at most `max` characters; undefined when absent. */
function optionalText(item: Record<string, unknown>, key: string, max: number, what: string): string | undefined {
  const value = item[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') fail(what, `${key} must be a string`);
  const text = value.replace(CONTROL_CHARACTERS, '');
  // A code point is at most two UTF-16 units: a much longer string fails without being split.
  if (text.length > max * 2 || [...text].length > max) fail(what, `${key} is longer than ${max} characters`);
  return text;
}

function requiredNumber(item: Record<string, unknown>, key: string, what: string): number {
  const value = item[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(what, `${key} must be a number`);
  return value;
}

function optionalNumber(item: Record<string, unknown>, key: string, what: string): number | undefined {
  const value = item[key];
  if (value === undefined || value === null) return undefined;
  return requiredNumber(item, key, what);
}

/** A Unix time in seconds that a `Date` can hold (`at`, `to`, `from`, `until`). */
function requiredTime(item: Record<string, unknown>, key: string, what: string): number {
  const value = requiredNumber(item, key, what);
  if (Math.abs(value) > MAX_BAR_TIME) fail(what, `${key} must be a Unix time in seconds`);
  return value;
}

function optionalTime(item: Record<string, unknown>, key: string, what: string): number | undefined {
  const value = item[key];
  if (value === undefined || value === null) return undefined;
  return requiredTime(item, key, what);
}

function optionalColor(item: Record<string, unknown>, what: string): BarColor | undefined {
  const value = item.color;
  if (value === undefined || value === null) return undefined;
  if (!isBarColor(value)) fail(what, `color must be one of: ${BAR_COLORS.join(', ')}, or a hex colour #rgb or #rrggbb`);
  return value.toLowerCase() as BarColor;
}

/** The optional fields every drawn item may carry, set only when given. */
function withStyle<T extends object>(item: T, style: BarItemStyle): T & BarItemStyle {
  const styled: T & BarItemStyle = item;
  if (style.color !== undefined) styled.color = style.color;
  if (style.title !== undefined) styled.title = style.title;
  if (style.from !== undefined) styled.from = style.from;
  if (style.until !== undefined) styled.until = style.until;
  return styled;
}

/** A countdown's or a time's `repeat`: rounded and clamped to a minute – a year; undefined when absent. */
function optionalRepeat(item: Record<string, unknown>, what: string): number | undefined {
  const repeat = optionalNumber(item, 'repeat', what);
  return repeat === undefined ? undefined : clamp(Math.round(repeat), MIN_BAR_REPEAT, MAX_BAR_REPEAT);
}

function parseItem(value: unknown, index: number): BarItem {
  const what = `items[${index}]`;
  if (!isRecord(value)) fail(what, 'must be an object');
  const type = value.type;
  if (typeof type !== 'string' || !(BAR_ITEM_TYPES as readonly string[]).includes(type)) {
    fail(what, `type must be one of: ${BAR_ITEM_TYPES.join(', ')}`);
  }
  if (type === 'separator') return { type: 'separator' };
  if (type === 'spacer') return { type: 'spacer' };
  const style: BarItemStyle = {
    color: optionalColor(value, what),
    title: optionalText(value, 'title', MAX_BAR_TITLE, what),
    from: optionalTime(value, 'from', what),
    until: optionalTime(value, 'until', what),
  };
  switch (type) {
    case 'text': {
      const text = optionalText(value, 'text', MAX_BAR_TEXT, what);
      if (text === undefined) fail(what, 'text is required');
      return withStyle({ type: 'text' as const, text }, style);
    }
    case 'meter': {
      const meter: BarItem & { type: 'meter' } = { type: 'meter', value: clamp(requiredNumber(value, 'value', what), 0, 1) };
      if (value.width !== undefined && value.width !== null) {
        const width = Math.round(requiredNumber(value, 'width', what));
        meter.width = clamp(width, MIN_METER_WIDTH, MAX_METER_WIDTH);
      }
      // An unknown style is dropped like an unknown key: a meter from a newer program is drawn
      // as `▰▱` rather than refused.
      if (typeof value.style === 'string' && (BAR_METER_STYLES as readonly string[]).includes(value.style)) {
        meter.style = value.style as BarMeterStyle;
      }
      return withStyle(meter, style);
    }
    case 'time': {
      const time: BarItem & { type: 'time' } = { type: 'time', at: requiredTime(value, 'at', what) };
      if (value.day !== undefined && value.day !== null) {
        if (typeof value.day !== 'string' || !(BAR_TIME_DAYS as readonly string[]).includes(value.day)) {
          fail(what, `day must be one of: ${BAR_TIME_DAYS.join(', ')}`);
        }
        time.day = value.day as BarTimeDay;
      }
      const repeat = optionalRepeat(value, what);
      if (repeat !== undefined) time.repeat = repeat;
      return withStyle(time, style);
    }
    default: {
      const countdown: BarItem & { type: 'countdown' } = { type: 'countdown', to: requiredTime(value, 'to', what) };
      const done = optionalText(value, 'done', MAX_BAR_TEXT, what);
      if (done !== undefined) countdown.done = done;
      const repeat = optionalRepeat(value, what);
      if (repeat !== undefined) countdown.repeat = repeat;
      return withStyle(countdown, style);
    }
  }
}

/**
 * Checks and normalizes bar items from any program: an array of at most 64 items, each of a known
 * `type`; strings lose their C0/C1 control characters (text and `done` at most 200 characters,
 * `title` 500); a colour is a name or a hex colour (stored lower-case); `from`, `until`, `to` and
 * `at` are numbers (`from ≥ until` is accepted: the item never shows); a meter's `value` is
 * clamped to 0–1, its `width` rounded and clamped to 1–20 and its `style` (`text` or `graphic`)
 * kept only when given (any other value is dropped: the meter is text); a `repeat` is rounded and clamped to 60 – 31 536 000 seconds; a time's
 * `day` is `auto` or `never`; unknown keys are dropped (a newer program still draws on an older
 * Mindal). Anything else throws `invalid_params` naming the item (`items[2]: …`).
 */
export function parseBarItems(value: unknown): BarItem[] {
  if (!Array.isArray(value)) throw new MindalError('invalid_params', 'items must be an array');
  if (value.length > MAX_BAR_ITEMS) throw new MindalError('invalid_params', `items: at most ${MAX_BAR_ITEMS} (got ${value.length})`);
  return value.map(parseItem);
}

/** A meter's text, whatever its `style`: `▰` for the part `value` (0–1) of `width` cells, at least one when above 0, `▱` for the rest. */
export function meterText(value: number, width: number = DEFAULT_METER_WIDTH): string {
  const cells = Math.max(0, Math.round(width));
  const part = clamp(value, 0, 1);
  const filled = part > 0 ? clamp(Math.round(part * cells), 1, cells) : 0;
  return '▰'.repeat(filled) + '▱'.repeat(cells - filled);
}

/**
 * Time left in whole minutes, as its two largest units counting from the largest that is not
 * zero: `1d 4h`, `2h 15m`, `15m`; under a minute (or nothing left) `0m`. Minutes are floored.
 */
export function formatRemaining(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes % 60}m`;
}

/** A separator or a spacer: an item that lays the line out and shows no data of its own. */
export function isLayoutItem(item: BarItem): item is BarItem & { type: 'separator' | 'spacer' } {
  return item.type === 'separator' || item.type === 'spacer';
}

/** Whether an item is shown at `now` (Unix seconds): `from ≤ now < until`; a separator or a spacer always is. */
export function itemVisible(item: BarItem, now: number): boolean {
  if (isLayoutItem(item)) return true;
  return (item.from === undefined || item.from <= now) && (item.until === undefined || now < item.until);
}

/** `at`, or with `repeat` once `at` is reached, the first `at + k·repeat` after `now`. */
function repeated(at: number, repeat: number | undefined, now: number): number {
  if (repeat === undefined || repeat <= 0 || at > now) return at;
  return at + (Math.floor((now - at) / repeat) + 1) * repeat;
}

/** The time a countdown counts to at `now`: its `to`, or with `repeat` the next `to + k·repeat` once `to` is reached. */
export function countdownTarget(item: BarItem & { type: 'countdown' }, now: number): number {
  return repeated(item.to, item.repeat, now);
}

/** The time a time item shows at `now`: its `at`, or with `repeat` the next `at + k·repeat` once `at` is reached. */
export function timeTarget(item: BarItem & { type: 'time' }, now: number): number {
  return repeated(item.at, item.repeat, now);
}

function startOfLocalDay(unixSeconds: number): number {
  const date = new Date(unixSeconds * 1000);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / 1000;
}

/** The first local midnight after `now` (Unix seconds). */
function nextLocalMidnight(now: number): number {
  const date = new Date(now * 1000);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime() / 1000;
}

/** `at` (Unix seconds) in local time, 24-hour: `HH:MM`. */
function clockText(at: number): string {
  const date = new Date(at * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `at` (Unix seconds) in local time on its weekday, 24-hour: `Fri 18:40`. Day names are English. */
export function weekdayClock(at: number): string {
  return `${WEEKDAYS[new Date(at * 1000).getDay()] ?? ''} ${clockText(at)}`;
}

/**
 * `at` (Unix seconds) in local time, 24-hour: `HH:MM`, or `Ddd HH:MM` (`Fri 18:40`) when `day` is
 * `auto` and `at` is not on the same local day as `now`. Day names are English.
 */
export function timeText(at: number, day: BarTimeDay, now: number): string {
  if (day === 'never' || startOfLocalDay(at) === startOfLocalDay(now)) return clockText(at);
  return weekdayClock(at);
}

/**
 * The text an item shows at `now` (Unix seconds), whether it is shown or not; a separator is `│`,
 * a spacer `''` (the window draws it as width, `barText` as spaces between items).
 */
export function barItemText(item: BarItem, now: number): string {
  switch (item.type) {
    case 'text':
      return item.text;
    case 'meter':
      return meterText(item.value, item.width ?? DEFAULT_METER_WIDTH);
    case 'countdown': {
      const to = countdownTarget(item, now);
      return to > now ? formatRemaining(to - now) : (item.done ?? DEFAULT_COUNTDOWN_DONE);
    }
    case 'time':
      return timeText(timeTarget(item, now), item.day ?? 'auto', now);
    case 'separator':
      return '│';
    case 'spacer':
      return '';
  }
}

/**
 * Whether the line is drawn at `now` (Unix seconds): some item other than a separator or a spacer
 * is shown then. Otherwise the line goes, as for an empty bar, and comes back when an item is shown.
 */
export function barShown(items: readonly BarItem[], now: number): boolean {
  return items.some((item) => !isLayoutItem(item) && itemVisible(item, now));
}

/** One shown item of the line for `joinBarParts`: whether it is a spacer, and its text. */
export interface BarPart {
  spacer: boolean;
  text: string;
}

/**
 * The shown items' texts back to back; each run of spacers between two drawn items is two spaces,
 * a run at the start or the end nothing. `barText` and the window's `SessionBar.text()` (which
 * reads its drawn spans) both join with it.
 */
export function joinBarParts(parts: Iterable<BarPart>): string {
  let text = '';
  let drawn = false;
  let spaced = false;
  for (const part of parts) {
    if (part.spacer) {
      spaced = drawn;
      continue;
    }
    if (spaced) text += '  ';
    spaced = false;
    drawn = true;
    text += part.text;
  }
  return text;
}

/**
 * The bar as plain text at `now` (Unix seconds): the texts of the items shown then, joined by
 * `joinBarParts` (each run of spacers between two drawn items is two spaces, a run at the start
 * or the end nothing).
 */
export function barText(items: readonly BarItem[], now: number): string {
  return joinBarParts(
    items
      .filter((item) => itemVisible(item, now))
      .map((item) => ({ spacer: item.type === 'spacer', text: barItemText(item, now) })),
  );
}

/**
 * The next time (Unix seconds, at or after `now`) past which the line's text changes without new
 * items: a shown countdown's next whole minute left (or its target), a shown time item's target
 * passing when it repeats, the next local midnight while a time item with `day: 'auto'` is shown,
 * an item's `from` or `until` still ahead. Undefined when nothing will change.
 */
export function nextBarChange(items: readonly BarItem[], now: number): number | undefined {
  let next: number | undefined;
  const consider = (time: number): void => {
    if (time >= now && (next === undefined || time < next)) next = time;
  };
  for (const item of items) {
    if (isLayoutItem(item)) continue;
    if (item.from !== undefined && item.from > now) consider(item.from);
    if (item.until !== undefined && item.until > now) consider(item.until);
    if (!itemVisible(item, now)) continue;
    if (item.type === 'countdown') {
      const to = countdownTarget(item, now);
      // The shown minutes stay while at least that many whole minutes are left.
      if (to > now) consider(to - Math.floor((to - now) / 60) * 60);
    } else if (item.type === 'time') {
      if (item.repeat !== undefined) consider(timeTarget(item, now));
      if ((item.day ?? 'auto') === 'auto') consider(nextLocalMidnight(now));
    }
  }
  return next;
}
