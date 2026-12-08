// The bar template: the default lines per plan, every block, colours, dropped parts, escapes and
// the red items for mistakes. Pure: no files.
import { describe, expect, it } from 'vitest';
import { barText, MAX_BAR_ITEMS, parseBarItems } from '../../src/core/bar';
import { BAR_TEMPLATE_BLOCKS, COST_TITLE, renderBarTemplate, withBarErrors, type BarTemplatePlan } from '../../src/core/bar-template';
import type { BarItem } from '../../src/core/types';
import { DEFAULT_BAR_TEMPLATE } from '../../src/cli/bar-template-file';

const NOW = 1_800_000_000;
const FIVE_HOUR_RESET = NOW + 2 * 3600 + 15 * 60;
const WEEK_RESET = NOW + 3 * 86_400 + 4 * 3600;

const MAX: BarTemplatePlan = { kind: 'subscription', name: 'Max 5x', extraUsage: false };
const MAX_EXTRA: BarTemplatePlan = { ...MAX, extraUsage: true };
const API: BarTemplatePlan = { kind: 'api', name: 'API', extraUsage: false };
const BEDROCK: BarTemplatePlan = { kind: 'cloud', name: 'Bedrock', extraUsage: false };
const FREE: BarTemplatePlan = { kind: 'free', name: 'Free', extraUsage: false };

const LIMITS = {
  five_hour: { used_percentage: 42, resets_at: FIVE_HOUR_RESET },
  seven_day: { used_percentage: 30, resets_at: WEEK_RESET },
};
const FULL = {
  rate_limits: LIMITS,
  cost: { total_cost_usd: 4.2 },
  model: { id: 'claude-opus', display_name: 'Opus' },
  context_window: { remaining_percentage: 63, used_percentage: 37 },
};
const API_LINE = { cost: { total_cost_usd: 1.8412 }, model: { display_name: 'Sonnet' } };

function render(text: string, statusLine: unknown, plan: BarTemplatePlan = MAX): BarItem[] {
  const items = renderBarTemplate(text, { statusLine, plan }, NOW);
  // Whatever the template gives is valid for the Model.
  expect(parseBarItems(JSON.parse(JSON.stringify(items)))).toEqual(items);
  return items;
}

function line(text: string, statusLine: unknown = FULL, plan: BarTemplatePlan = MAX): string {
  return barText(render(text, statusLine, plan), NOW);
}

function sub(text: string): string {
  return `subscription: ${text}`;
}

function reds(items: BarItem[]): Array<{ text: string; title?: string }> {
  return items.flatMap((item) => (item.type === 'text' && item.color === 'red' ? [{ text: item.text, title: item.title }] : []));
}

