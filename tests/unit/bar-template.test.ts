// The bar template: the default lines per plan, every block, the settings, the reset estimate,
// colours, dropped parts, escapes and the red items for mistakes. Pure: no files. Clock times are
// in UTC (`TZ` set for this file).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { barText, MAX_BAR_ITEMS, parseBarItems } from '../../src/core/bar';
import {
  BAR_TEMPLATE_BLOCKS,
  COST_TITLE,
  CRITICAL_USED_PERCENT,
  DEFAULT_TEMPLATE_METER_WIDTH,
  FIVE_HOUR_SECONDS,
  LOW_USED_PERCENT,
  WEEK_SECONDS,
  mergeText,
  renderBarTemplate,
  statusLineLimits,
  withBarErrors,
  type BarLimits,
  type BarTemplatePlan,
} from '../../src/core/bar-template';
import type { BarItem } from '../../src/core/types';
import { DEFAULT_BAR_TEMPLATE } from '../../src/core/bar-template-file';

let savedTz: string | undefined;
beforeAll(() => {
  savedTz = process.env.TZ;
  process.env.TZ = 'UTC';
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

const utc = (day: number, hours: number, minutes: number): number => Date.UTC(2027, 0, day, hours, minutes) / 1000;
/** Tuesday 12 January 2027, 16:25. */
const NOW = utc(12, 16, 25);
/** Tuesday 18:40: 2h 15m ahead. */
const FIVE_HOUR_RESET = utc(12, 18, 40);
/** Friday 18:40: 3d 2h 15m ahead. */
const WEEK_RESET = utc(15, 18, 40);
const FIVE_HOURS = FIVE_HOUR_SECONDS;
const WEEK = WEEK_SECONDS;

const MAX: BarTemplatePlan = { kind: 'subscription', name: 'Max 5x', extraUsage: false };
const MAX_EXTRA: BarTemplatePlan = { ...MAX, extraUsage: true };
const API: BarTemplatePlan = { kind: 'api', name: 'API', extraUsage: false };
const BEDROCK: BarTemplatePlan = { kind: 'cloud', name: 'Bedrock', extraUsage: false };
const FREE: BarTemplatePlan = { kind: 'free', name: 'Free', extraUsage: false };

const LIMITS = {
  five_hour: { used_percentage: 42, resets_at: FIVE_HOUR_RESET },
  seven_day: { used_percentage: 67, resets_at: WEEK_RESET },
};
const FULL = {
  rate_limits: LIMITS,
  cost: { total_cost_usd: 4.2 },
  model: { id: 'claude-opus', display_name: 'Opus' },
  effort: { level: 'high' },
  context_window: { remaining_percentage: 63, used_percentage: 37 },
};
const API_LINE = { cost: { total_cost_usd: 1.8412 }, model: { display_name: 'Sonnet' } };

const DEFAULT_LINE = 'Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40';

function render(text: string, statusLine: unknown, plan: BarTemplatePlan = MAX, now = NOW): BarItem[] {
  const items = renderBarTemplate(text, { statusLine, plan }, now);
  // Whatever the template gives is valid for the Model.
  expect(parseBarItems(JSON.parse(JSON.stringify(items)))).toEqual(items);
  return items;
}

/** The line as the window shows it at `at`, rendered at `now`. */
function line(text: string, statusLine: unknown = FULL, plan: BarTemplatePlan = MAX, at = NOW, now = NOW): string {
  return barText(render(text, statusLine, plan, now), at);
}

function sub(text: string): string {
  return `subscription: ${text}`;
}

function fiveHour(used: number | undefined, resetsAt: number | undefined): { rate_limits: { five_hour: Record<string, number> } } {
  const window: Record<string, number> = {};
  if (used !== undefined) window.used_percentage = used;
  if (resetsAt !== undefined) window.resets_at = resetsAt;
  return { rate_limits: { five_hour: window } };
}

function reds(items: BarItem[]): Array<{ text: string; title?: string }> {
  return items.flatMap((item) => (item.type === 'text' && item.color === 'red' ? [{ text: item.text, title: item.title }] : []));
}

const ESTIMATE_5H = "5-hour limit: reset at Tue 18:40; next reset estimated at Tue 23:40 until Claude's next answer";
const ESTIMATE_WEEK = "Weekly limit: reset at Fri 18:40; next reset estimated at Fri 18:40 until Claude's next answer";

describe('the default template', () => {
  it('shows a subscription plan, the model and effort, its limits: meter, percentage used and the reset time, at the right', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, MAX)).toBe(DEFAULT_LINE);
    const real5h = { title: '5-hour limit: 42% used, resets Tue 18:40', until: FIVE_HOUR_RESET };
    const realWeek = { title: 'Weekly limit: 67% used, resets Fri 18:40', until: WEEK_RESET };
    const est5h = { title: ESTIMATE_5H, from: FIVE_HOUR_RESET };
    const estWeek = { title: ESTIMATE_WEEK, from: WEEK_RESET };
    expect(render(DEFAULT_BAR_TEMPLATE, FULL, MAX)).toEqual([
      { type: 'spacer' },
      { type: 'text', text: 'Max 5x ' },
      { type: 'separator' },
      { type: 'text', text: ' Opus ' },
      { type: 'text', text: '◕ high', title: 'Reasoning effort: high' },
      { type: 'text', text: ' ' },
      { type: 'separator' },
      { type: 'text', text: ' 5h ' },
      { type: 'meter', value: 0.42, width: 10, ...real5h },
      { type: 'meter', value: 0, width: 10, ...est5h },
      { type: 'text', text: ' ' },
      { type: 'text', text: '42%', ...real5h },
      { type: 'text', text: '0%', ...est5h },
      { type: 'text', text: ' ' },
      { type: 'time', at: FIVE_HOUR_RESET, day: 'never', ...real5h },
      { type: 'time', at: FIVE_HOUR_RESET + FIVE_HOURS, day: 'never', repeat: FIVE_HOURS, ...est5h },
      { type: 'text', text: ' ' },
      { type: 'separator' },
      { type: 'text', text: ' Week ' },
      { type: 'meter', value: 0.67, width: 10, ...realWeek },
      { type: 'meter', value: 0, width: 10, ...estWeek },
      { type: 'text', text: ' ' },
      { type: 'text', text: '67%', ...realWeek },
      { type: 'text', text: '0%', ...estWeek },
      { type: 'text', text: ' ' },
      { type: 'time', at: WEEK_RESET, day: 'auto', ...realWeek },
      { type: 'time', at: WEEK_RESET + WEEK, day: 'auto', repeat: WEEK, ...estWeek },
    ]);
  });

  it('shows a 5-hour reset after midnight without a day, a weekly reset today without a day', () => {
    const late = utc(12, 22, 0);
    const limits = {
      rate_limits: { five_hour: { used_percentage: 42, resets_at: utc(13, 1, 30) }, seven_day: { used_percentage: 67, resets_at: utc(12, 23, 15) } },
    };
    expect(line(DEFAULT_BAR_TEMPLATE, limits, MAX, late, late)).toBe('Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 01:30 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% 23:15');
  });

  it('keeps the line through a reset: the estimate until the next answer', () => {
    // At the 5-hour reset: nothing used, the next reset 5 hours later; the week as reported.
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, MAX, FIVE_HOUR_RESET)).toBe('Max 5x │ Opus ◕ high │ 5h ▱▱▱▱▱▱▱▱▱▱ 0% 23:40 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40');
    // At the weekly reset: its next one a week later (another Friday: the day shows); the 5-hour
    // estimate has rolled over 15 times since (18:40 + 75 h).
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, MAX, WEEK_RESET)).toBe('Max 5x │ Opus ◕ high │ 5h ▱▱▱▱▱▱▱▱▱▱ 0% 21:40 │ Week ▱▱▱▱▱▱▱▱▱▱ 0% Fri 18:40');
  });

  it('adds the cost with extra usage on', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, MAX_EXTRA)).toBe(`${DEFAULT_LINE} │ extra $4.20`);
    const items = render(DEFAULT_BAR_TEMPLATE, FULL, MAX_EXTRA);
    expect(items[items.length - 1]).toEqual({ type: 'text', text: '$4.20', title: COST_TITLE });
  });

  it('shows the cost of an API key or a cloud provider', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, API_LINE, API)).toBe('API │ Sonnet │ $1.84');
    expect(line(DEFAULT_BAR_TEMPLATE, API_LINE, BEDROCK)).toBe('Bedrock │ Sonnet │ $1.84');
    expect(line(DEFAULT_BAR_TEMPLATE, { ...API_LINE, effort: { level: 'medium' } }, API)).toBe('API │ Sonnet ◑ medium │ $1.84');
  });

  it('shows the free plan with its limits when reported, else its name alone', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, FREE)).toBe(DEFAULT_LINE.replace('Max 5x', 'Free'));
    expect(render(DEFAULT_BAR_TEMPLATE, {}, FREE)).toEqual([{ type: 'spacer' }, { type: 'text', text: 'Free' }]);
  });

  it('drops the parts without data', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, {}, MAX)).toBe('Max 5x');
    expect(line(DEFAULT_BAR_TEMPLATE, { rate_limits: { five_hour: LIMITS.five_hour } }, MAX)).toBe('Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40');
    expect(line(DEFAULT_BAR_TEMPLATE, { rate_limits: { seven_day: LIMITS.seven_day } }, MAX)).toBe('Max 5x │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40');
    expect(line(DEFAULT_BAR_TEMPLATE, {}, API)).toBe('API');
    expect(line(DEFAULT_BAR_TEMPLATE, { rate_limits: LIMITS }, MAX_EXTRA)).toBe('Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40');
  });

  it('shows the model alone for a model without effort, nothing of either without a model', () => {
    const noEffort = { ...FULL, effort: undefined };
    expect(line(DEFAULT_BAR_TEMPLATE, noEffort, MAX)).toBe(DEFAULT_LINE.replace('Opus ◕ high', 'Opus'));
    const items = render(DEFAULT_BAR_TEMPLATE, noEffort, MAX);
    expect(items.slice(0, 5)).toEqual([{ type: 'spacer' }, { type: 'text', text: 'Max 5x ' }, { type: 'separator' }, { type: 'text', text: ' Opus ' }, { type: 'separator' }]);
    expect(line(DEFAULT_BAR_TEMPLATE, { ...FULL, model: undefined }, MAX)).toBe(DEFAULT_LINE.replace('Opus ◕ high', '◕ high'));
    expect(line(DEFAULT_BAR_TEMPLATE, { ...FULL, model: undefined, effort: undefined }, MAX)).toBe(DEFAULT_LINE.replace('Opus ◕ high │ ', ''));
  });

  it('puts every plan kind\'s line at the right with a leading spacer', () => {
    for (const plan of [MAX, MAX_EXTRA, API, BEDROCK, FREE]) {
      for (const statusLine of [FULL, {}]) expect(render(DEFAULT_BAR_TEMPLATE, statusLine, plan)[0], plan.kind).toEqual({ type: 'spacer' });
    }
  });
});

