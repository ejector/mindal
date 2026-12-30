// The skill's "Session bar" section says what the code does: its default template is the built-in
// one, its block table and examples render as it says, its items parse, its recipe is the one
// `setup claude` prints, its sample status lines pick the plans it says. Pure: no files but the
// skill and the default template.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_BAR_TEMPLATE } from '../../src/core/bar-template-file';
import { planFrom } from '../../src/core/claude-plan';
import { feedingStatusLineCommand } from '../../src/cli/setup-claude';
import { barText, MAX_BAR_ITEMS, MAX_BAR_TEXT, MAX_BAR_TITLE, parseBarItems } from '../../src/core/bar';
import { BAR_TEMPLATE_BLOCKS, BAR_TEMPLATE_KINDS, renderBarTemplate, type BarTemplatePlan } from '../../src/core/bar-template';
import { BAR_COLORS, type BarItem } from '../../src/core/types';

// A Windows checkout may give the files CRLF line ends: the tests read them with LF.
const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8').replace(/\r\n/g, '\n');
const DEFAULT_TEMPLATE = DEFAULT_BAR_TEMPLATE.replace(/\r\n/g, '\n');
const start = skill.indexOf('## Session bar');
const section = skill.slice(start, skill.indexOf('\n## ', start + 1));

// The skill's clock times are in UTC: Tuesday 12 January 2027, 16:25.
let savedTz: string | undefined;
beforeAll(() => {
  savedTz = process.env.TZ;
  process.env.TZ = 'UTC';
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

const NOW = Date.UTC(2027, 0, 12, 16, 25) / 1000;
const MAX: BarTemplatePlan = { kind: 'subscription', name: 'Max 5x', extraUsage: false };
const FREE: BarTemplatePlan = { kind: 'free', name: 'Free', extraUsage: false };
/** The data the skill's block table describes. */
const STATUS_LINE = {
  rate_limits: {
    five_hour: { used_percentage: 42, resets_at: NOW + 2 * 3600 + 15 * 60 },
    seven_day: { used_percentage: 75, resets_at: NOW + 3 * 86_400 + 2 * 3600 + 15 * 60 },
  },
  cost: { total_cost_usd: 1.84 },
  model: { id: 'claude-opus', display_name: 'Opus' },
  effort: { level: 'high' },
  context_window: { remaining_percentage: 63 },
};

function render(template: string, statusLine: unknown = STATUS_LINE, plan: BarTemplatePlan = MAX): BarItem[] {
  return renderBarTemplate(template, { statusLine, plan }, NOW);
}

function reds(items: BarItem[]): BarItem[] {
  return items.filter((item) => item.type === 'text' && item.color === 'red');
}

/** The lines of the section's fenced blocks of a language. */
function fenced(language: string): string[] {
  const blocks = [...section.matchAll(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``, 'g'))];
  return blocks.flatMap((match) => (match[1] ?? '').split('\n').filter((line) => line !== ''));
}

/** Every `kind: …` template line the section quotes, in code spans or fenced blocks. */
function templateLines(): string[] {
  const kinds = BAR_TEMPLATE_KINDS.join('|');
  const spans = [...section.matchAll(new RegExp(`\`((?:${kinds}): [^\`]+)\``, 'g'))].map((match) => match[1] ?? '');
  const lines = fenced('text').filter((line) => new RegExp(`^(?:${kinds}):`).test(line));
  return [...spans, ...lines];
}

describe("the skill's session bar section", () => {
  it('is there', () => {
    expect(start).toBeGreaterThan(0);
    for (const needle of ['mindal bar show', 'mindal bar set', 'mindal bar clear', 'mindal bar customize', 'mindal bar report']) {
      expect(section).toContain(needle);
    }
  });

  it('quotes the built-in default template', () => {
    const defaultLines = DEFAULT_TEMPLATE.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'));
    expect(fenced('text')).toEqual(defaultLines);
  });

  it('names every plan kind, block and colour', () => {
    for (const kind of BAR_TEMPLATE_KINDS) expect(section).toContain(`| \`${kind}\` |`);
    for (const block of BAR_TEMPLATE_BLOCKS) expect(section).toContain(`{${block}}`);
    expect(section).toContain(BAR_COLORS.map((color) => `\`${color}\``).join(', '));
  });

  it('states the item limits the Model applies', () => {
    const text = section.replace(/\s+/g, ' ');
    expect(text).toContain(`At most ${MAX_BAR_ITEMS} items; a text or \`done\` at most ${MAX_BAR_TEXT} characters, a title at most ${MAX_BAR_TITLE}`);
  });

  it("shows each block's example for the data it describes", () => {
    const rows = [...section.matchAll(/^\| `\{([^}]+)\}` \|.*\| `([^`]+)` \|$/gm)];
    expect(rows.map((row) => row[1])).toEqual(['plan', '5h', '5h.meter', '5h.percent', '5h.left', '5h.used', '5h.at', '5h.reset', 'week', 'cost', 'model', 'effort', 'context', 'context.left']);
    for (const [, block, example] of rows) {
      const items = render(`subscription: {${block}}`);
      expect(reds(items)).toEqual([]);
      expect(barText(items, NOW), block).toBe(example);
    }
  });

  it('describes the level colours of the meters it shows', () => {
    // 75% of the weekly limit used: yellow; 42% of the 5-hour limit: no level colour.
    // The first meter is the reported one; the second, the estimate after the reset, has none.
    expect(render('subscription: {week.meter}')).toEqual([
      expect.objectContaining({ type: 'meter', color: 'yellow' }),
      expect.not.objectContaining({ color: expect.anything() }),
    ]);
    expect(render('subscription: {5h.meter}')[0]).not.toHaveProperty('color');
  });

  it('renders every template line it quotes without mistakes', () => {
    const lines = templateLines();
    expect(lines.length).toBeGreaterThanOrEqual(9);
    for (const line of lines) {
      const kind = line.slice(0, line.indexOf(':'));
      const plan: BarTemplatePlan =
        kind === 'free' ? FREE : kind === 'api' || kind === 'cloud' ? { kind, name: 'API', extraUsage: false } : { ...MAX, extraUsage: kind === 'extra' };
      const items = render(line, STATUS_LINE, plan);
      expect(items.length, line).toBeGreaterThan(0);
      expect(reds(items), line).toEqual([]);
      expect(parseBarItems(JSON.parse(JSON.stringify(items)))).toEqual(items);
    }
  });

  it("gives its examples' results", () => {
    const examples = [...section.matchAll(/`((?:subscription|free): [^`]+)`(?: and\s+`[^`]+`)?\s+→\s+`([^`]+)`/g)];
    expect(examples).toHaveLength(5);
    for (const [, line, result] of examples) expect(barText(render(line ?? ''), NOW)).toBe(result);
    const settings = /`(meters: \w+)` and\s+`(meter width: \d+)` → `([^`]+)`/.exec(section);
    expect(settings).not.toBeNull();
    const edited = DEFAULT_TEMPLATE.replace(/^meters: used$/m, settings?.[1] ?? '').replace(/^meter width: 10$/m, settings?.[2] ?? '');
    expect(edited).not.toBe(DEFAULT_TEMPLATE);
    expect(barText(render(edited), NOW)).toBe(settings?.[3]);
    expect(reds(render(edited))).toEqual([]);
  });

  it('describes the meter style: a graphic meter item, and `meter style: graphic` printing the same text', () => {
    const text = section.replace(/\s+/g, ' ');
    const item = /`(\{"type": "meter"[^`]*"style": "graphic"\})`/.exec(section)?.[1];
    expect(parseBarItems([JSON.parse(item ?? '')])).toEqual([expect.objectContaining({ type: 'meter', style: 'graphic' })]);
    expect(text).toContain('a meter without `style`, also in `bar show --json`, is text');
    expect(DEFAULT_TEMPLATE).toMatch(/^meter style: text$/m);
    expect(section).toContain('`meter style: graphic`');
    const graphic = DEFAULT_TEMPLATE.replace(/^meter style: text$/m, 'meter style: graphic');
    const items = render(graphic);
    expect(reds(items)).toEqual([]);
    const meters = items.filter((entry) => entry.type === 'meter');
    expect(meters.length).toBeGreaterThan(0);
    for (const meter of meters) expect(meter).toHaveProperty('style', 'graphic');
    expect(barText(items, NOW)).toBe(barText(render(DEFAULT_TEMPLATE), NOW));
  });

  it('shows the free plan alone without limits and the subscription line without its 5-hour limit', () => {
    expect(barText(render(DEFAULT_TEMPLATE, {}, FREE), NOW)).toBe('Free');
    expect(section).toContain('the free plan without limits shows `Free`');
    const noFiveHour = { ...STATUS_LINE, rate_limits: { seven_day: STATUS_LINE.rate_limits.seven_day } };
    expect(barText(render(DEFAULT_TEMPLATE, noFiveHour), NOW)).toBe('Max 5x │ Opus ◕ high │ Week ▰▰▰▰▰▰▰▰▱▱ 75% Fri 18:40');
  });

  it('gives a mistake example that the template really draws', () => {
    expect(section).toContain('`{modle?}`');
    expect(reds(render('subscription: {modle}'))).toEqual([expect.objectContaining({ text: '{modle?}', title: expect.stringContaining('unknown block') })]);
  });

  it('has items that parse and an error message the Model gives', () => {
    const items = /--items '([^']+)'/.exec(section)?.[1];
    expect(parseBarItems(JSON.parse(items ?? ''))).toHaveLength(2);
    for (const [, item] of section.matchAll(/^- `(\{"type": [^`]+\})`/gm)) {
      expect(() => parseBarItems([JSON.parse(item ?? '')])).not.toThrow();
    }
    expect(() => parseBarItems([{ type: 'text', text: 'a' }, { type: 'meter' }])).toThrow('items[1]: value must be a number');
    expect(section).toContain('`items[1]: value must be a number`');
  });

  it('feeds `bar report` a JSON with limits that draws the subscription line with its reset times', () => {
    const match =
      /printf '(\{[^']+\})' \$\(\( \$\(date \+%s\) \+ (\d+) \)\) \$\(\( \$\(date \+%s\) \+ (\d+) \)\) \| mindal bar report && mindal bar show "\$MINDAL_SESSION_ID"/.exec(
        section,
      );
    const offsets = [Number(match?.[2]), Number(match?.[3])];
    const json = (match?.[1] ?? '').replace(/%d/g, () => String(NOW + (offsets.shift() ?? 0)));
    const statusLine: unknown = JSON.parse(json);
    const items = render(DEFAULT_TEMPLATE, statusLine);
    expect(reds(items)).toEqual([]);
    expect(barText(items, NOW)).toBe('Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▰▱▱ 75% Fri 20:25');
    // Limits reported: an API key does not make it the api line.
    expect(planFrom({ env: { ANTHROPIC_API_KEY: 'x' }, statusLine }).kind).toBe('subscription');
  });

  it('feeds `bar report` a JSON without limits that draws the api and cloud lines', () => {
    const match = /printf '%s' '(\{[^']+\})' \| ANTHROPIC_API_KEY=x mindal bar report && mindal bar show "\$MINDAL_SESSION_ID"/.exec(section);
    const statusLine: unknown = JSON.parse(match?.[1] ?? '');
    const subscriber = { oauthAccount: { organizationType: 'claude_max' } };
    const api = planFrom({ env: { ANTHROPIC_API_KEY: 'x' }, claudeJson: subscriber, statusLine });
    expect(api.kind).toBe('api');
    expect(barText(render(DEFAULT_TEMPLATE, statusLine, api), NOW)).toBe('API │ Opus ◕ high │ $1.84');
    const cloud = planFrom({ env: { CLAUDE_CODE_USE_BEDROCK: '1' }, claudeJson: subscriber, statusLine });
    expect(cloud.kind).toBe('cloud');
    expect(barText(render(DEFAULT_TEMPLATE, statusLine, cloud), NOW)).toBe('Bedrock │ Opus ◕ high │ $1.84');
    expect(section).toContain('`CLAUDE_CODE_USE_BEDROCK=1` in its place picks the `cloud` line');
  });

  it("gives the recipe `setup claude` prints for a status line of the user's own", () => {
    const recipe = feedingStatusLineCommand('/path/to/bin/mindal', "<the user's command>");
    expect(section).toContain(`\`\`\`sh\n${recipe}\n\`\`\``);
  });
});