function localTime(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getDay()];
  return `${day} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

describe('the default template', () => {
  it('shows a subscription plan with its limits', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, MAX)).toBe('Max 5x │ 5h ▰▰▰▱▱▱ 2h 15m │ Week ▰▰▰▰▱▱ 3d 4h');
    expect(render(DEFAULT_BAR_TEMPLATE, FULL, MAX)).toEqual([
      { type: 'text', text: 'Max 5x ' },
      { type: 'separator' },
      { type: 'text', text: ' 5h ' },
      { type: 'meter', value: 0.58, title: `5-hour limit: 58% left, resets ${localTime(FIVE_HOUR_RESET)}` },
      { type: 'text', text: ' ' },
      { type: 'countdown', to: FIVE_HOUR_RESET, title: `5-hour limit: 58% left, resets ${localTime(FIVE_HOUR_RESET)}` },
      { type: 'text', text: ' ' },
      { type: 'separator' },
      { type: 'text', text: ' Week ' },
      { type: 'meter', value: 0.7, title: `Weekly limit: 70% left, resets ${localTime(WEEK_RESET)}` },
      { type: 'text', text: ' ' },
      { type: 'countdown', to: WEEK_RESET, title: `Weekly limit: 70% left, resets ${localTime(WEEK_RESET)}` },
    ]);
  });

  it('adds the cost with extra usage on', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, MAX_EXTRA)).toBe('Max 5x │ 5h ▰▰▰▱▱▱ 2h 15m │ Week ▰▰▰▰▱▱ 3d 4h │ extra $4.20');
    const items = render(DEFAULT_BAR_TEMPLATE, FULL, MAX_EXTRA);
    expect(items[items.length - 1]).toEqual({ type: 'text', text: '$4.20', title: COST_TITLE });
  });

  it('shows the cost of an API key or a cloud provider', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, API_LINE, API)).toBe('API │ $1.84');
    expect(line(DEFAULT_BAR_TEMPLATE, API_LINE, BEDROCK)).toBe('Bedrock │ $1.84');
  });

  it('shows the free plan with its limits when reported, else its name alone', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, FULL, FREE)).toBe('Free │ 5h ▰▰▰▱▱▱ 2h 15m │ Week ▰▰▰▰▱▱ 3d 4h');
    expect(render(DEFAULT_BAR_TEMPLATE, {}, FREE)).toEqual([{ type: 'text', text: 'Free' }]);
  });

  it('drops the parts without data', () => {
    expect(line(DEFAULT_BAR_TEMPLATE, {}, MAX)).toBe('Max 5x');
    expect(line(DEFAULT_BAR_TEMPLATE, { rate_limits: { five_hour: LIMITS.five_hour } }, MAX)).toBe('Max 5x │ 5h ▰▰▰▱▱▱ 2h 15m');
    expect(line(DEFAULT_BAR_TEMPLATE, { rate_limits: { seven_day: LIMITS.seven_day } }, MAX)).toBe('Max 5x │ Week ▰▰▰▰▱▱ 3d 4h');
    expect(line(DEFAULT_BAR_TEMPLATE, {}, API)).toBe('API');
    expect(line(DEFAULT_BAR_TEMPLATE, { rate_limits: LIMITS }, MAX_EXTRA)).toBe('Max 5x │ 5h ▰▰▰▱▱▱ 2h 15m │ Week ▰▰▰▰▱▱ 3d 4h');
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
      ['{5h}', '▰▰▰▱▱▱ 2h 15m'],
      ['{5h.meter}', '▰▰▰▱▱▱'],
      ['{5h.left}', '58%'],
      ['{5h.used}', '42%'],
      ['{5h.reset}', '2h 15m'],
      ['{week}', '▰▰▰▰▱▱ 3d 4h'],
      ['{week.meter}', '▰▰▰▰▱▱'],
      ['{week.left}', '70%'],
      ['{week.used}', '30%'],
      ['{week.reset}', '3d 4h'],
      ['{cost}', '$4.20'],
      ['{model}', 'Opus'],
      ['{context}', '▰▰▰▰▱▱'],
      ['{context.left}', '63%'],
    ];
    expect(cases.map(([block]) => block)).toEqual(BAR_TEMPLATE_BLOCKS.map((name) => `{${name}}`));
    for (const [block, text] of cases) expect(line(sub(block)), block).toBe(text);
  });

  it('gives tooltips: limits with the part left and the local reset time, cost, context', () => {
    const title = (block: string): string | undefined => {
      const item = render(sub(block), FULL)[0];
      return item && item.type !== 'separator' ? item.title : undefined;
    };
    expect(title('{5h.meter}')).toBe(`5-hour limit: 58% left, resets ${localTime(FIVE_HOUR_RESET)}`);
    expect(title('{week.left}')).toBe(`Weekly limit: 70% left, resets ${localTime(WEEK_RESET)}`);
    expect(title('{cost}')).toBe(COST_TITLE);
    expect(title('{context}')).toBe('Context: 63% left');
    expect(title('{context.left}')).toBe('Context: 63% left');
    expect(localTime(FIVE_HOUR_RESET)).toMatch(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d$/);
  });

  it('reads the context from used_percentage when remaining_percentage is missing', () => {
    expect(line(sub('{context.left}'), { context_window: { used_percentage: 80 } })).toBe('20%');
  });

  it('reads the model id when there is no display name', () => {
    expect(line(sub('{model}'), { model: { id: 'claude-x' } })).toBe('claude-x');
  });

  it('shows a window whose reset time has passed as unused, its countdown done', () => {
    const passed = { rate_limits: { five_hour: { used_percentage: 95, resets_at: NOW - 60 } } };
    expect(line(sub('{5h}'), passed)).toBe('▰▰▰▰▰▰ —');
    expect(render(sub('{5h.meter}'), passed)).toEqual([{ type: 'meter', value: 1, title: '5-hour limit: 100% left' }]);
  });

  it('shows a window with only one of its numbers', () => {
    expect(line(sub('{5h}'), { rate_limits: { five_hour: { used_percentage: 50 } } })).toBe('▰▰▰▱▱▱');
    expect(line(sub('{5h}'), { rate_limits: { five_hour: { resets_at: FIVE_HOUR_RESET } } })).toBe('2h 15m');
  });

  it('treats garbled data as no data', () => {
    const garbled = { rate_limits: { five_hour: { used_percentage: 'lots' } }, cost: { total_cost_usd: -1 }, model: { display_name: ' ' } };
    expect(line(sub('a{5h}b│{cost}│{model}│{context}│c'), garbled)).toBe('c');
    expect(line(sub('{plan}│{cost}'), 'not an object')).toBe('Max 5x');
  });
});

describe('colours', () => {
  it('colours meters by the part left: yellow at 25 % or less, red at 10 % or less', () => {
    const meterColor = (used: number): string | undefined => {
      const item = render(sub('{5h.meter}'), { rate_limits: { five_hour: { used_percentage: used, resets_at: FIVE_HOUR_RESET } } })[0];
      return item?.type === 'meter' ? item.color : 'none';
    };
    expect(meterColor(74)).toBeUndefined();
    expect(meterColor(75)).toBe('yellow');
    expect(meterColor(89)).toBe('yellow');
    expect(meterColor(90)).toBe('red');
    expect(meterColor(100)).toBe('red');
    // By the rounded part left the tooltip shows: 89.6 % used is "10% left".
    expect(meterColor(89.4)).toBe('yellow');
    expect(meterColor(89.6)).toBe('red');
    expect(render(sub('{5h.meter}'), { rate_limits: { five_hour: { used_percentage: 89.6 } } })[0]).toMatchObject({ title: '5-hour limit: 10% left' });
    const context = render(sub('{context}'), { context_window: { remaining_percentage: 20 } })[0];
    expect(context).toMatchObject({ type: 'meter', color: 'yellow' });
  });

  it('gives a block the colour after |, over the level colour', () => {
    const low = { rate_limits: { five_hour: { used_percentage: 95, resets_at: FIVE_HOUR_RESET } } };
    expect(render(sub('{5h|blue}'), low)).toEqual([
      expect.objectContaining({ type: 'meter', color: 'blue' }),
      { type: 'text', text: ' ' },
      expect.objectContaining({ type: 'countdown', color: 'blue' }),
    ]);
    expect(render(sub('{model|green}'), FULL)).toEqual([{ type: 'text', text: 'Opus', color: 'green' }]);
    expect(render(sub('{ plan | dim }'), FULL)).toEqual([{ type: 'text', text: 'Max 5x', color: 'dim' }]);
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

describe('mistakes', () => {
  it('shows an unknown block as a red item, the rest still drawn', () => {
    const items = render(sub('{plan} │ {nope} │ {cost}'), {});
    expect(reds(items)).toEqual([{ text: '{nope?}', title: expect.stringContaining('bar.txt:1: unknown block "nope"; blocks: plan, 5h,') }]);
    expect(barText(items, NOW)).toBe('Max 5x │ {nope?}');
  });

  it('keeps a part with a mistake even when its blocks have no data', () => {
    expect(barText(render(sub('{plan} │ {cost} {bad}'), {}), NOW)).toBe('Max 5x │  {bad?}');
  });

  it('shows an unknown colour as a red item', () => {
    expect(reds(render(sub('{plan|pink}'), {}))).toEqual([{ text: '{plan|pink?}', title: 'bar.txt:1: unknown colour "pink"; colours: default, dim, green, yellow, red, blue' }]);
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

  it('keeps at most 64 items', () => {
    const items = withBarErrors([error], Array.from({ length: 80 }, () => item));
    expect(items).toHaveLength(64);
    expect(items.slice(0, 5)).toEqual([error, ...gap, item]);
    expect(items.slice(-4)).toEqual([...gap, expect.objectContaining({ text: '…', color: 'red' })]);
    expect(barText(withBarErrors(Array.from({ length: 40 }, () => error), [item]), 0)).toMatch(/^E( │ E)+ │ …$/);
    expect(withBarErrors([], Array.from({ length: 64 }, () => item))).toHaveLength(64);
  });
});