describe('the line for a plan', () => {
  const ALL = ['subscription: S', 'extra: E', 'api: A', 'cloud: C', 'free: F'].join('\n');

  it('picks the line of the plan kind', () => {
    expect(line(ALL, {}, MAX)).toBe('S');
    expect(line(ALL, {}, MAX_EXTRA)).toBe('E');
    expect(line(ALL, {}, API)).toBe('A');
    expect(line(ALL, {}, BEDROCK)).toBe('C');
    expect(line(ALL, {}, FREE)).toBe('F');
  });

  it('falls back: extra and free to subscription, cloud to api, else the plan name', () => {
    const fallback = 'subscription: S\napi: A';
    expect(line(fallback, {}, MAX_EXTRA)).toBe('S');
    expect(line(fallback, {}, FREE)).toBe('S');
    expect(line(fallback, {}, BEDROCK)).toBe('A');
    expect(line('api: A', {}, MAX)).toBe('Max 5x');
    expect(line('', {}, API)).toBe('API');
  });

  it('shows no bar for an empty line', () => {
    expect(render('api:', API_LINE, API)).toEqual([]);
    expect(render('api:   ', API_LINE, API)).toEqual([]);
    expect(render('cloud:\napi: {plan}', API_LINE, BEDROCK)).toEqual([]);
  });

  it('trims the spaces after the kind, keeps the rest of the text as written', () => {
    expect(render('subscription: \t  Claude  says   hi  ', {})).toEqual([{ type: 'text', text: 'Claude  says   hi  ' }]);
    expect(line('  subscription  :x', {})).toBe('x');
  });

  it('ignores comments, blank lines and Windows line ends', () => {
    expect(line('\uFEFF# a comment\r\n\r\n   # indented\r\nsubscription: {plan}\r\n', {})).toBe('Max 5x');
  });
});

