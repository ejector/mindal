// The bar template: what `mindal bar report` draws in a session's bar. A text file (the built-in
// default or the user's `<dataDir>/bar.txt`) with settings and one line per plan kind:
//
//   # a comment
//   meters: used
//   meter width: 10
//   meter style: text
//   subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}
//   api: {spacer}{plan} │ {model} {effort} │ {cost}
//
// Text is drawn as written; `│` is a separator; `{blocks}` are filled in from the status line JSON
// (or the limits given) and the plan (`{plan}`, `{5h}`, `{cost}`, …); `{name|colour}` and
// `{"text"|colour}` give a colour (a name or `#rgb` / `#rrggbb`). A part of the line (between
// separators) whose blocks all have no data is dropped with one neighbouring separator; a block
// without data in a part that stays takes one of the spaces around it, so no doubled space is
// left. `{spacer}` takes the line's free
// width in the window and bounds parts like `│`: the line is split at spacers into segments, each
// drawn as a whole line, the text next to a spacer without its spaces. A limit
// window with a reset time is drawn twice: as reported until the reset, estimated after it (the
// window shows its items by their `from` / `until`). Mistakes become red items naming the
// problem; the rest is drawn.
// The template has no code: nothing in it can run.
// No Node APIs: the renderer and the CLI may import this module.
import { DEFAULT_METER_STYLE, MAX_BAR_ITEMS, MAX_BAR_TEXT, MAX_BAR_TIME, MAX_BAR_TITLE, MAX_METER_WIDTH, MIN_METER_WIDTH, clamp, isLayoutItem, isRecord, weekdayClock } from './bar';
import { BAR_COLORS, BAR_METER_STYLES, isBarColor, type BarColor, type BarItem, type BarMeterStyle, type BarTimeDay } from './types';

/** The plan kinds a template line may be for. */
export const BAR_TEMPLATE_KINDS = ['subscription', 'extra', 'api', 'cloud', 'free'] as const;
export type BarTemplateKind = (typeof BAR_TEMPLATE_KINDS)[number];

/** The blocks a template may use. */
export const BAR_TEMPLATE_BLOCKS = [
  'plan',
  '5h',
  '5h.meter',
  '5h.percent',
  '5h.left',
  '5h.used',
  '5h.at',
  '5h.reset',
  'week',
  'week.meter',
  'week.percent',
  'week.left',
  'week.used',
  'week.at',
  'week.reset',
  'cost',
  'model',
  'effort',
  'context',
  'context.left',
  'spacer',
] as const;

/** What a meter and `{….percent}` show: the part used (grows) or the part left (shrinks). */
const BAR_METER_MODES = ['used', 'left'] as const;
type BarMeterMode = (typeof BAR_METER_MODES)[number];

/** The template's settings: lines `meters: used | left`, `meter width: <1–20>` and `meter style: text | graphic`. */
interface BarTemplateSettings {
  meters: BarMeterMode;
  meterWidth: number;
  meterStyle: BarMeterStyle;
}

/** A template meter's width in cells unless `meter width` says otherwise. */
export const DEFAULT_TEMPLATE_METER_WIDTH = 10;
const DEFAULT_BAR_TEMPLATE_SETTINGS: BarTemplateSettings = { meters: 'used', meterWidth: DEFAULT_TEMPLATE_METER_WIDTH, meterStyle: DEFAULT_METER_STYLE };

/** A template meter of `value` (0–1) by the settings: their width, and `style: 'graphic'` only with `meter style: graphic`. */
function settingsMeter(value: number, settings: BarTemplateSettings): BarItem & { type: 'meter' } {
  const meter: BarItem & { type: 'meter' } = { type: 'meter', value, width: settings.meterWidth };
  if (settings.meterStyle === 'graphic') meter.style = 'graphic';
  return meter;
}

/** The plan as the template needs it (`ClaudePlan` of `src/core/claude-plan.ts` is one). */
export interface BarTemplatePlan {
  kind: 'subscription' | 'free' | 'api' | 'cloud';
  name: string;
  extraUsage: boolean;
}

/** A limit window as reported: the percent used (0–100) and the reset time (Unix seconds). */
export interface BarLimitWindow {
  used?: number;
  resetsAt?: number;
}

/** The limit windows the limit blocks draw (`rate_limits.five_hour` and `seven_day`). */
export interface BarLimits {
  fiveHour?: BarLimitWindow;
  sevenDay?: BarLimitWindow;
}

export interface BarTemplateData {
  /** The status line JSON Claude Code sent. */
  statusLine: unknown;
  plan: BarTemplatePlan;
  /** The limit windows to draw; when absent, those of the status line (`statusLineLimits`). */
  limits?: BarLimits;
}

export interface BarTemplateOptions {
  /** The template's name in error messages. */
  name?: string;
}

/** A meter is red at this part used or more (in percent)… */
export const CRITICAL_USED_PERCENT = 90;
/** …and yellow at this part used or more. */
export const LOW_USED_PERCENT = 75;

