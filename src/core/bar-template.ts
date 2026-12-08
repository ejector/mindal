// The bar template: what `mindal bar report` draws in a session's bar. A text file (the built-in
// default or the user's `<dataDir>/bar.txt`) with one line per plan kind:
//
//   # a comment
//   subscription: {plan} │ 5h {5h} │ Week {week}
//   api: {plan} │ {cost}
//
// Text is drawn as written; `│` is a separator; `{blocks}` are filled in from the status line JSON
// and the plan (`{plan}`, `{5h}`, `{cost}`, …); `{name|colour}` and `{"text"|colour}` give a
// colour. A part of the line (between separators) whose blocks all have no data is dropped with
// one neighbouring separator. Mistakes become red items naming the problem; the rest is drawn.
// The template has no code: nothing in it can run.
// No Node APIs: the renderer and the CLI may import this module.
import { MAX_BAR_ITEMS, MAX_BAR_TEXT, MAX_BAR_TITLE } from './bar';
import { BAR_COLORS, type BarColor, type BarItem } from './types';

/** The plan kinds a template line may be for. */
export const BAR_TEMPLATE_KINDS = ['subscription', 'extra', 'api', 'cloud', 'free'] as const;
export type BarTemplateKind = (typeof BAR_TEMPLATE_KINDS)[number];

/** The blocks a template may use. */
export const BAR_TEMPLATE_BLOCKS = [
  'plan',
  '5h',
  '5h.meter',
  '5h.left',
  '5h.used',
  '5h.reset',
  'week',
  'week.meter',
  'week.left',
  'week.used',
  'week.reset',
  'cost',
  'model',
  'context',
  'context.left',
] as const;

/** The plan as the template needs it (`ClaudePlan` of `src/cli/claude-plan.ts` is one). */
export interface BarTemplatePlan {
  kind: 'subscription' | 'free' | 'api' | 'cloud';
  name: string;
  extraUsage: boolean;
}

export interface BarTemplateData {
  /** The status line JSON Claude Code sent. */
  statusLine: unknown;
  plan: BarTemplatePlan;
}

export interface BarTemplateOptions {
  /** The template's name in error messages. */
  name?: string;
}

/** A meter is red at this part left or less (in percent)… */
export const CRITICAL_LEFT_PERCENT = 10;
/** …and yellow at this part left or less. */
export const LOW_LEFT_PERCENT = 25;

export const COST_TITLE = 'Estimated cost of this Claude session at API prices; not your bill';

const SEPARATOR = '│';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** How much of a wrong name an error item quotes. */
const QUOTE_LIMIT = 40;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function codePoints(text: string): string[] {
  return [...text];
}