describe('blocks', () => {
  it('fills every block', () => {
    const cases: Array<[string, string]> = [
      ['{plan}', 'Max 5x'],
      ['{5h}', '▰▰▰▰▱▱▱▱▱▱ 42% 18:40'],
      ['{5h.meter}', '▰▰▰▰▱▱▱▱▱▱'],
      ['{5h.percent}', '42%'],
      ['{5h.left}', '58%'],
      ['{5h.used}', '42%'],
      ['{5h.at}', '18:40'],
      ['{5h.reset}', '2h 15m'],
      ['{week}', '▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40'],
      ['{week.meter}', '▰▰▰▰▰▰▰▱▱▱'],
      ['{week.percent}', '67%'],
      ['{week.left}', '33%'],
      ['{week.used}', '67%'],
      ['{week.at}', 'Fri 18:40'],
      ['{week.reset}', '3d 2h'],
      ['{cost}', '$4.20'],
      ['{model}', 'Opus'],
      ['{effort}', '◕ high'],
      ['{context}', '▰▰▰▰▱▱▱▱▱▱'],
      ['{context.left}', '63%'],
      // Drawn as the line's free width by the window, as no text.
      ['{spacer}', ''],
    ];
    expect(cases.map(([block]) => block)).toEqual(BAR_TEMPLATE_BLOCKS.map((name) => `{${name}}`));
    for (const [block, text] of cases) expect(line(sub(block)), block).toBe(text);
    expect(render(sub('{spacer}'), FULL)).toEqual([{ type: 'spacer' }]);
  });

  it('gives tooltips: limits with what the meter shows and the local reset time, cost, context', () => {
    const title = (template: string): string | undefined => {
      const item = render(template, FULL)[0];
      return item && item.type !== 'separator' && item.type !== 'spacer' ? item.title : undefined;
    };
    expect(title(sub('{5h.meter}'))).toBe('5-hour limit: 42% used, resets Tue 18:40');
    expect(title(sub('{week.left}'))).toBe('Weekly limit: 67% used, resets Fri 18:40');
    expect(title(`meters: left\n${sub('{5h.meter}')}`)).toBe('5-hour limit: 58% left, resets Tue 18:40');
    expect(title(sub('{5h.at}'))).toBe('5-hour limit: 42% used, resets Tue 18:40');
    expect(title(sub('{cost}'))).toBe(COST_TITLE);
    expect(title(sub('{context}'))).toBe('Context: 37% used');
    expect(title(`meters: left\n${sub('{context}')}`)).toBe('Context: 63% left');
    expect(title(sub('{context.left}'))).toBe('Context: 63% left');
  });

  it('reads the context from used_percentage when remaining_percentage is missing', () => {
    expect(line(sub('{context.left}'), { context_window: { used_percentage: 80 } })).toBe('20%');
  });

  it('reads the model id when there is no display name', () => {
    expect(line(sub('{model}'), { model: { id: 'claude-x' } })).toBe('claude-x');
  });

  it('shows the effort level with its symbol, an unknown level alone, nothing without a level', () => {
    const effort = (level: unknown): BarItem[] => render(sub('{effort}'), { effort: { level } });
    const levels: Array<[string, string]> = [
      ['low', '◔ low'],
      ['medium', '◑ medium'],
      ['high', '◕ high'],
      ['xhigh', '● xhigh'],
      ['max', '● max'],
    ];
    for (const [level, text] of levels) expect(effort(level), level).toEqual([{ type: 'text', text, title: `Reasoning effort: ${level}` }]);
    expect(effort('turbo')).toEqual([{ type: 'text', text: 'turbo', title: 'Reasoning effort: turbo' }]);
    // The symbol by the lower-cased level; the level as written, trimmed.
    expect(effort(' High ')).toEqual([{ type: 'text', text: '◕ High', title: 'Reasoning effort: High' }]);
    for (const level of ['', '  ', 3, null, undefined]) expect(effort(level), String(level)).toEqual([]);
    expect(render(sub('{effort}'), {})).toEqual([]);
    expect(render(sub('{effort}'), { effort: 'high' })).toEqual([]);
    expect(render(sub('{effort|blue}'), FULL)).toEqual([{ type: 'text', text: '◕ high', color: 'blue', title: 'Reasoning effort: high' }]);
    // A model without effort: the model stays, no effort text and no doubled space.
    expect(line(sub('{plan} │ {model} {effort} │ {cost}'), { ...FULL, effort: undefined })).toBe('Max 5x │ Opus │ $4.20');
  });

  it('shows a window with only one of its numbers', () => {
    expect(line(sub('{5h}'), fiveHour(50, undefined))).toBe('▰▰▰▰▰▱▱▱▱▱ 50%');
    expect(render(sub('{5h.meter}'), fiveHour(50, undefined))).toEqual([{ type: 'meter', value: 0.5, width: 10, title: '5-hour limit: 50% used' }]);
    expect(line(sub('{5h}'), fiveHour(undefined, FIVE_HOUR_RESET))).toBe('18:40');
    expect(line(sub('{5h} {5h.reset}'), fiveHour(undefined, FIVE_HOUR_RESET), MAX, FIVE_HOUR_RESET)).toBe('23:40 5h 0m');
  });

  it('treats garbled data as no data', () => {
    const garbled = { rate_limits: { five_hour: { used_percentage: 'lots' } }, cost: { total_cost_usd: -1 }, model: { display_name: ' ' } };
    expect(line(sub('a{5h}b│{cost}│{model}│{context}│c'), garbled)).toBe('c');
    expect(line(sub('{plan}│{cost}'), 'not an object')).toBe('Max 5x');
    expect(line(sub('{5h}'), fiveHour(10, 9e15))).toBe('▰▱▱▱▱▱▱▱▱▱ 10%');
  });
});

describe('statusLineLimits and the limits given', () => {
  it('reads the windows of a status line', () => {
    expect(statusLineLimits(FULL)).toEqual({ fiveHour: { used: 42, resetsAt: FIVE_HOUR_RESET }, sevenDay: { used: 67, resetsAt: WEEK_RESET } });
    expect(statusLineLimits({ rate_limits: { five_hour: { used_percentage: 120 }, seven_day: { resets_at: -5 } } })).toEqual({ fiveHour: { used: 100 } });
    expect(statusLineLimits({ rate_limits: 'x' })).toEqual({});
    expect(statusLineLimits(null)).toEqual({});
  });

  it('draws the limits given instead of the status line\'s', () => {
    const limits: BarLimits = { fiveHour: { used: 10, resetsAt: FIVE_HOUR_RESET } };
    const items = renderBarTemplate(DEFAULT_BAR_TEMPLATE, { statusLine: FULL, plan: MAX, limits }, NOW);
    expect(barText(items, NOW)).toBe('Max 5x │ Opus ◕ high │ 5h ▰▱▱▱▱▱▱▱▱▱ 10% 18:40');
    const none = renderBarTemplate(DEFAULT_BAR_TEMPLATE, { statusLine: FULL, plan: MAX, limits: {} }, NOW);
    expect(barText(none, NOW)).toBe('Max 5x │ Opus ◕ high');
  });

  it('checks the limits given as it checks the status line\'s', () => {
    const template = sub('{5h} │ {5h.used} {5h.left} │ {5h.reset}');
    const draw = (limits: BarLimits): BarItem[] => {
      const items = renderBarTemplate(template, { statusLine: {}, plan: MAX, limits }, NOW);
      // Valid for the Model: no reset estimate past `MAX_BAR_TIME`.
      expect(parseBarItems(JSON.parse(JSON.stringify(items)))).toEqual(items);
      return items;
    };
    expect(barText(draw({ fiveHour: { used: 120, resetsAt: 8.6e12 } }), NOW)).toBe('▰▰▰▰▰▰▰▰▰▰ 100% │ 100% 0%');
    expect(barText(draw({ fiveHour: { used: -5 } }), NOW)).toBe('▱▱▱▱▱▱▱▱▱▱ 0% │ 0% 100%');
    expect(barText(draw({ fiveHour: { used: NaN, resetsAt: FIVE_HOUR_RESET } }), NOW)).toBe('18:40 │ 2h 15m');
    expect(barText(draw({ fiveHour: { used: Infinity, resetsAt: -1 } }), NOW)).toBe('');
  });
});