/** The lengths of the limit windows in seconds: after a reset the next one is this far ahead. */
export const FIVE_HOUR_SECONDS = 5 * 3600;
export const WEEK_SECONDS = 7 * 86_400;

export const COST_TITLE = 'Estimated cost of this Claude session at API prices; not your bill';

const SEPARATOR = '│';
/** How much of a wrong name an error item quotes. */
const QUOTE_LIMIT = 40;

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function codePoints(text: string): string[] {
  return [...text];
}

/** `text` cut to at most `max` characters (code points), ending with `…` when cut. */
function shorten(text: string, max: number): string {
  const chars = codePoints(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** The times between which an item is shown (`BarItemStyle`'s `from` / `until`). */
interface Shown {
  from?: number;
  until?: number;
}

/** `item` with the colour, tooltip and times that are set. */
function styled<T extends BarItem & { type: 'text' | 'meter' | 'countdown' | 'time' }>(item: T, color?: BarColor, title?: string, shown: Shown = {}): T {
  if (color !== undefined) item.color = color;
  if (title !== undefined) item.title = shorten(title, MAX_BAR_TITLE);
  if (shown.from !== undefined) item.from = shown.from;
  if (shown.until !== undefined) item.until = shown.until;
  return item;
}

/**
 * A text item with only the fields that are set, text and tooltip shortened to the Model's limits
 * (block data such as the model or plan name comes from outside and has no limit of its own).
 */
function textItem(text: string, color?: BarColor, title?: string, shown?: Shown): BarItem {
  return styled({ type: 'text', text: shorten(text, MAX_BAR_TEXT) }, color, title, shown);
}

/** A red item for a mistake (in the template or its file), the explanation in its tooltip when given. */
export function barErrorItem(text: string, title?: string): BarItem {
  return textItem(text, 'red', title);
}

/** The level colour of a meter by the rounded percent used: red at 90 % or more, yellow at 75 % or more, else none. */
export function levelColor(usedPercent: number): BarColor | undefined {
  if (usedPercent >= CRITICAL_USED_PERCENT) return 'red';
  if (usedPercent >= LOW_USED_PERCENT) return 'yellow';
  return undefined;
}

// ---- Data from the status line ----

/**
 * A limit window from outside data, checked: the percent used clamped to 0–100, a reset time
 * kept only when it is a positive number far enough inside a `Date` for the next resets too;
 * undefined when neither is left.
 */
function checkedWindow(usedValue: unknown, resetsAtValue: unknown): BarLimitWindow | undefined {
  const window: BarLimitWindow = {};
  const used = finite(usedValue);
  const resetsAt = finite(resetsAtValue);
  if (used !== undefined) window.used = clamp(used, 0, 100);
  if (resetsAt !== undefined && resetsAt > 0 && resetsAt <= MAX_BAR_TIME / 2) window.resetsAt = resetsAt;
  return window.used === undefined && window.resetsAt === undefined ? undefined : window;
}

/** `fiveHour` and `sevenDay` as `BarLimits`, those that are set. */
function limitsOf(fiveHour: BarLimitWindow | undefined, sevenDay: BarLimitWindow | undefined): BarLimits {
  const limits: BarLimits = {};
  if (fiveHour !== undefined) limits.fiveHour = fiveHour;
  if (sevenDay !== undefined) limits.sevenDay = sevenDay;
  return limits;
}

/** A `rate_limits` window (`five_hour` / `seven_day`), or undefined without one. */
function statusLineWindow(rateLimits: Record<string, unknown>, key: string): BarLimitWindow | undefined {
  const value = rateLimits[key];
  return isRecord(value) ? checkedWindow(value.used_percentage, value.resets_at) : undefined;
}

/** The limit windows of a status line JSON (`rate_limits.five_hour`, `seven_day`): those with a number. */
export function statusLineLimits(statusLine: unknown): BarLimits {
  if (!isRecord(statusLine) || !isRecord(statusLine.rate_limits)) return {};
  return limitsOf(statusLineWindow(statusLine.rate_limits, 'five_hour'), statusLineWindow(statusLine.rate_limits, 'seven_day'));
}

/**
 * Limit windows given from outside (`BarTemplateData.limits`, a report's memo) through the status
 * line's checks; anything that is not a `BarLimits` shape is left out.
 */
export function checkedLimits(limits: unknown): BarLimits {
  if (!isRecord(limits)) return {};
  const window = (value: unknown): BarLimitWindow | undefined => (isRecord(value) ? checkedWindow(value.used, value.resetsAt) : undefined);
  return limitsOf(window(limits.fiveHour), window(limits.sevenDay));
}

/** How a limit block draws its window. */
interface LimitKind {
  label: string;
  /** The window's length in seconds. */
  length: number;
  /** Whether the reset's clock time shows the weekday when it is not today. */
  day: BarTimeDay;
}

const FIVE_HOUR: LimitKind = { label: '5-hour limit', length: FIVE_HOUR_SECONDS, day: 'never' };
const WEEK: LimitKind = { label: 'Weekly limit', length: WEEK_SECONDS, day: 'auto' };

/** The percent text of a meter: the rounded part used or what is left of it, by `meters`. */
function percentShown(usedPercent: number, meters: BarMeterMode): number {
  const used = Math.round(clamp(usedPercent, 0, 100));
  return meters === 'used' ? used : 100 - used;
}

/** A meter of `usedPercent` drawn by the settings; with `level`, coloured by the rounded part used (unless `color` is given). */
function meterItem(usedPercent: number, settings: BarTemplateSettings, level: boolean, color: BarColor | undefined, title: string, shown?: Shown): BarItem {
  const used = clamp(usedPercent, 0, 100);
  const part = settings.meters === 'used' ? used : 100 - used;
  const meter = settingsMeter(part / 100, settings);
  return styled(meter, color ?? (level ? levelColor(Math.round(used)) : undefined), title, shown);
}

/** The items of one state of a limit window: the real one, or the estimate after its reset. */
interface WindowParts {
  meter?: BarItem;
  percent?: BarItem;
  used?: BarItem;
  left?: BarItem;
  at?: BarItem;
  reset?: BarItem;
}

interface WindowState {
  /** Percent used; undefined when not reported. */
  used?: number;
  /** The reset the countdown and the clock time show. */
  target?: number;
  /** The countdown's and the clock time's repeat (the estimate). */
  repeat?: number;
  /** Whether the meter takes a level colour (not the estimate). */
  level: boolean;
  title: string;
  shown: Shown;
}

function windowParts(kind: LimitKind, state: WindowState, color: BarColor | undefined, settings: BarTemplateSettings): WindowParts {
  const parts: WindowParts = {};
  const { title, shown } = state;
  if (state.used !== undefined) {
    parts.meter = meterItem(state.used, settings, state.level, color, title, shown);
    parts.percent = textItem(`${percentShown(state.used, settings.meters)}%`, color, title, shown);
    parts.used = textItem(`${percentShown(state.used, 'used')}%`, color, title, shown);
    parts.left = textItem(`${percentShown(state.used, 'left')}%`, color, title, shown);
  }
  if (state.target !== undefined) {
    const at: BarItem & { type: 'time' } = { type: 'time', at: state.target, day: kind.day };
    const reset: BarItem & { type: 'countdown' } = { type: 'countdown', to: state.target };
    if (state.repeat !== undefined) at.repeat = reset.repeat = state.repeat;
    parts.at = styled(at, color, title, shown);
    parts.reset = styled(reset, color, title, shown);
  }
  return parts;
}

/**
 * A limit window's states: the reported one (until its reset), and with a reset time the
 * estimate from then on (nothing used, the next reset a window's length later, repeating, until
 * Claude's next answer). A reset already passed leaves only the estimate, anchored at it.
 */
function windowStates(kind: LimitKind, window: BarLimitWindow, settings: BarTemplateSettings, now: number): WindowState[] {
  const states: WindowState[] = [];
  const { used, resetsAt } = window;
  if (resetsAt === undefined || resetsAt > now) {
    const parts: string[] = [];
    if (used !== undefined) parts.push(`${percentShown(used, settings.meters)}% ${settings.meters}`);
    if (resetsAt !== undefined) parts.push(`resets ${weekdayClock(resetsAt)}`);
    const title = parts.length > 0 ? `${kind.label}: ${parts.join(', ')}` : kind.label;
    states.push({ used, target: resetsAt, level: true, title, shown: resetsAt === undefined ? {} : { until: resetsAt } });
  }
  if (resetsAt !== undefined) {
    const ahead = resetsAt > now;
    const next = ahead ? resetsAt + kind.length : resetsAt + (Math.floor((now - resetsAt) / kind.length) + 1) * kind.length;
    // The reset the estimate starts from: the reported one, or the latest passed one in the chain.
    const latest = next - kind.length;
    states.push({
      used: used === undefined ? undefined : 0,
      target: next,
      repeat: kind.length,
      level: false,
      title: `${kind.label}: reset at ${weekdayClock(latest)}; next reset estimated at ${weekdayClock(next)} until Claude's next answer`,
      shown: ahead ? { from: resetsAt } : {},
    });
  }
  return states;
}

function windowBlock(kind: LimitKind, part: string, window: BarLimitWindow | undefined, color: BarColor | undefined, ctx: LineContext): BarItem[] {
  if (window === undefined) return [];
  const states = windowStates(kind, window, ctx.settings, ctx.now).map((state) => windowParts(kind, state, color, ctx.settings));
  // Each part a pair: the real item until the reset, the estimate from it.
  const pick = (key: keyof WindowParts): BarItem[] => states.flatMap((parts) => (parts[key] === undefined ? [] : [parts[key]]));
  switch (part) {
    case 'meter':
    case 'percent':
    case 'used':
    case 'left':
    case 'at':
    case 'reset':
      return pick(part);
    default: {
      const groups = [pick('meter'), pick('percent'), pick('at')].filter((group) => group.length > 0);
      return groups.flatMap((group, index) => (index === 0 ? group : [textItem(' '), ...group]));
    }
  }
}

function costBlock(statusLine: unknown, color: BarColor | undefined): BarItem[] {
  if (!isRecord(statusLine) || !isRecord(statusLine.cost)) return [];
  const cost = finite(statusLine.cost.total_cost_usd);
  return cost === undefined || cost < 0 ? [] : [textItem(`$${cost.toFixed(2)}`, color, COST_TITLE)];
}

function modelBlock(statusLine: unknown, color: BarColor | undefined): BarItem[] {
  if (!isRecord(statusLine) || !isRecord(statusLine.model)) return [];
  const { display_name: displayName, id } = statusLine.model;
  const name = typeof displayName === 'string' && displayName.trim() !== '' ? displayName : id;
  return typeof name === 'string' && name.trim() !== '' ? [textItem(name.trim(), color)] : [];
}

/** The symbol of each known effort level (by the lower-cased level). */
const EFFORT_SYMBOLS: ReadonlyMap<string, string> = new Map([
  ['low', '◔'],
  ['medium', '◑'],
  ['high', '◕'],
  ['xhigh', '●'],
  ['max', '●'],
]);

/** The reasoning effort (`effort.level`): the symbol and the level, the level alone when unknown. */
function effortBlock(statusLine: unknown, color: BarColor | undefined): BarItem[] {
  if (!isRecord(statusLine) || !isRecord(statusLine.effort)) return [];
  const { level } = statusLine.effort;
  if (typeof level !== 'string' || level.trim() === '') return [];
  const name = level.trim();
  const symbol = EFFORT_SYMBOLS.get(name.toLowerCase());
  return [textItem(symbol === undefined ? name : `${symbol} ${name}`, color, `Reasoning effort: ${name}`)];
}

/** The context left in percent: `remaining_percentage`, else 100 − `used_percentage`. */
function contextLeft(statusLine: unknown): number | undefined {
  if (!isRecord(statusLine) || !isRecord(statusLine.context_window)) return undefined;
  const remaining = finite(statusLine.context_window.remaining_percentage);
  if (remaining !== undefined) return clamp(remaining, 0, 100);
  const used = finite(statusLine.context_window.used_percentage);
  return used === undefined ? undefined : 100 - clamp(used, 0, 100);
}

function contextBlock(part: string | undefined, color: BarColor | undefined, ctx: LineContext): BarItem[] {
  const left = contextLeft(ctx.data.statusLine);
  if (left === undefined) return [];
  const shownLeft = Math.round(left);
  if (part === 'left') return [textItem(`${shownLeft}%`, color, `Context: ${shownLeft}% left`)];
  const used = ctx.settings.meters === 'used';
  const title = `Context: ${used ? 100 - shownLeft : shownLeft}% ${ctx.settings.meters}`;
  // The level colour follows the percent the tooltip shows: 100 − the rounded part left.
  const meter = settingsMeter((used ? 100 - left : left) / 100, ctx.settings);
  return [styled(meter, color ?? levelColor(100 - shownLeft), title)];
}

/** A block's name before its `.part`: `5h` of `5h.meter`. */
type BlockBase = (typeof BAR_TEMPLATE_BLOCKS)[number] extends infer Name
  ? Name extends `${infer Base}.${string}`
    ? Base
    : Name
  : never;

/** A block's items (empty: no data), or undefined for an unknown block. */
function blockItems(name: string, color: BarColor | undefined, ctx: LineContext): BarItem[] | undefined {
  if (!(BAR_TEMPLATE_BLOCKS as readonly string[]).includes(name)) return undefined;
  const [base, part] = name.split('.') as [BlockBase, string | undefined];
  switch (base) {
    case 'plan':
      return ctx.data.plan.name.trim() === '' ? [] : [textItem(ctx.data.plan.name, color)];
    case '5h':
      return windowBlock(FIVE_HOUR, part ?? '', ctx.limits.fiveHour, color, ctx);
    case 'week':
      return windowBlock(WEEK, part ?? '', ctx.limits.sevenDay, color, ctx);
    case 'cost':
      return costBlock(ctx.data.statusLine, color);
    case 'model':
      return modelBlock(ctx.data.statusLine, color);
    case 'effort':
      return effortBlock(ctx.data.statusLine, color);
    case 'context':
      return contextBlock(part, color, ctx);
    case 'spacer':
      // A layout token (`readBlock`), never a block with items.
      return [];
    default: {
      const unhandled: never = base;
      throw new Error(`Block without items: ${String(unhandled)}`);
    }
  }
}

// ---- One line ----

type Token =
  | { type: 'text'; text: string }
  | { type: 'separator' }
  /** `{spacer}`: a boundary of a part, drawn as the line's free width. */
  | { type: 'spacer' }
  /** Coloured text from `{"text"|colour}`: always drawn. */
  | { type: 'item'; item: BarItem }
  /** A mistake: always drawn, and keeps its part of the line. */
  | { type: 'error'; item: BarItem }
  /** A block: no items means no data. */
  | { type: 'block'; items: BarItem[] };

interface LineContext {
  where: string;
  data: BarTemplateData;
  limits: BarLimits;
  settings: BarTemplateSettings;
  now: number;
}

/** A `|colour`: a name or a hex colour (lower-cased); undefined without one, null when wrong. */
function parseColor(raw: string | undefined): BarColor | undefined | null {
  if (raw === undefined) return undefined;
  const color = raw.trim();
  return isBarColor(color) ? (color.toLowerCase() as BarColor) : null;
}

const COLORS_HINT = `colours: ${BAR_COLORS.join(', ')}, or a hex colour #rgb or #rrggbb`;

/** The index of the first `}`, `{` or `│` from `start`, or the line's length. */
function blockEnd(line: string, start: number): number {
  for (let i = start; i < line.length; i++) {
    const c = line[i];
    if (c === '}' || c === '{' || c === SEPARATOR) return i;
  }
  return line.length;
}

/** Reads the block that starts with the `{` at `start`: its token and the index after it. */
function readBlock(line: string, start: number, ctx: LineContext): { token: Token; end: number } {
  let i = start + 1;
  // `{ "text" }` as well as `{"text"}`, like `{ plan }`.
  while (line[i] === ' ' || line[i] === '\t') i++;
  const unclosed = (shown: string, end: number): { token: Token; end: number } => ({
    token: { type: 'error', item: barErrorItem(`{${shorten(shown.trim(), QUOTE_LIMIT)}?`, `${ctx.where}: "{" without a closing "}"`) },
    end,
  });

  if (line[i] === '"') {
    // `{"text"}` or `{"text"|colour}`: `\"` is `"` and `\\` is `\`.
    let text = '';
    let closed = false;
    for (i++; i < line.length; i++) {
      const c = line[i];
      const next = line[i + 1];
      if (c === '\\' && (next === '"' || next === '\\')) {
        text += next;
        i++;
      } else if (c === '"') {
        closed = true;
        i++;
        break;
      } else {
        text += c;
      }
    }
    if (!closed) {
      return {
        token: { type: 'error', item: barErrorItem(`{"${shorten(text, QUOTE_LIMIT)}?`, `${ctx.where}: a quoted text without its closing quote`) },
        end: line.length,
      };
    }
    const end = blockEnd(line, i);
    if (line[end] !== '}') return unclosed(`"${text}"${line.slice(i, end)}`, end);
    const raw = line.slice(i, end);
    const rest = raw.trimStart();
    if (rest !== '' && !rest.startsWith('|')) {
      return {
        token: { type: 'error', item: barErrorItem(`{"${shorten(text, QUOTE_LIMIT)}"${shorten(raw, QUOTE_LIMIT)}?}`, `${ctx.where}: expected "|colour" or "}" after the quoted text`) },
        end: end + 1,
      };
    }
    const color = parseColor(rest === '' ? undefined : rest.slice(1));
    if (color === null) {
      return {
        token: { type: 'error', item: barErrorItem(`{"${shorten(text, QUOTE_LIMIT)}"${shorten(raw, QUOTE_LIMIT)}?}`, `${ctx.where}: unknown colour "${shorten(rest.slice(1).trim(), QUOTE_LIMIT)}"; ${COLORS_HINT}`) },
        end: end + 1,
      };
    }
    return { token: { type: 'item', item: textItem(text, color) }, end: end + 1 };
  }

  const end = blockEnd(line, start + 1);
  const inner = line.slice(start + 1, end);
  if (line[end] !== '}') return unclosed(inner, end);
  const bar = inner.indexOf('|');
  const name = (bar < 0 ? inner : inner.slice(0, bar)).trim();
  const color = parseColor(bar < 0 ? undefined : inner.slice(bar + 1));
  const shown = `{${shorten(inner.trim(), QUOTE_LIMIT)}?}`;
  if (name === 'spacer') {
    if (bar < 0) return { token: { type: 'spacer' }, end: end + 1 };
    return { token: { type: 'error', item: barErrorItem(shown, `${ctx.where}: a spacer takes no colour; write {spacer}`) }, end: end + 1 };
  }
  if (color === null) {
    const raw = inner.slice(bar + 1).trim();
    return { token: { type: 'error', item: barErrorItem(shown, `${ctx.where}: unknown colour "${shorten(raw, QUOTE_LIMIT)}"; ${COLORS_HINT}`) }, end: end + 1 };
  }
  const items = blockItems(name, color, ctx);
  if (items === undefined) {
    return {
      token: { type: 'error', item: barErrorItem(shown, `${ctx.where}: unknown block "${shorten(name, QUOTE_LIMIT)}"; blocks: ${BAR_TEMPLATE_BLOCKS.join(', ')}`) },
      end: end + 1,
    };
  }
  return { token: { type: 'block', items }, end: end + 1 };
}

function tokenize(line: string, ctx: LineContext): Token[] {
  const tokens: Token[] = [];
  let text = '';
  const flush = (): void => {
    if (text !== '') tokens.push({ type: 'text', text });
    text = '';
  };
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    const next = line[i + 1];
    if ((c === '{' && next === '{') || (c === '}' && next === '}')) {
      text += c;
      i += 2;
    } else if (c === SEPARATOR) {
      flush();
      tokens.push({ type: 'separator' });
      i++;
    } else if (c === '{') {
      flush();
      const block = readBlock(line, i, ctx);
      tokens.push(block.token);
      i = block.end;
    } else {
      text += c;
      i++;
    }
  }
  flush();
  return tokens;
}

/** Whether a token draws nothing: a block without data or empty text. */
function drawsNothing(token: Token): boolean {
  return (token.type === 'block' && token.items.length === 0) || (token.type === 'text' && token.text === '');
}

/**
 * Trims the plain text at the start or the end of a part (a new edge of the line, or a side next
 * to a spacer): from that edge past what draws nothing, up to the first thing drawn.
 */
function trimEdge(part: Token[], edge: 'start' | 'end'): Token[] {
  const tokens = [...part];
  let index = edge === 'start' ? 0 : tokens.length - 1;
  for (let token = tokens[index]; token !== undefined; token = tokens[index]) {
    if (token.type === 'text') {
      const text = edge === 'start' ? token.text.trimStart() : token.text.trimEnd();
      if (text !== '') {
        tokens[index] = { type: 'text', text };
        break;
      }
      tokens.splice(index, 1);
      // At the start the next token moved to `index`.
      if (edge === 'end') index--;
    } else if (drawsNothing(token)) {
      index += edge === 'start' ? 1 : -1;
    } else {
      break;
    }
  }
  return tokens;
}

/**
 * Each block without data takes one space next to it, where that space would otherwise double
 * another or stand at the part's edge: the one just before it (when a space or the part's edge
 * follows it), else the one just after it (when the part's edge precedes it). ` {model} {effort} `
 * without an effort draws ` Opus `, not ` Opus  `; `x{cost} y` keeps its space. Any whitespace
 * counts as a space (a tab too). Other blocks without data are looked past.
 */
function withoutEmptyBlockSpaces(part: Token[]): Token[] {
  const tokens = [...part];
  const isEmptyBlock = (token: Token | undefined): boolean => token?.type === 'block' && token.items.length === 0;
  const neighbour = (from: number, step: 1 | -1): number => {
    let i = from + step;
    while (isEmptyBlock(tokens[i])) i += step;
    return i;
  };
  for (let i = 0; i < tokens.length; i++) {
    if (!isEmptyBlock(tokens[i])) continue;
    const beforeIndex = neighbour(i, -1);
    const afterIndex = neighbour(i, 1);
    const before = tokens[beforeIndex];
    const after = tokens[afterIndex];
    const spaceBefore = before?.type === 'text' && /\s$/u.test(before.text);
    const spaceAfter = after?.type === 'text' && /^\s/u.test(after.text);
    if (before?.type === 'text' && spaceBefore && (spaceAfter || after === undefined)) {
      tokens[beforeIndex] = { type: 'text', text: before.text.slice(0, -1) };
    } else if (after?.type === 'text' && spaceAfter && before === undefined) {
      tokens[afterIndex] = { type: 'text', text: after.text.slice(1) };
    }
  }
  return tokens;
}

/** Long text split into items of at most `MAX_BAR_TEXT` characters. */
function textItems(text: string): BarItem[] {
  const chars = codePoints(text);
  const items: BarItem[] = [];
  for (let i = 0; i < chars.length; i += MAX_BAR_TEXT) items.push(textItem(chars.slice(i, i + MAX_BAR_TEXT).join('')));
  return items;
}

/** Neighbouring text items of the same colour, tooltip and times shown merged, within the length limit. */
export function mergeText(items: readonly BarItem[]): BarItem[] {
  const merged: BarItem[] = [];
  for (const item of items) {
    const last = merged[merged.length - 1];
    if (
      item.type === 'text' &&
      last?.type === 'text' &&
      last.color === item.color &&
      last.title === item.title &&
      last.from === item.from &&
      last.until === item.until &&
      codePoints(last.text).length + codePoints(item.text).length <= MAX_BAR_TEXT
    ) {
      merged[merged.length - 1] = { ...last, text: last.text + item.text };
    } else {
      merged.push(item);
    }
  }
  return merged;
}

/**
 * The items of one segment of a line (the line, or a piece of it between spacers): split at `│`
 * into parts, a part whose blocks all have no data dropped with one neighbouring separator. Where
 * the segment's edge moved (a dropped part) or a spacer stands next to it, the plain text there
 * loses its spaces and a part left drawing nothing goes with its separator, so no separator and
 * no stray spaces stand at the line's edge or next to a spacer.
 */
function renderSegment(segment: Token[], spacerBefore: boolean, spacerAfter: boolean): BarItem[] {
  const parts: Token[][] = [[]];
  for (const token of segment) {
    if (token.type === 'separator') parts.push([]);
    else parts[parts.length - 1]?.push(token);
  }
  const keep = parts.map((part) => {
    const blocks = part.filter((token) => token.type === 'block');
    return blocks.length === 0 || blocks.some((block) => block.items.length > 0) || part.some((token) => token.type === 'error');
  });
  const kept = parts.flatMap((tokens, index) => (keep[index] ? [{ tokens: withoutEmptyBlockSpaces(tokens), index }] : []));
  const empty = (tokens: Token[]): boolean => tokens.every(drawsNothing);
  while (kept[0] !== undefined && (spacerBefore || kept[0].index > 0)) {
    const tokens = trimEdge(kept[0].tokens, 'start');
    if (!empty(tokens)) {
      kept[0] = { ...kept[0], tokens };
      break;
    }
    kept.shift();
  }
  while (kept.length > 0) {
    const last = kept[kept.length - 1];
    if (last === undefined || (!spacerAfter && last.index >= parts.length - 1)) break;
    const tokens = trimEdge(last.tokens, 'end');
    if (!empty(tokens)) {
      kept[kept.length - 1] = { ...last, tokens };
      break;
    }
    kept.pop();
  }
  const items: BarItem[] = [];
  kept.forEach(({ tokens }, index) => {
    if (index > 0) items.push({ type: 'separator' });
    for (const token of tokens) {
      if (token.type === 'text') items.push(...textItems(token.text));
      else if (token.type === 'block') items.push(...token.items);
      else if (token.type === 'item' || token.type === 'error') items.push(token.item);
    }
  });
  return items;
}

/**
 * The items of one template line: split at `{spacer}` into segments, each drawn as a whole line
 * (`renderSegment`), joined with one spacer item for each `{spacer}`. Spacers are never dropped or
 * merged: a leading `{spacer}` pushes the line to the right even though nothing stands before it.
 */
function renderLine(line: string, ctx: LineContext): BarItem[] {
  const segments: Token[][] = [[]];
  for (const token of tokenize(line, ctx)) {
    if (token.type === 'spacer') segments.push([]);
    else segments[segments.length - 1]?.push(token);
  }
  const items = segments.flatMap((segment, index) => [
    ...(index > 0 ? [{ type: 'spacer' } as const] : []),
    ...renderSegment(segment, index > 0, index < segments.length - 1),
  ]);
  return mergeText(items);
}

// ---- The template ----

interface TemplateLine {
  number: number;
  text: string;
}

interface ParsedTemplate {
  lines: Map<BarTemplateKind, TemplateLine>;
  settings: BarTemplateSettings;
  /** Mistakes shown whatever the plan: unknown kinds, lines without `kind:`, wrong settings. */
  errors: BarItem[];
  /** Second lines of a kind, shown when that kind's line is used. */
  duplicates: Map<BarTemplateKind, BarItem[]>;
}

/** Setting keys, recognized on any line before the plan-kind check. */
const SETTING_KEYS = ['meters', 'meter width', 'meter style'] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

/** Reads a setting's value into `settings`; a mistake's red item when the value is wrong. */
function readSetting(key: SettingKey, value: string, where: string, settings: BarTemplateSettings): BarItem | undefined {
  const quoted = `"${shorten(value, QUOTE_LIMIT)}"`;
  if (key === 'meters') {
    if ((BAR_METER_MODES as readonly string[]).includes(value)) {
      settings.meters = value as BarMeterMode;
      return undefined;
    }
    return barErrorItem(`${where}: meters ${quoted}?`, `meters must be ${BAR_METER_MODES.map((mode) => `"${mode}"`).join(' or ')}; the default "${DEFAULT_BAR_TEMPLATE_SETTINGS.meters}" is used`);
  }
  if (key === 'meter style') {
    if ((BAR_METER_STYLES as readonly string[]).includes(value)) {
      settings.meterStyle = value as BarMeterStyle;
      return undefined;
    }
    return barErrorItem(
      `${where}: meter style ${quoted}?`,
      `meter style must be ${BAR_METER_STYLES.map((style) => `"${style}"`).join(' or ')}; the default "${DEFAULT_BAR_TEMPLATE_SETTINGS.meterStyle}" is used`,
    );
  }
  const width = /^\d+$/.test(value) ? Number(value) : NaN;
  if (width >= MIN_METER_WIDTH && width <= MAX_METER_WIDTH) {
    settings.meterWidth = width;
    return undefined;
  }
  return barErrorItem(
    `${where}: meter width ${quoted}?`,
    `meter width must be a whole number from ${MIN_METER_WIDTH} to ${MAX_METER_WIDTH}; the default ${DEFAULT_BAR_TEMPLATE_SETTINGS.meterWidth} is used`,
  );
}

function parseTemplate(text: string, name: string): ParsedTemplate {
  const parsed: ParsedTemplate = { lines: new Map(), settings: { ...DEFAULT_BAR_TEMPLATE_SETTINGS }, errors: [], duplicates: new Map() };
  const settingLines = new Map<SettingKey, number>();
  const rows = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  rows.forEach((row, index) => {
    const number = index + 1;
    const trimmed = row.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    const colon = row.indexOf(':');
    if (colon < 0) {
      parsed.errors.push(barErrorItem(`${name}:${number}: no plan kind`, `A line starts with a plan kind and ":" (${BAR_TEMPLATE_KINDS.join(', ')})`));
      return;
    }
    const kind = row.slice(0, colon).trim();
    if ((SETTING_KEYS as readonly string[]).includes(kind)) {
      const key = kind as SettingKey;
      const first = settingLines.get(key);
      if (first !== undefined) {
        parsed.errors.push(barErrorItem(`${name}:${number}: second "${key}" line`, `Only the first "${key}" line (line ${first}) is used`));
        return;
      }
      settingLines.set(key, number);
      const error = readSetting(key, row.slice(colon + 1).trim(), `${name}:${number}`, parsed.settings);
      if (error !== undefined) parsed.errors.push(error);
      return;
    }
    if (!(BAR_TEMPLATE_KINDS as readonly string[]).includes(kind)) {
      parsed.errors.push(barErrorItem(`${name}:${number}: unknown plan kind "${shorten(kind, QUOTE_LIMIT)}"`, `Plan kinds: ${BAR_TEMPLATE_KINDS.join(', ')}`));
      return;
    }
    const known = kind as BarTemplateKind;
    const first = parsed.lines.get(known);
    if (first !== undefined) {
      const list = parsed.duplicates.get(known) ?? [];
      list.push(barErrorItem(`${name}:${number}: second "${known}" line`, `Only the first "${known}" line (line ${first.number}) is used`));
      parsed.duplicates.set(known, list);
      return;
    }
    parsed.lines.set(known, { number, text: row.slice(colon + 1).replace(/^[ \t]+/, '') });
  });
  return parsed;
}

/** The template lines a plan uses, the first that is there wins. */
function kindsFor(plan: BarTemplatePlan): BarTemplateKind[] {
  switch (plan.kind) {
    case 'api':
      return ['api'];
    case 'cloud':
      return ['cloud', 'api'];
    case 'free':
      return ['free', 'subscription'];
    default:
      return plan.extraUsage ? ['extra', 'subscription'] : ['subscription'];
  }
}

/** A separator with a space on each side, as `withBarErrors` puts it between its items: ` │ `. */
function spacedSeparator(): BarItem[] {
  return [textItem(' '), { type: 'separator' }, textItem(' ')];
}

/**
 * `errors` in front of `items`, each followed by a separator with a space on each side (none
 * before a leading spacer: it separates them already, and no `│` stands next to it); at most
 * `MAX_BAR_ITEMS` items in all (the Model takes no more): past that the rest is cut and a red `…`
 * item says so. An item shown until a reset whose estimate (shown from it) was cut goes too, so
 * the line never loses a part at the reset.
 */
export function withBarErrors(errors: readonly BarItem[], items: readonly BarItem[]): BarItem[] {
  const result: BarItem[] = [];
  for (const error of errors) {
    if (result.length > 0) result.push(...spacedSeparator());
    result.push(error);
  }
  if (result.length > 0 && items.length > 0 && items[0]?.type !== 'spacer') result.push(...spacedSeparator());
  result.push(...items);
  if (result.length <= MAX_BAR_ITEMS) return result;
  const ending = [...spacedSeparator(), barErrorItem('…', `Too many items: ${result.length}; the bar shows at most ${MAX_BAR_ITEMS}`)];
  const shown = result.slice(0, MAX_BAR_ITEMS - ending.length);
  const isGap = (item: BarItem | undefined): boolean =>
    item?.type === 'separator' || item?.type === 'spacer' || (item?.type === 'text' && item.text.trim() === '');
  // A limit part is a pair: the real item `until` the reset, the estimate `from` it.
  const partnerCut = (item: BarItem | undefined): boolean => {
    if (item === undefined || isLayoutItem(item) || item.until === undefined) return false;
    return result.slice(shown.length).some((cut) => !isLayoutItem(cut) && cut.from === item.until);
  };
  while (isGap(shown[shown.length - 1]) || partnerCut(shown[shown.length - 1])) shown.pop();
  shown.push(...ending);
  return shown;
}

/**
 * The bar items for `data` from a template's `text` at `now` (Unix seconds). The plan's line is
 * `extra` (with extra usage on) or `subscription`, `free` or else `subscription`, `cloud` or else
 * `api`, `api`; without one, `{plan}`. An empty line means no bar for that plan. The settings
 * (`meters`, `meter width`, `meter style`) apply to the template's meters and percentages. Mistakes in the
 * template become red items in front of the line; the bar has at most `MAX_BAR_ITEMS` items.
 */
export function renderBarTemplate(text: string, data: BarTemplateData, now: number, options: BarTemplateOptions = {}): BarItem[] {
  const name = options.name ?? 'bar.txt';
  const parsed = parseTemplate(text, name);
  const kind = kindsFor(data.plan).find((candidate) => parsed.lines.has(candidate));
  const line = kind === undefined ? undefined : parsed.lines.get(kind);
  const ctx: LineContext = {
    where: `${name}:${line?.number ?? 0}`,
    data,
    limits: data.limits === undefined ? statusLineLimits(data.statusLine) : checkedLimits(data.limits),
    settings: parsed.settings,
    now,
  };
  const items = renderLine(line?.text ?? '{plan}', ctx);
  const errors = [...parsed.errors, ...(kind === undefined ? [] : (parsed.duplicates.get(kind) ?? []))];
  return withBarErrors(errors, items);
}