/** `text` cut to at most `max` characters (code points), ending with `…` when cut. */
function shorten(text: string, max: number): string {
  const chars = codePoints(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/**
 * A text item with only the fields that are set, text and tooltip shortened to the Model's limits
 * (block data such as the model or plan name comes from outside and has no limit of its own).
 */
function textItem(text: string, color?: BarColor, title?: string): BarItem {
  const item: BarItem & { type: 'text' } = { type: 'text', text: shorten(text, MAX_BAR_TEXT) };
  if (color !== undefined) item.color = color;
  if (title !== undefined) item.title = shorten(title, MAX_BAR_TITLE);
  return item;
}

/** A red item for a mistake (in the template or its file), the explanation in its tooltip when given. */
export function barErrorItem(text: string, title?: string): BarItem {
  return textItem(text, 'red', title);
}

/** `HH:MM` on a weekday, in local time: `Tue 18:40`. */
function localResetTime(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${WEEKDAYS[date.getDay()] ?? ''} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The level colour of a meter: red at 10 % left or less, yellow at 25 % or less, else none. */
export function levelColor(leftPercent: number): BarColor | undefined {
  if (leftPercent <= CRITICAL_LEFT_PERCENT) return 'red';
  if (leftPercent <= LOW_LEFT_PERCENT) return 'yellow';
  return undefined;
}

// ---- Data from the status line ----

interface LimitWindow {
  label: string;
  /** Percent used, 0–100; undefined when not reported. */
  used?: number;
  /** Unix seconds; undefined when not reported. */
  resetsAt?: number;
}

/** A `rate_limits` window (`five_hour` / `seven_day`), or undefined without one. */
function limitWindow(statusLine: unknown, key: string, label: string, now: number): LimitWindow | undefined {
  if (!isRecord(statusLine) || !isRecord(statusLine.rate_limits)) return undefined;
  const value = statusLine.rate_limits[key];
  if (!isRecord(value)) return undefined;
  const window: LimitWindow = { label };
  const used = finite(value.used_percentage);
  const resetsAt = finite(value.resets_at);
  if (resetsAt !== undefined && resetsAt > 0) window.resetsAt = resetsAt;
  // A window whose reset time has passed starts again: nothing of it is used.
  if (used !== undefined) window.used = window.resetsAt !== undefined && window.resetsAt <= now ? 0 : clamp(used, 0, 100);
  return window.used === undefined && window.resetsAt === undefined ? undefined : window;
}

function windowTitle(window: LimitWindow, now: number): string {
  const parts: string[] = [];
  if (window.used !== undefined) parts.push(`${100 - Math.round(window.used)}% left`);
  if (window.resetsAt !== undefined && window.resetsAt > now) parts.push(`resets ${localResetTime(window.resetsAt)}`);
  return parts.length > 0 ? `${window.label}: ${parts.join(', ')}` : window.label;
}

/** A meter of `leftPercent`; its level colour follows `shownLeft`, the rounded percent the text shows. */
function meterItem(leftPercent: number, shownLeft: number, color: BarColor | undefined, title: string): BarItem {
  const item: BarItem & { type: 'meter' } = { type: 'meter', value: clamp(leftPercent, 0, 100) / 100 };
  const shown = color ?? levelColor(shownLeft);
  if (shown !== undefined) item.color = shown;
  item.title = title;
  return item;
}

function windowBlock(part: string, window: LimitWindow | undefined, color: BarColor | undefined, now: number): BarItem[] {
  if (window === undefined) return [];
  const title = windowTitle(window, now);
  const shownLeft = window.used === undefined ? undefined : 100 - Math.round(window.used);
  const meter = window.used === undefined ? undefined : meterItem(100 - window.used, 100 - Math.round(window.used), color, title);
  const left = shownLeft === undefined ? undefined : textItem(`${shownLeft}%`, color, title);
  const used = window.used === undefined ? undefined : textItem(`${Math.round(window.used)}%`, color, title);
  let reset: BarItem | undefined;
  if (window.resetsAt !== undefined) {
    const countdown: BarItem & { type: 'countdown' } = { type: 'countdown', to: window.resetsAt };
    if (color !== undefined) countdown.color = color;
    countdown.title = title;
    reset = countdown;
  }
  const pick = (item: BarItem | undefined): BarItem[] => (item === undefined ? [] : [item]);
  switch (part) {
    case 'meter':
      return pick(meter);
    case 'left':
      return pick(left);
    case 'used':
      return pick(used);
    case 'reset':
      return pick(reset);
    default:
      return meter && reset ? [meter, textItem(' '), reset] : pick(meter ?? reset);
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

/** The context left in percent: `remaining_percentage`, else 100 − `used_percentage`. */
function contextLeft(statusLine: unknown): number | undefined {
  if (!isRecord(statusLine) || !isRecord(statusLine.context_window)) return undefined;
  const remaining = finite(statusLine.context_window.remaining_percentage);
  if (remaining !== undefined) return clamp(remaining, 0, 100);
  const used = finite(statusLine.context_window.used_percentage);
  return used === undefined ? undefined : 100 - clamp(used, 0, 100);
}

function contextBlock(part: string | undefined, statusLine: unknown, color: BarColor | undefined): BarItem[] {
  const left = contextLeft(statusLine);
  if (left === undefined) return [];
  const shownLeft = Math.round(left);
  const title = `Context: ${shownLeft}% left`;
  return part === 'left' ? [textItem(`${shownLeft}%`, color, title)] : [meterItem(left, shownLeft, color, title)];
}

/** A block's items (empty: no data), or undefined for an unknown block. */
function blockItems(name: string, color: BarColor | undefined, data: BarTemplateData, now: number): BarItem[] | undefined {
  if (!(BAR_TEMPLATE_BLOCKS as readonly string[]).includes(name)) return undefined;
  const [base, part] = name.split('.') as [string, string | undefined];
  switch (base) {
    case 'plan':
      return data.plan.name.trim() === '' ? [] : [textItem(data.plan.name, color)];
    case '5h':
      return windowBlock(part ?? '', limitWindow(data.statusLine, 'five_hour', '5-hour limit', now), color, now);
    case 'week':
      return windowBlock(part ?? '', limitWindow(data.statusLine, 'seven_day', 'Weekly limit', now), color, now);
    case 'cost':
      return costBlock(data.statusLine, color);
    case 'model':
      return modelBlock(data.statusLine, color);
    default:
      return contextBlock(part, data.statusLine, color);
  }
}

// ---- One line ----

type Token =
  | { type: 'text'; text: string }
  | { type: 'separator' }
  /** Coloured text from `{"text"|colour}`: always drawn. */
  | { type: 'item'; item: BarItem }
  /** A mistake: always drawn, and keeps its part of the line. */
  | { type: 'error'; item: BarItem }
  /** A block: no items means no data. */
  | { type: 'block'; items: BarItem[] };

interface LineContext {
  where: string;
  data: BarTemplateData;
  now: number;
}

function parseColor(raw: string | undefined): BarColor | undefined | null {
  if (raw === undefined) return undefined;
  const color = raw.trim();
  return (BAR_COLORS as readonly string[]).includes(color) ? (color as BarColor) : null;
}

const COLORS_HINT = `colours: ${BAR_COLORS.join(', ')}`;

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
  if (color === null) {
    const raw = inner.slice(bar + 1).trim();
    return { token: { type: 'error', item: barErrorItem(shown, `${ctx.where}: unknown colour "${shorten(raw, QUOTE_LIMIT)}"; ${COLORS_HINT}`) }, end: end + 1 };
  }
  const items = blockItems(name, color, ctx.data, ctx.now);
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

/** Trims the start or the end of a part's plain text at the line's new edge. */
function trimEdge(part: Token[], edge: 'start' | 'end'): Token[] {
  const tokens = [...part];
  const index = edge === 'start' ? 0 : tokens.length - 1;
  const token = tokens[index];
  if (token?.type !== 'text') return tokens;
  const text = edge === 'start' ? token.text.trimStart() : token.text.trimEnd();
  if (text === '') tokens.splice(index, 1);
  else tokens[index] = { type: 'text', text };
  return tokens;
}

/** Long text split into items of at most `MAX_BAR_TEXT` characters. */
function textItems(text: string): BarItem[] {
  const chars = codePoints(text);
  const items: BarItem[] = [];
  for (let i = 0; i < chars.length; i += MAX_BAR_TEXT) items.push(textItem(chars.slice(i, i + MAX_BAR_TEXT).join('')));
  return items;
}

/** Neighbouring text items of the same colour and tooltip merged, within the length limit. */
function mergeText(items: BarItem[]): BarItem[] {
  const merged: BarItem[] = [];
  for (const item of items) {
    const last = merged[merged.length - 1];
    if (
      item.type === 'text' &&
      last?.type === 'text' &&
      last.color === item.color &&
      last.title === item.title &&
      codePoints(last.text).length + codePoints(item.text).length <= MAX_BAR_TEXT
    ) {
      merged[merged.length - 1] = { ...last, text: last.text + item.text };
    } else {
      merged.push(item);
    }
  }
  return merged;
}

/** The items of one template line. */
function renderLine(line: string, ctx: LineContext): BarItem[] {
  const parts: Token[][] = [[]];
  for (const token of tokenize(line, ctx)) {
    if (token.type === 'separator') parts.push([]);
    else parts[parts.length - 1]?.push(token);
  }
  const keep = parts.map((part) => {
    const blocks = part.filter((token) => token.type === 'block');
    return blocks.length === 0 || blocks.some((block) => block.items.length > 0) || part.some((token) => token.type === 'error');
  });
  const kept = parts.flatMap((tokens, index) => (keep[index] ? [{ tokens, index }] : []));
  // The line's edge moved: the spaces that stood next to a dropped part's separator go too, and a
  // part left with nothing to draw goes with its separator (no separator at the line's edge).
  const drawsNothing = (tokens: Token[]): boolean => tokens.every((token) => token.type === 'block' && token.items.length === 0);
  while (kept[0] !== undefined && kept[0].index > 0) {
    const tokens = trimEdge(kept[0].tokens, 'start');
    if (!drawsNothing(tokens)) {
      kept[0] = { ...kept[0], tokens };
      break;
    }
    kept.shift();
  }
  while (kept.length > 0) {
    const last = kept[kept.length - 1];
    if (last === undefined || last.index >= parts.length - 1) break;
    const tokens = trimEdge(last.tokens, 'end');
    if (!drawsNothing(tokens)) {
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
      else if (token.type !== 'separator') items.push(token.item);
    }
  });
  return mergeText(items);
}

// ---- The template ----

interface TemplateLine {
  number: number;
  text: string;
}

interface ParsedTemplate {
  lines: Map<BarTemplateKind, TemplateLine>;
  /** Mistakes shown whatever the plan: unknown kinds, lines without `kind:`. */
  errors: BarItem[];
  /** Second lines of a kind, shown when that kind's line is used. */
  duplicates: Map<BarTemplateKind, BarItem[]>;
}

function parseTemplate(text: string, name: string): ParsedTemplate {
  const parsed: ParsedTemplate = { lines: new Map(), errors: [], duplicates: new Map() };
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
 * `errors` in front of `items`, each followed by a separator with a space on each side; at most
 * `MAX_BAR_ITEMS` items in all (the Model takes no more): past that the rest is cut and a red `…`
 * item says so.
 */
export function withBarErrors(errors: readonly BarItem[], items: readonly BarItem[]): BarItem[] {
  const result: BarItem[] = [];
  for (const error of errors) {
    if (result.length > 0) result.push(...spacedSeparator());
    result.push(error);
  }
  if (result.length > 0 && items.length > 0) result.push(...spacedSeparator());
  result.push(...items);
  if (result.length <= MAX_BAR_ITEMS) return result;
  const ending = [...spacedSeparator(), barErrorItem('…', `Too many items: ${result.length}; the bar shows at most ${MAX_BAR_ITEMS}`)];
  const shown = result.slice(0, MAX_BAR_ITEMS - ending.length);
  const isGap = (item: BarItem | undefined): boolean => item?.type === 'separator' || (item?.type === 'text' && item.text.trim() === '');
  while (isGap(shown[shown.length - 1])) shown.pop();
  shown.push(...ending);
  return shown;
}

/**
 * The bar items for `data` from a template's `text` at `now` (Unix seconds). The plan's line is
 * `extra` (with extra usage on) or `subscription`, `free` or else `subscription`, `cloud` or else
 * `api`, `api`; without one, `{plan}`. An empty line means no bar for that plan. Mistakes in the
 * template become red items in front of the line; the bar has at most `MAX_BAR_ITEMS` items.
 */
export function renderBarTemplate(text: string, data: BarTemplateData, now: number, options: BarTemplateOptions = {}): BarItem[] {
  const name = options.name ?? 'bar.txt';
  const parsed = parseTemplate(text, name);
  const kind = kindsFor(data.plan).find((candidate) => parsed.lines.has(candidate));
  const line = kind === undefined ? undefined : parsed.lines.get(kind);
  const ctx: LineContext = { where: `${name}:${line?.number ?? 0}`, data, now };
  const items = renderLine(line?.text ?? '{plan}', ctx);
  const errors = [...parsed.errors, ...(kind === undefined ? [] : (parsed.duplicates.get(kind) ?? []))];
  return withBarErrors(errors, items);
}