describe('the reset estimate', () => {
  it('pairs each part: the real one until the reset, the estimate from it', () => {
    const items = render(sub('{5h.meter}|{5h.used}|{5h.left}|{5h.percent}|{5h.reset}'), fiveHour(95, FIVE_HOUR_RESET));
    expect(items).toEqual([
      { type: 'meter', value: 0.95, width: 10, color: 'red', title: '5-hour limit: 95% used, resets Tue 18:40', until: FIVE_HOUR_RESET },
      { type: 'meter', value: 0, width: 10, title: ESTIMATE_5H, from: FIVE_HOUR_RESET },
      { type: 'text', text: '|' },
      expect.objectContaining({ type: 'text', text: '95%', until: FIVE_HOUR_RESET }),
      expect.objectContaining({ type: 'text', text: '0%', from: FIVE_HOUR_RESET }),
      { type: 'text', text: '|' },
      expect.objectContaining({ type: 'text', text: '5%', until: FIVE_HOUR_RESET }),
      expect.objectContaining({ type: 'text', text: '100%', from: FIVE_HOUR_RESET }),
      { type: 'text', text: '|' },
      expect.objectContaining({ type: 'text', text: '95%', until: FIVE_HOUR_RESET }),
      expect.objectContaining({ type: 'text', text: '0%', from: FIVE_HOUR_RESET }),
      { type: 'text', text: '|' },
      { type: 'countdown', to: FIVE_HOUR_RESET, title: '5-hour limit: 95% used, resets Tue 18:40', until: FIVE_HOUR_RESET },
      { type: 'countdown', to: FIVE_HOUR_RESET + FIVE_HOURS, repeat: FIVE_HOURS, title: ESTIMATE_5H, from: FIVE_HOUR_RESET },
    ]);
    expect(barText(items, NOW)).toBe('▰▰▰▰▰▰▰▰▰▰|95%|5%|95%|2h 15m');
    expect(barText(items, FIVE_HOUR_RESET)).toBe('▱▱▱▱▱▱▱▱▱▱|0%|100%|0%|5h 0m');
    expect(barText(items, FIVE_HOUR_RESET + 600)).toBe('▱▱▱▱▱▱▱▱▱▱|0%|100%|0%|4h 50m');
    // The estimate rolls over again at the next reset.
    expect(barText(items, FIVE_HOUR_RESET + FIVE_HOURS + 60)).toBe('▱▱▱▱▱▱▱▱▱▱|0%|100%|0%|4h 59m');
  });

  it('shows the part left full in the estimate with meters: left', () => {
    const template = `meters: left\n${sub('{5h}')}`;
    expect(line(template, fiveHour(42, FIVE_HOUR_RESET))).toBe('▰▰▰▰▰▰▱▱▱▱ 58% 18:40');
    expect(line(template, fiveHour(42, FIVE_HOUR_RESET), MAX, FIVE_HOUR_RESET)).toBe('▰▰▰▰▰▰▰▰▰▰ 100% 23:40');
  });

  it('shows only the estimate, anchored at the old reset, when the reset has passed', () => {
    const passed = fiveHour(95, NOW - 60);
    const items = render(sub('{5h} │ {5h.reset}'), passed);
    expect(barText(items, NOW)).toBe('▱▱▱▱▱▱▱▱▱▱ 0% 21:24 │ 4h 59m');
    for (const item of items) expect(item).not.toHaveProperty('from');
    for (const item of items) expect(item).not.toHaveProperty('until');
    expect(items[0]).toEqual({
      type: 'meter',
      value: 0,
      width: 10,
      title: "5-hour limit: reset at Tue 16:24; next reset estimated at Tue 21:24 until Claude's next answer",
    });
    // At the reset moment: a full window ahead.
    expect(line(sub('{5h.reset}'), fiveHour(30, NOW))).toBe('5h 0m');
    expect(render(sub('{5h.reset}'), fiveHour(30, NOW))).toEqual([
      {
        type: 'countdown',
        to: NOW + FIVE_HOURS,
        repeat: FIVE_HOURS,
        title: "5-hour limit: reset at Tue 16:25; next reset estimated at Tue 21:25 until Claude's next answer",
      },
    ]);
    // More than a window ago: the next reset of the chain; the tooltip names the latest passed one.
    expect(line(sub('{5h.reset} {5h.at}'), fiveHour(30, NOW - FIVE_HOURS - 60))).toBe('4h 59m 21:24');
    expect(render(sub('{5h.at}'), fiveHour(30, NOW - FIVE_HOURS - 60))[0]).toMatchObject({
      title: "5-hour limit: reset at Tue 16:24; next reset estimated at Tue 21:24 until Claude's next answer",
    });
    expect(line(sub('{week.reset} {week.at}'), { rate_limits: { seven_day: { used_percentage: 99, resets_at: NOW - 3600 } } })).toBe('6d 23h Tue 15:25');
  });

  it('drops the level colour in the estimate but keeps a colour given', () => {
    const low = fiveHour(95, FIVE_HOUR_RESET);
    const meters = render(sub('{5h.meter}'), low);
    expect(meters.map((item) => (item.type === 'meter' ? item.color : 'none'))).toEqual(['red', undefined]);
    const blue = render(sub('{5h|blue}'), low).filter((item) => item.type !== 'text' || item.text !== ' ');
    expect(blue).toHaveLength(6);
    for (const item of blue) expect(item).toMatchObject({ color: 'blue' });
  });

  it('draws no estimate without a reset time', () => {
    for (const item of render(sub('{5h}'), fiveHour(42, undefined))) {
      expect(item).not.toHaveProperty('from');
      expect(item).not.toHaveProperty('until');
    }
  });
});

