// A session's bar: the items the window draws in one line under the selected session's terminal
// (`Session.bar`, set by `session.setBar`). `parseBarItems` checks and normalizes items from any
// program (the Model calls it); the text helpers give the line as plain text (`mindal bar show`)
// and the pieces the window draws.
// No Node APIs: the renderer and the CLI import this module.
import { BAR_COLORS, MindalError, type BarColor, type BarItem } from './types';

/** Most items in a bar. */
export const MAX_BAR_ITEMS = 32;
/** Most characters of a `text` item (and of a countdown's `done`). */
export const MAX_BAR_TEXT = 200;
/** Most characters of a tooltip. */
export const MAX_BAR_TITLE = 500;
/** A meter's width in cells: the default and the range. */
export const DEFAULT_METER_WIDTH = 6;
export const MIN_METER_WIDTH = 1;
export const MAX_METER_WIDTH = 20;
/** What a countdown shows once its time is reached, unless it says otherwise. */
export const DEFAULT_COUNTDOWN_DONE = '—';

const BAR_ITEM_TYPES = ['text', 'meter', 'countdown', 'separator'] as const;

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

function optionalColor(item: Record<string, unknown>, what: string): BarColor | undefined {
  const value = item.color;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(BAR_COLORS as readonly string[]).includes(value)) {
    fail(what, `color must be one of: ${BAR_COLORS.join(', ')}`);
  }
  return value as BarColor;
}

/** The optional fields every drawn item may carry, set only when given. */
function withStyle<T extends object>(item: T, color: BarColor | undefined, title: string | undefined): T & { color?: BarColor; title?: string } {
  const styled: T & { color?: BarColor; title?: string } = item;
  if (color !== undefined) styled.color = color;
  if (title !== undefined) styled.title = title;
  return styled;
}

function parseItem(value: unknown, index: number): BarItem {
  const what = `items[${index}]`;
  if (!isRecord(value)) fail(what, 'must be an object');
  const type = value.type;
  if (typeof type !== 'string' || !(BAR_ITEM_TYPES as readonly string[]).includes(type)) {
    fail(what, `type must be one of: ${BAR_ITEM_TYPES.join(', ')}`);
  }
  if (type === 'separator') return { type: 'separator' };
  const color = optionalColor(value, what);
  const title = optionalText(value, 'title', MAX_BAR_TITLE, what);
  switch (type) {
    case 'text': {
      const text = optionalText(value, 'text', MAX_BAR_TEXT, what);
      if (text === undefined) fail(what, 'text is required');
      return withStyle({ type: 'text' as const, text }, color, title);
    }
    case 'meter': {
      const meter: BarItem & { type: 'meter' } = { type: 'meter', value: clamp(requiredNumber(value, 'value', what), 0, 1) };
      if (value.width !== undefined && value.width !== null) {
        const width = Math.round(requiredNumber(value, 'width', what));
        meter.width = clamp(width, MIN_METER_WIDTH, MAX_METER_WIDTH);
      }
      return withStyle(meter, color, title);
    }
    default: {
      const countdown: BarItem & { type: 'countdown' } = { type: 'countdown', to: requiredNumber(value, 'to', what) };
      const done = optionalText(value, 'done', MAX_BAR_TEXT, what);
      if (done !== undefined) countdown.done = done;
      return withStyle(countdown, color, title);
    }
  }
}

/**
 * Checks and normalizes bar items from any program: an array of at most 32 items, each of a known
 * `type`; strings lose their C0/C1 control characters (text and `done` at most 200 characters,
 * `title` 500); a meter's `value` is clamped to 0–1 and its `width` rounded and clamped to 1–20;
 * unknown keys are dropped (a newer program still draws on an older Mindal). Anything else throws
 * `invalid_params` naming the item (`items[2]: …`).
 */
export function parseBarItems(value: unknown): BarItem[] {
  if (!Array.isArray(value)) throw new MindalError('invalid_params', 'items must be an array');
  if (value.length > MAX_BAR_ITEMS) throw new MindalError('invalid_params', `items: at most ${MAX_BAR_ITEMS} (got ${value.length})`);
  return value.map(parseItem);
}

/** A meter's text: `▰` for the part `value` (0–1) of `width` cells, at least one when above 0, `▱` for the rest. */
export function meterText(value: number, width: number = DEFAULT_METER_WIDTH): string {
  const cells = Math.max(0, Math.round(width));
  const part = clamp(value, 0, 1);
  const filled = part > 0 ? clamp(Math.round(part * cells), 1, cells) : 0;
  return '▰'.repeat(filled) + '▱'.repeat(cells - filled);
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

/** The text an item shows at `now` (Unix seconds); a separator is `│`. */
export function barItemText(item: BarItem, now: number): string {
  switch (item.type) {
    case 'text':
      return item.text;
    case 'meter':
      return meterText(item.value, item.width ?? DEFAULT_METER_WIDTH);
    case 'countdown':
      return item.to > now ? formatRemaining(item.to - now) : (item.done ?? DEFAULT_COUNTDOWN_DONE);
    case 'separator':
      return '│';
  }
}

/** The bar as plain text at `now` (Unix seconds): the items' texts back to back. */
export function barText(items: readonly BarItem[], now: number): string {
  return items.map((item) => barItemText(item, now)).join('');
}