describe('template settings', () => {
  it('draws meters of the part used, 10 cells, by default', () => {
    expect(DEFAULT_TEMPLATE_METER_WIDTH).toBe(10);
    expect(line(sub('{5h.meter} {week.meter} {context}'))).toBe('▰▰▰▰▱▱▱▱▱▱ ▰▰▰▰▰▰▰▱▱▱ ▰▰▰▰▱▱▱▱▱▱');
  });

  it('meters: left shows the part left in meters and percentages, also the context meter', () => {
    const template = `meters: left\n${sub('{5h} │ {week.percent} │ {context} │ {5h.used} {5h.left} {context.left}')}`;
    expect(line(template)).toBe('▰▰▰▰▰▰▱▱▱▱ 58% 18:40 │ 33% │ ▰▰▰▰▰▰▱▱▱▱ │ 42% 58% 63%');
    expect(render(template, FULL)[0]).toMatchObject({ type: 'meter', value: 0.58, width: 10 });
  });

  it('meter width sets the cells of every template meter', () => {
    expect(line(`meter width: 6\n${sub('{5h.meter} {context}')}`)).toBe('▰▰▰▱▱▱ ▰▰▱▱▱▱');
    expect(line(`meters: left\nmeter width: 6\n${sub('{5h.meter}')}`)).toBe('▰▰▰▱▱▱');
    expect(line(`  meter width :  20  \n${sub('{5h.meter}')}`)).toBe('▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱');
    expect(line(`meter width: 1\n${sub('{5h.meter}')}`)).toBe('▰');
  });

  it('meter style: text draws the meters as without it, with no style field', () => {
    const blocks = sub('{5h} │ {week.meter} │ {context}');
    const plain = render(blocks, FULL);
    expect(render(`meter style: text\n${blocks}`, FULL)).toEqual(plain);
    const meters = plain.filter((item) => item.type === 'meter');
    expect(meters).toHaveLength(5);
    for (const meter of meters) expect(meter).not.toHaveProperty('style');
    // The default template says `meter style: text`: its meters carry no style either.
    for (const item of render(DEFAULT_BAR_TEMPLATE, FULL)) expect(item).not.toHaveProperty('style');
  });

  it('meter style: graphic puts style graphic on every meter, the estimates and the context too', () => {
    const blocks = sub('{5h} │ {week.meter} │ {context}');
    const plain = render(blocks, FULL);
    const graphic = render(`meters: left\nmeter width: 6\nmeter style: graphic\n${blocks}`, FULL);
    const meters = graphic.filter((item) => item.type === 'meter');
    // 5h and week: the reported meter and the estimate after the reset; the context meter.
    expect(meters).toHaveLength(5);
    for (const meter of meters) expect(meter).toMatchObject({ style: 'graphic', width: 6 });
    expect(meters[0]).toMatchObject({ value: 0.58, until: FIVE_HOUR_RESET });
    expect(meters[1]).toMatchObject({ value: 1, from: FIVE_HOUR_RESET });
    // Only the meters change: the other items are those of the text style.
    const graphicDefault = render(`meter style: graphic\n${blocks}`, FULL);
    expect(graphicDefault).toEqual(plain.map((item) => (item.type === 'meter' ? { ...item, style: 'graphic' } : item)));
    expect(barText(graphicDefault, NOW)).toBe(barText(plain, NOW));
    expect(reds(graphic)).toEqual([]);
  });

  it('shows a wrong meter style or a second meter style line as a red item, the default text used', () => {
    const bad = render(`meter style: round\n${sub('{5h.meter}')}`, FULL);
    expect(reds(bad)).toEqual([{ text: 'bar.txt:1: meter style "round"?', title: 'meter style must be "text" or "graphic"; the default "text" is used' }]);
    for (const item of bad) expect(item).not.toHaveProperty('style');
    expect(barText(bad, NOW)).toBe('bar.txt:1: meter style "round"? │ ▰▰▰▰▱▱▱▱▱▱');
    for (const value of ['', 'Graphic', 'ui']) {
      expect(reds(render(`meter style: ${value}\n${sub('{plan}')}`, {})), value).toEqual([expect.objectContaining({ text: `bar.txt:1: meter style "${value}"?` })]);
    }
    const twice = render(`meter style: graphic\nmeter style: text\n${sub('{5h.meter}')}`, FULL);
    expect(reds(twice)).toEqual([{ text: 'bar.txt:2: second "meter style" line', title: 'Only the first "meter style" line (line 1) is used' }]);
    expect(twice.filter((item) => item.type === 'meter')).toEqual([
      expect.objectContaining({ style: 'graphic' }),
      expect.objectContaining({ style: 'graphic' }),
    ]);
  });

  it('shows a wrong setting as a red item whatever the plan, the default used', () => {
    const bad = render(`meters: both\nmeter width: 0\n${sub('{5h.meter}')}\napi: {plan}`, FULL);
    expect(reds(bad)).toEqual([
      { text: 'bar.txt:1: meters "both"?', title: 'meters must be "used" or "left"; the default "used" is used' },
      { text: 'bar.txt:2: meter width "0"?', title: 'meter width must be a whole number from 1 to 20; the default 10 is used' },
    ]);
    expect(barText(bad, NOW)).toBe('bar.txt:1: meters "both"? │ bar.txt:2: meter width "0"? │ ▰▰▰▰▱▱▱▱▱▱');
    expect(barText(render(`meters: both\napi: {plan}`, API_LINE, API), NOW)).toBe('bar.txt:1: meters "both"? │ API');
    for (const width of ['21', '2.5', 'abc', '', '-3']) {
      expect(reds(render(`meter width: ${width}\n${sub('{plan}')}`, {})), width).toEqual([expect.objectContaining({ text: `bar.txt:1: meter width "${width}"?` })]);
    }
  });

  it('uses the first line of a setting and shows a second one as a red item', () => {
    const items = render(`meters: left\nmeters: used\nmeter width: 4\nmeter width: 8\n${sub('{5h.meter}')}`, FULL);
    expect(reds(items)).toEqual([
      { text: 'bar.txt:2: second "meters" line', title: 'Only the first "meters" line (line 1) is used' },
      { text: 'bar.txt:4: second "meter width" line', title: 'Only the first "meter width" line (line 3) is used' },
    ]);
    expect(barText(items, NOW)).toMatch(/ │ ▰▰▱▱$/);
  });
});

describe('colours', () => {
  const meterColor = (used: number, settings = ''): string | undefined => {
    const item = render(`${settings}${sub('{5h.meter}')}`, fiveHour(used, FIVE_HOUR_RESET))[0];
    return item?.type === 'meter' ? item.color : 'none';
  };

  it('colours meters by the part used: yellow at 75 % or more, red at 90 % or more, in both modes', () => {
    expect([LOW_USED_PERCENT, CRITICAL_USED_PERCENT]).toEqual([75, 90]);
    for (const settings of ['', 'meters: left\n']) {
      expect(meterColor(74, settings)).toBeUndefined();
      expect(meterColor(75, settings)).toBe('yellow');
      expect(meterColor(89, settings)).toBe('yellow');
      expect(meterColor(90, settings)).toBe('red');
      expect(meterColor(100, settings)).toBe('red');
      // By the rounded percent the tooltip shows: 89.6 % used is "90% used", "10% left".
      expect(meterColor(89.4, settings)).toBe('yellow');
      expect(meterColor(89.6, settings)).toBe('red');
    }
    expect(render(sub('{5h.meter}'), fiveHour(89.6, undefined))[0]).toMatchObject({ title: '5-hour limit: 90% used' });
    expect(render(`meters: left\n${sub('{5h.meter}')}`, fiveHour(89.6, undefined))[0]).toMatchObject({ title: '5-hour limit: 10% left' });
    const context = render(sub('{context}'), { context_window: { remaining_percentage: 20 } })[0];
    expect(context).toMatchObject({ type: 'meter', color: 'yellow', value: 0.8 });
    const contextLeft = render(`meters: left\n${sub('{context}')}`, { context_window: { remaining_percentage: 9.6 } })[0];
    expect(contextLeft).toMatchObject({ type: 'meter', color: 'red', value: 0.096 });
  });

  it('gives a block the colour after |, over the level colour', () => {
    expect(render(sub('{5h.reset|blue}'), fiveHour(95, FIVE_HOUR_RESET))).toEqual([
      expect.objectContaining({ type: 'countdown', color: 'blue', until: FIVE_HOUR_RESET }),
      expect.objectContaining({ type: 'countdown', color: 'blue', from: FIVE_HOUR_RESET }),
    ]);
    expect(render(sub('{model|green}'), FULL)).toEqual([{ type: 'text', text: 'Opus', color: 'green' }]);
    expect(render(sub('{ plan | dim }'), FULL)).toEqual([{ type: 'text', text: 'Max 5x', color: 'dim' }]);
  });

  it('takes hex colours, stored lower-case', () => {
    expect(render(sub('{plan|#FF8800}'), {})).toEqual([{ type: 'text', text: 'Max 5x', color: '#ff8800' }]);
    expect(render(sub('{"extra"|#888}'), {})).toEqual([{ type: 'text', text: 'extra', color: '#888' }]);
    expect(render(sub('{5h.meter| #0a0B0c }'), fiveHour(95, undefined))[0]).toMatchObject({ color: '#0a0b0c' });
  });

  it('colours quoted text, which is always shown', () => {
    expect(render(sub('{"hello there"|red} {plan}'), {})).toEqual([
      { type: 'text', text: 'hello there', color: 'red' },
      { type: 'text', text: ' Max 5x' },
    ]);
    expect(render(sub('{"plain"}'), {})).toEqual([{ type: 'text', text: 'plain' }]);
    expect(render(sub('{ "spaced" }'), {})).toEqual([{ type: 'text', text: 'spaced' }]);
    expect(render(sub('{\t"spaced" | green }'), {})).toEqual([{ type: 'text', text: 'spaced', color: 'green' }]);
    expect(line(sub('{"x"|yellow} │ {cost}'), {})).toBe('x');
  });
});

describe('mergeText', () => {
  it('merges neighbouring text items only with the same colour, tooltip and times shown', () => {
    const a: BarItem = { type: 'text', text: 'a', title: 't' };
    expect(mergeText([a, { type: 'text', text: 'b', title: 't' }])).toEqual([{ type: 'text', text: 'ab', title: 't' }]);
    expect(mergeText([a, { type: 'text', text: 'b', title: 't', from: 5 }])).toHaveLength(2);
    expect(mergeText([a, { type: 'text', text: 'b', title: 't', until: 5 }])).toHaveLength(2);
    expect(mergeText([{ ...a, from: 1, until: 5 }, { type: 'text', text: 'b', title: 't', from: 1, until: 5 }])).toEqual([
      { type: 'text', text: 'ab', title: 't', from: 1, until: 5 },
    ]);
    expect(mergeText([a, { type: 'text', text: 'b', title: 't', color: 'red' }])).toHaveLength(2);
  });
});

describe('text and escapes', () => {
  it('keeps the own text around blocks and separators', () => {
    expect(line(sub('[{plan}]  ::  model={model} │ $$ {cost} left'), FULL)).toBe('[Max 5x]  ::  model=Opus │ $$ $4.20 left');
    expect(line(sub('a ││ b'), {})).toBe('a ││ b');
  });

  it('reads {{ and }} as braces in text, \\" and \\\\ in quoted text', () => {
    expect(line(sub('{{plan}} {{ }}'), {})).toBe('{plan} { }');
    expect(render(sub('{"say \\"hi\\" \\\\ \\n"|blue}'), {})).toEqual([{ type: 'text', text: 'say "hi" \\ \\n', color: 'blue' }]);
    expect(line(sub('{"│ { } |"}'), {})).toBe('│ { } |');
  });

  it('drops a part with blocks without data and one separator next to it', () => {
    expect(line(sub('{cost} │ A │ {5h} B'), {})).toBe('A');
    expect(line(sub('A │ {cost} │ B'), {})).toBe('A │ B');
    expect(line(sub('A │ {cost}{model} │ B'), { model: { display_name: 'M' } })).toBe('A │ M │ B');
    expect(line(sub('{cost} │ {model}'), {})).toBe('');
  });

  it('leaves no separator at the edge of the line after dropping a part', () => {
    expect(line(sub('{cost} │ │ A'), {})).toBe('A');
    expect(line(sub('A │ │ {cost}'), {})).toBe('A');
    expect(line(sub('{cost} │  │ │ A │ {5h}'), {})).toBe('A');
    expect(line(sub('│ A'), {})).toBe('│ A');
  });

  it('splits long text into items the Model accepts', () => {
    const items = render(sub('x'.repeat(450)), {});
    expect(items.map((item) => (item.type === 'text' ? item.text.length : 0))).toEqual([200, 200, 50]);
  });

  it('shortens long quoted text, plan and model names to the length the Model accepts', () => {
    const long = (char: string): string => char.repeat(250);
    const [quoted] = render(sub(`{"${long('q')}"|blue}`), {});
    expect(quoted).toEqual({ type: 'text', text: `${'q'.repeat(199)}…`, color: 'blue' });
    const [model] = render(sub('{model}'), { model: { display_name: long('m') } });
    expect(model).toEqual({ type: 'text', text: `${'m'.repeat(199)}…` });
    const [plan] = render(sub('{plan}'), {}, { ...MAX, name: long('😀') });
    expect(plan).toEqual({ type: 'text', text: `${'😀'.repeat(199)}…` });
  });
});

describe('spacers', () => {
  const SPACER: BarItem = { type: 'spacer' };
  const NO_WEEK = { model: FULL.model, effort: FULL.effort };

  it('turns {spacer} into a spacer item, the text next to it without its spaces', () => {
    expect(render(sub('{plan} {spacer} {model}'), FULL)).toEqual([{ type: 'text', text: 'Max 5x' }, SPACER, { type: 'text', text: 'Opus' }]);
    expect(render(sub('{plan}{ spacer }{model}'), FULL)).toEqual([{ type: 'text', text: 'Max 5x' }, SPACER, { type: 'text', text: 'Opus' }]);
    expect(render(sub('a  {spacer}  b  {spacer}  c'), {})).toEqual([{ type: 'text', text: 'a' }, SPACER, { type: 'text', text: 'b' }, SPACER, { type: 'text', text: 'c' }]);
    expect(barText(render(sub('a {spacer} b'), {}), NOW)).toBe('a  b');
  });

  it('is a part boundary: a part without data next to it goes, the spacer stays', () => {
    expect(render(sub('Week {week} {spacer} {model}'), NO_WEEK)).toEqual([SPACER, { type: 'text', text: 'Opus' }]);
    expect(render(sub('{model} {spacer} Week {week}'), NO_WEEK)).toEqual([{ type: 'text', text: 'Opus' }, SPACER]);
    // No separator next to a spacer.
    expect(render(sub('{spacer} │ {model}'), FULL)).toEqual([SPACER, { type: 'text', text: 'Opus' }]);
    expect(render(sub('{model} │ {spacer}'), FULL)).toEqual([{ type: 'text', text: 'Opus' }, SPACER]);
    expect(render(sub('{cost} │ {spacer} │ {model}'), NO_WEEK)).toEqual([SPACER, { type: 'text', text: 'Opus' }]);
    // A dropped part takes one separator; the rest of the segment stays as it was.
    expect(render(sub('A │ {cost} {spacer} C'), {})).toEqual([{ type: 'text', text: 'A' }, SPACER, { type: 'text', text: 'C' }]);
    expect(barText(render(sub('A │ B │ {cost} {spacer} {cost} │ C │ D'), {}), NOW)).toBe('A │ B  C │ D');
  });

  it('keeps every spacer: leading, trailing and around an empty segment', () => {
    expect(render(sub('A {spacer} {cost} {spacer} C'), {})).toEqual([{ type: 'text', text: 'A' }, SPACER, SPACER, { type: 'text', text: 'C' }]);
    expect(render(sub('{spacer}{plan}'), {})).toEqual([SPACER, { type: 'text', text: 'Max 5x' }]);
    expect(render(sub('A  {spacer} {plan}'), {})).toEqual([{ type: 'text', text: 'A' }, SPACER, { type: 'text', text: 'Max 5x' }]);
    expect(render(sub('{cost} │  {spacer} {plan}'), {})).toEqual([SPACER, { type: 'text', text: 'Max 5x' }]);
    expect(render(sub('{plan} {spacer}'), {})).toEqual([{ type: 'text', text: 'Max 5x' }, SPACER]);
    expect(render(sub('{spacer} │ {spacer}'), {})).toEqual([SPACER, SPACER]);
    // The window shows no line of spacers alone.
    expect(barText(render(sub('{spacer}{cost}{spacer}'), {}), NOW)).toBe('');
  });

  it('draws a line without spacers as before: its own start and end are kept', () => {
    expect(render(sub('{plan} │ x '), {})).toEqual([{ type: 'text', text: 'Max 5x ' }, { type: 'separator' }, { type: 'text', text: ' x ' }]);
    expect(line(sub('│ A'), {})).toBe('│ A');
    // Between spacers a segment is drawn the same way; only its sides next to a spacer are trimmed.
    expect(line(sub('{spacer} {plan} │ x {spacer}'), {})).toBe('Max 5x │ x');
  });

  it('shows {spacer|colour} as a red item: a spacer takes no colour', () => {
    const items = render(sub('{plan} {spacer|red} {model}'), FULL);
    expect(reds(items)).toEqual([{ text: '{spacer|red?}', title: 'bar.txt:1: a spacer takes no colour; write {spacer}' }]);
    expect(items).not.toContainEqual(SPACER);
    expect(reds(render(sub('{spacer|pink}'), {}))).toEqual([expect.objectContaining({ text: '{spacer|pink?}' })]);
  });
});

describe('blocks without data inside a part that stays', () => {
  it('take one space next to them, where it would double another or stand at the edge', () => {
    const noEffort = { ...FULL, effort: undefined };
    expect(render(sub('A │ {model} {effort} │ B'), noEffort)).toEqual([
      { type: 'text', text: 'A ' },
      { type: 'separator' },
      { type: 'text', text: ' Opus ' },
      { type: 'separator' },
      { type: 'text', text: ' B' },
    ]);
    expect(line(sub('A │ {model} {effort} │ B'), { effort: FULL.effort })).toBe('A │ ◕ high │ B');
    expect(line(sub('{model} {effort}'), noEffort)).toBe('Opus');
    expect(line(sub('{effort} {model}'), noEffort)).toBe('Opus');
    // No space to double: the text keeps its spaces.
    expect(line(sub('x{cost} y {model}'), { model: FULL.model })).toBe('x y Opus');
    expect(line(sub('A │ {cost}{model} │ B'), { model: { display_name: 'M' } })).toBe('A │ M │ B');
    // Several blocks without data in a row take one space between them.
    expect(line(sub('a {cost}{effort} b {model}'), { model: { display_name: 'M' } })).toBe('a b M');
    // Any whitespace counts as a space (the Model then drops the tabs from the text).
    const tabs = renderBarTemplate(sub('A │\t{model}\t{effort}\t│ B'), { statusLine: noEffort, plan: MAX }, NOW);
    expect(tabs[2]).toEqual({ type: 'text', text: '\tOpus\t' });
  });
});

describe('mistakes', () => {
  it('shows an unknown block as a red item, the rest still drawn', () => {
    const items = render(sub('{plan} │ {nope} │ {cost}'), {});
    expect(reds(items)).toEqual([{ text: '{nope?}', title: expect.stringContaining('bar.txt:1: unknown block "nope"; blocks: plan, 5h,') }]);
    expect(barText(items, NOW)).toBe('Max 5x │ {nope?}');
  });

  it('keeps a part with a mistake even when its blocks have no data', () => {
    expect(barText(render(sub('{plan} │ {cost} {bad}'), {}), NOW)).toBe('Max 5x │ {bad?}');
  });

  it('shows an unknown colour as a red item', () => {
    expect(reds(render(sub('{plan|pink}'), {}))).toEqual([
      { text: '{plan|pink?}', title: 'bar.txt:1: unknown colour "pink"; colours: default, dim, green, yellow, red, blue, or a hex colour #rgb or #rrggbb' },
    ]);
    expect(reds(render(sub('{plan|#zz}'), {}))).toEqual([{ text: '{plan|#zz?}', title: expect.stringContaining('unknown colour "#zz"') }]);
    expect(reds(render(sub('{"x"|#12345}'), {}))).toEqual([{ text: '{"x"|#12345?}', title: expect.stringContaining('unknown colour "#12345"') }]);
    expect(reds(render(sub('{"hi"|pink}'), {}))).toEqual([{ text: '{"hi"|pink?}', title: expect.stringContaining('unknown colour "pink"') }]);
  });

  it('shows an unclosed brace or quote as a red item', () => {
    const unclosed = render(sub('{plan │ {cost}'), FULL);
    expect(reds(unclosed)).toEqual([{ text: '{plan?', title: 'bar.txt:1: "{" without a closing "}"' }]);
    expect(barText(unclosed, NOW)).toBe('{plan?│ $4.20');
    expect(reds(render(sub('A {5h'), {}))).toEqual([{ text: '{5h?', title: 'bar.txt:1: "{" without a closing "}"' }]);
    expect(reds(render(sub('{"open'), {}))).toEqual([{ text: '{"open?', title: 'bar.txt:1: a quoted text without its closing quote' }]);
    expect(reds(render(sub('{"a" x}'), {}))).toEqual([{ text: '{"a" x?}', title: 'bar.txt:1: expected "|colour" or "}" after the quoted text' }]);
  });

  it('shows an unknown kind and a line without a kind in front of the line', () => {
    const items = render('# comment\nsubscripton: {plan}\njust text\nsubscription: {plan}', {});
    expect(barText(items, NOW)).toBe('bar.txt:2: unknown plan kind "subscripton" │ bar.txt:3: no plan kind │ Max 5x');
    expect(reds(items).map((item) => item.title)).toEqual([
      'Plan kinds: subscription, extra, api, cloud, free',
      'A line starts with a plan kind and ":" (subscription, extra, api, cloud, free)',
    ]);
  });

  it('uses the first line of a kind and shows a second one as a red item', () => {
    const template = 'subscription: first\napi: A\nsubscription: second';
    const items = render(template, {});
    expect(barText(items, NOW)).toBe('bar.txt:3: second "subscription" line │ first');
    expect(reds(items)[0]?.title).toBe('Only the first "subscription" line (line 1) is used');
    expect(render(template, {}, API)).toEqual([{ type: 'text', text: 'A' }]);
  });

  it('shows mistakes even when the plan has no bar', () => {
    expect(barText(render('api:\nbogus: x', {}, API), NOW)).toBe('bar.txt:2: unknown plan kind "bogus"');
  });

  it('cuts a bar of too many items, the mistakes first and a red "…" last', () => {
    const template = `${'bogus: x\n'.repeat(40)}subscription: {plan}`;
    const items = render(template, {});
    // 40 mistakes and the plan with their spaced separators make 161 items: 15 mistakes are kept.
    const gap = [{ type: 'text', text: ' ' }, { type: 'separator' }, { type: 'text', text: ' ' }];
    expect(items).toHaveLength(61);
    expect(items[0]).toMatchObject({ type: 'text', text: 'bar.txt:1: unknown plan kind "bogus"', color: 'red' });
    expect(items.slice(1, 4)).toEqual(gap);
    expect(items[56]).toMatchObject({ type: 'text', text: 'bar.txt:15: unknown plan kind "bogus"', color: 'red' });
    expect(items.slice(-4)).toEqual([...gap, { type: 'text', text: '…', color: 'red', title: 'Too many items: 161; the bar shows at most 64' }]);
    const blocks = render(sub('{5h} │ '.repeat(40)), FULL);
    expect(blocks.length).toBeLessThanOrEqual(MAX_BAR_ITEMS);
    expect(blocks[blocks.length - 1]).toMatchObject({ text: '…', color: 'red' });
    expect(blocks.slice(-4, -1)).toEqual(gap);
    const last = blocks[blocks.length - 5];
    expect(last?.type).not.toBe('separator');
    expect(last?.type === 'text' && last.text.trim() === '').toBe(false);
  });

  it('names the template as told and shortens long names', () => {
    const items = renderBarTemplate(`subscription: {${'n'.repeat(100)}}`, { statusLine: {}, plan: MAX }, NOW, { name: 'my.txt' });
    const [error] = reds(items);
    expect(error?.text.length).toBeLessThan(50);
    expect(error?.title).toMatch(/^my\.txt:1: unknown block "n+…"/);
  });
});

describe('withBarErrors', () => {
  const error: BarItem = { type: 'text', text: 'E', color: 'red' };
  const item: BarItem = { type: 'text', text: 'I' };

  const space: BarItem = { type: 'text', text: ' ' };
  const gap: BarItem[] = [space, { type: 'separator' }, space];

  it('puts the errors in front, each followed by a separator with a space on each side', () => {
    expect(withBarErrors([], [item])).toEqual([item]);
    expect(withBarErrors([error], [])).toEqual([error]);
    expect(withBarErrors([error, error], [item])).toEqual([error, ...gap, error, ...gap, item]);
    expect(barText(withBarErrors([error, error], [item]), 0)).toBe('E │ E │ I');
  });

  it('puts no separator and no spaces before a leading spacer: the spacer separates them', () => {
    const spacer: BarItem = { type: 'spacer' };
    expect(withBarErrors([error], [spacer, item])).toEqual([error, spacer, item]);
    expect(barText(withBarErrors([error], [spacer, item]), 0)).toBe('E  I');
  });

  it('keeps at most 64 items', () => {
    const items = withBarErrors([error], Array.from({ length: 80 }, () => item));
    expect(items).toHaveLength(64);
    expect(items.slice(0, 5)).toEqual([error, ...gap, item]);
    expect(items.slice(-4)).toEqual([...gap, expect.objectContaining({ text: '…', color: 'red' })]);
    expect(barText(withBarErrors(Array.from({ length: 40 }, () => error), [item]), 0)).toMatch(/^E( │ E)+ │ …$/);
    expect(withBarErrors([], Array.from({ length: 64 }, () => item))).toHaveLength(64);
  });

  it('drops an item shown until a reset when the cut takes its estimate shown from it', () => {
    const real: BarItem = { type: 'text', text: 'R', until: 100 };
    const estimate: BarItem = { type: 'text', text: 'S', from: 100 };
    const plain = (count: number): BarItem[] => Array.from({ length: count }, () => item);
    // 60 items fit in front of the ` │ …` ending: the pair's real item is the 60th.
    const items = withBarErrors([], [...plain(59), real, estimate, ...plain(10)]);
    expect(items).not.toContainEqual(real);
    expect(items.slice(-5)).toEqual([item, ...gap, expect.objectContaining({ text: '…', color: 'red' })]);
    expect(barText(items, 0)).toBe(barText(items, 200));
    // Both kept: nothing more goes.
    const both = withBarErrors([], [...plain(58), real, estimate, ...plain(10)]);
    expect(both.slice(-6)).toEqual([real, estimate, ...gap, expect.objectContaining({ text: '…' })]);
  });

  it('does not end a cut line with a spacer before the …, and looks past spacers for a cut estimate', () => {
    const spacer: BarItem = { type: 'spacer' };
    const plain = (count: number): BarItem[] => Array.from({ length: count }, () => item);
    // The 60th item is a spacer: it goes with the cut.
    const items = withBarErrors([], [...plain(59), spacer, ...plain(10)]);
    expect(items.slice(-5)).toEqual([item, ...gap, expect.objectContaining({ text: '…' })]);
    // A spacer between a real item and its estimate does not hide the pair: the real item is the
    // 59th, the spacer the 60th (the last kept), the estimate is cut. The spacer goes, then the real item.
    const real: BarItem = { type: 'text', text: 'R', until: 100 };
    const estimate: BarItem = { type: 'text', text: 'S', from: 100 };
    const pair = withBarErrors([], [...plain(58), real, spacer, estimate, ...plain(10)]);
    expect(pair).not.toContainEqual(real);
    expect(pair).not.toContainEqual(spacer);
    expect(pair.slice(-5)).toEqual([item, ...gap, expect.objectContaining({ text: '…' })]);
  });
});
