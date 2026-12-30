// The session bar: Claude Code's status line (`mindal bar report`) draws a line under the
// selected session's terminal: a Max subscription's limits in one session, an API key's cost in
// another. Switching sessions switches the line; a session without a bar has none and its
// terminal takes the height; the reset times show by the clock; meters are coloured by the part
// used; items drawn with `bar set` switch at their from/until and take hex colours; the
// SessionEnd hook (`status set idle --hook`) takes the line away. A `bar.txt` line takes hex
// colours and countdowns in minutes, and shows the estimate once a reset passes while shown;
// `settings.yaml` (`mindal settings set`, a hand edit) changes the open window's bar; spacers
// take the line's free width (a text pushed right, a middle text centred; the default line at the
// right edge, its spacer shrinking to nothing in a narrow window); a graphic meter is a track
// filled to its value, as long as the `▰▱` one, cut whole at the `…` in a narrow window. Every
// `bar report` and hook run gets `claudeEnv()`: a temp Claude config and home, no API key unless
// the test sets one.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import { barText, launchApp, mindal, mindalJson, readySelectedSession, screenshot, sessionBar, sessionRow, terminalRows, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

const MAX_5X = { oauthAccount: { organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x', hasExtraUsageEnabled: false } };

/** A Unix time as the window shows it in local time: `HH:MM`, with the weekday when `day`. */
function localClock(unixSeconds: number, day: boolean): string {
  const date = new Date(unixSeconds * 1000);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return day ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getDay()]} ${clock}` : clock;
}

async function newSession(dataDir: string, name: string): Promise<Session> {
  return mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name]);
}

test('each session shows its own Claude plan line; switching sessions switches it', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = sessionBar(window);
  await expect(bar).toBeHidden();
  const shellRows = await terminalRows(window, shell);
  const shellName = (await mindalJson<Session[]>(dataDir, ['session', 'list'])).find((s) => s.id === shell)!.name;
  expect(shellRows).toBeGreaterThan(0);

  const max = await newSession(dataDir, 'max');
  const api = await newSession(dataDir, 'api');
  // Max 5x: 80 % of the 5-hour limit used (yellow), resetting in 10 minutes and a few seconds; 95 %
  // of the week (red).
  const now = Math.floor(Date.now() / 1000);
  const maxLine = {
    model: { display_name: 'Opus' },
    effort: { level: 'high' },
    cost: { total_cost_usd: 4.2 },
    rate_limits: {
      five_hour: { used_percentage: 80, resets_at: now + 10 * 60 + 8 },
      seven_day: { used_percentage: 95, resets_at: now + 3 * 86400 + 4 * 3600 + 30 * 60 },
    },
  };
  const maxEnv = claudeEnv(join(dataDir, 'claude-max'), { MINDAL_SESSION_ID: max.id }, MAX_5X);
  expect(await mindal(dataDir, ['bar', 'report'], maxEnv, JSON.stringify(maxLine))).toEqual({ code: 0, stdout: '', stderr: '' });
  const apiEnv = claudeEnv(join(dataDir, 'claude-api'), { MINDAL_SESSION_ID: api.id, ANTHROPIC_API_KEY: 'sk-ant-test' });
  expect(await mindal(dataDir, ['bar', 'report'], apiEnv, JSON.stringify({ cost: { total_cost_usd: 1.8432 } }))).toEqual({ code: 0, stdout: '', stderr: '' });

  // The shell session (no Claude) still has no line.
  await expect(bar).toBeHidden();

  await sessionRow(window, 'max').click();
  await expect(bar).toBeVisible();
  const fiveHourAt = localClock(maxLine.rate_limits.five_hour.resets_at, false);
  const weekAt = localClock(maxLine.rate_limits.seven_day.resets_at, true);
  await expect.poll(() => barText(window)).toBe(`Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▰▰▰▰▱▱ 80% ${fiveHourAt} │ Week ▰▰▰▰▰▰▰▰▰▰ 95% ${weekAt}`);
  await expect(bar.locator('span', { hasText: '◕ high' })).toHaveAttribute('title', 'Reasoning effort: high');
  // Meters by the part used: 80 % of the 5-hour limit is yellow, 95 % of the week red. Each limit
  // has a second meter, hidden: the estimate after its reset.
  await expect(bar.locator('.bar-meter')).toHaveCount(4);
  const meters = bar.locator('.bar-meter:not([hidden])');
  await expect(meters).toHaveCount(2);
  await expect(meters.nth(0)).toHaveAttribute('data-color', 'yellow');
  await expect(meters.nth(0)).toHaveCSS('color', 'rgb(233, 162, 59)');
  await expect(meters.nth(0)).toHaveAttribute('title', /^5-hour limit: 80% used, resets /);
  await expect(meters.nth(1)).toHaveAttribute('data-color', 'red');
  await expect(meters.nth(1)).toHaveCSS('color', 'rgb(241, 76, 76)');
  await expect(meters.nth(1)).toHaveAttribute('title', /^Weekly limit: 95% used, resets /);
  await expect(bar.locator('.bar-time:not([hidden])')).toHaveText([fiveHourAt, weekAt]);
  // One line under the terminal, at the bottom of the terminal area, ending at its right edge (the
  // default line starts with a spacer); the terminal gives up the height.
  const area = await window.locator('#terminal-area').boundingBox();
  const terminal = await window.locator('.pane.focused .terminal-view').boundingBox();
  const line = await bar.boundingBox();
  expect(area && terminal && line).toBeTruthy();
  expect(line!.y).toBeGreaterThanOrEqual(terminal!.y + terminal!.height - 1);
  expect(line!.y + line!.height).toBeCloseTo(area!.y + area!.height, 0);
  expect(line!.height).toBeLessThan(30);
  await expect.poll(() => endGap(window)).toBeLessThanOrEqual(2);
  expect((await barGeometry(window)).spans[0]!.spacer).toBe(true);
  await expect.poll(() => terminalRows(window, max.id)).toBeLessThan(shellRows);
  await screenshot(window, 'session-bar-max');

  await sessionRow(window, 'api').click();
  await expect.poll(() => barText(window)).toBe('API │ $1.84');
  await expect(bar.locator('.bar-meter')).toHaveCount(0);
  await expect.poll(() => endGap(window)).toBeLessThanOrEqual(2);
  await screenshot(window, 'session-bar-api');

  // Back to the session without a bar: no line.
  await sessionRow(window, shellName).click();
  await expect(bar).toBeHidden();
  expect(await barText(window)).toBe('');
  await screenshot(window, 'session-bar-none');

  // Claude ends in the Max session (its SessionEnd hook): the line goes, the terminal grows back.
  await sessionRow(window, 'max').click();
  await expect(bar).toBeVisible();
  const withBar = await terminalRows(window, max.id);
  const hook = await mindal(dataDir, ['status', 'set', max.id, 'idle', '--hook'], maxEnv);
  expect(hook).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect(bar).toBeHidden();
  expect(withBar).toBeLessThan(shellRows);
  await expect.poll(() => terminalRows(window, max.id)).toBe(shellRows);
  await expect(window.locator('body')).not.toHaveClass(/has-session-bar/);
});

test('items drawn with bar set switch at their from/until, count in minutes and take hex colours', async () => {
  // The switch is 20 s ahead, and the poll after it may wait 40 s more.
  test.setTimeout(120_000);
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = sessionBar(window);
  const now = Math.floor(Date.now() / 1000);
  // Far enough ahead for bar set, the checks and the screenshot before the switch on a slow runner.
  const switchAt = now + 20;
  const at = now + 2 * 3600;
  const clock = localClock(at, false);
  const items = [
    { type: 'text', text: 'A ', color: '#FF8800' },
    { type: 'text', text: 'now', until: switchAt },
    { type: 'text', text: 'later', from: switchAt },
    { type: 'separator' },
    { type: 'countdown', to: switchAt, repeat: 3600, color: 'dim' },
    { type: 'separator' },
    { type: 'time', at, day: 'never' },
  ];
  expect(await mindal(dataDir, ['bar', 'set', shell, '--items', JSON.stringify(items)])).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toBe(`A now│0m│${clock}`);
  // The hex colour is the span's own; a named one stays data-color.
  const first = bar.locator('span').first();
  await expect(first).toHaveCSS('color', 'rgb(255, 136, 0)');
  await expect(first).not.toHaveAttribute('data-color');
  await expect(bar.locator('.bar-countdown')).toHaveAttribute('data-color', 'dim');
  await expect(bar.locator('.bar-time')).toHaveText(clock);
  await expect(bar.locator('span', { hasText: 'later' })).toBeHidden();
  await screenshot(window, 'session-bar-set-before');
  expect(Date.now() / 1000, 'the checks before the switch ran past it').toBeLessThan(switchAt);
  // At switchAt the line switches on its own: the other text, the countdown from its full repeat.
  await expect.poll(() => barText(window), { timeout: 40_000 }).toMatch(new RegExp(`^A later│(1h 0m|59m)│${clock}$`));
  await expect(bar.locator('.bar-countdown')).toHaveText(/^(1h 0m|59m)$/);
  await expect(bar.locator('span', { hasText: 'now' })).toBeHidden();
  await expect(bar.locator('span', { hasText: 'later' })).toBeVisible();
  await screenshot(window, 'session-bar-set-after');
});

/** Whether a Unix time falls on another local day than now (the weekly clock time shows the weekday then). */
function notToday(unixSeconds: number): boolean {
  return new Date(unixSeconds * 1000).toDateString() !== new Date().toDateString();
}

test('a bar.txt line: a hex-coloured plan, countdowns in minutes, the estimate once a reset passes while shown', async () => {
  // The 5-hour reset is 20 s ahead, and the poll after it may wait 40 s more.
  test.setTimeout(120_000);
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = sessionBar(window);
  writeFileSync(
    join(dataDir, 'bar.txt'),
    'meters: used\nmeter width: 10\nsubscription: {plan|#ff8800} │ 5h {5h} {5h.reset} │ Week {week} {week.reset}\n',
  );
  const now = Math.floor(Date.now() / 1000);
  // Far enough ahead for the report, the checks and the screenshot before the reset on a slow runner.
  const fiveHourReset = now + 20;
  const weekReset = now + 2 * 3600 + 15 * 60 + 30;
  const statusLine = {
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: fiveHourReset },
      seven_day: { used_percentage: 67, resets_at: weekReset },
    },
  };
  const env = claudeEnv(join(dataDir, 'claude'), { MINDAL_SESSION_ID: shell }, MAX_5X);
  expect(await mindal(dataDir, ['bar', 'report'], env, JSON.stringify(statusLine))).toEqual({ code: 0, stdout: '', stderr: '' });

  const fiveHourAt = localClock(fiveHourReset, false);
  const weekAt = localClock(weekReset, notToday(weekReset));
  const week = `Week ▰▰▰▰▰▰▰▱▱▱ 67% ${weekAt}`;
  await expect.poll(() => barText(window)).toBe(`Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% ${fiveHourAt} 0m │ ${week} 2h 15m`);
  // The plan in its hex colour; the countdowns in whole minutes.
  const plan = bar.locator('span', { hasText: 'Max 5x' });
  await expect(plan).toHaveCSS('color', 'rgb(255, 136, 0)');
  await expect(bar.locator('.bar-countdown:not([hidden])')).toHaveText(['0m', '2h 15m']);
  // The bar stands out: the sidebar's background, 28px high, 12px text.
  const sidebarBg = await window.locator('#sidebar').evaluate((element) => getComputedStyle(element).backgroundColor);
  await expect(bar).toHaveCSS('background-color', sidebarBg);
  await expect(bar).toHaveCSS('background-color', 'rgb(37, 37, 38)');
  await expect(bar).toHaveCSS('font-size', '12px');
  expect((await bar.boundingBox())!.height).toBe(28);
  await screenshot(window, 'session-bar-template-before-reset');
  expect(Date.now() / 1000, 'the checks before the reset ran past it').toBeLessThan(fiveHourReset);

  // The 5-hour reset passes while shown: without a report, the line shows the estimate (nothing
  // used, the next reset 5 hours after the old one, its countdown from the full window).
  const nextAt = localClock(fiveHourReset + 5 * 3600, false);
  await expect
    .poll(() => barText(window), { timeout: 40_000 })
    .toMatch(new RegExp(`^Max 5x │ 5h ▱▱▱▱▱▱▱▱▱▱ 0% ${nextAt} (5h 0m|4h 59m) │ ${week} 2h 1[45]m$`));
  const meter = bar.locator('.bar-meter:not([hidden])').first();
  await expect(meter).not.toHaveAttribute('data-color');
  await expect(meter).toHaveAttribute('title', /^5-hour limit: reset at .*; next reset estimated at .* until Claude's next answer$/);
  await screenshot(window, 'session-bar-template-after-reset');
});

test("settings.yaml changes the open window's bar; a wrong value shows a message until the file is fixed", async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = sessionBar(window);
  const settingsFile = join(dataDir, 'settings.yaml');
  expect(readFileSync(settingsFile, 'utf8')).toContain('# Mindal settings.');
  const noBarRows = await terminalRows(window, shell);
  const items = [{ type: 'text', text: 'Mindal ' }, { type: 'meter', value: 0.5 }, { type: 'text', text: ' red', color: 'red' }];
  expect(await mindal(dataDir, ['bar', 'set', shell, '--items', JSON.stringify(items)])).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toBe('Mindal ▰▰▰▱▱▱ red');
  const first = bar.locator('span').first();
  await expect.poll(async () => (await bar.boundingBox())?.height).toBe(28);
  await expect(first).toHaveCSS('font-size', '12px');
  await expect(first).toHaveCSS('color', 'rgb(212, 212, 212)');
  await expect.poll(() => terminalRows(window, shell)).toBeLessThan(noBarRows);
  const rows28 = await terminalRows(window, shell);

  for (const [key, value] of [['bar.height', '40'], ['bar.font-size', '16'], ['bar.color', '#ffffff']]) {
    const result = await mindal(dataDir, ['settings', 'set', key!, value!]);
    expect(result.code, result.stderr).toBe(0);
  }
  await expect.poll(async () => (await bar.boundingBox())?.height).toBe(40);
  await expect(first).toHaveCSS('font-size', '16px');
  await expect(first).toHaveCSS('color', 'rgb(255, 255, 255)');
  // The level colours keep theirs.
  await expect(bar.locator('span', { hasText: 'red' })).toHaveCSS('color', 'rgb(241, 76, 76)');
  // The terminal refits to the space left: no room for another row, the last one above the bar,
  // fewer rows than without a bar (the 12px more may still fit the rows of a 28px bar).
  const view = window.locator(`.terminal-view[data-session="${shell}"]`);
  await expect
    .poll(async () => {
      const host = (await view.locator('.terminal-host').boundingBox())!;
      const screen = (await view.locator('.xterm-screen').boundingBox())!;
      const line = (await bar.boundingBox())!;
      const rowHeight = screen.height / (await terminalRows(window, shell));
      const above = host.y + host.height <= line.y + 0.5 && screen.y + screen.height <= line.y + 0.5;
      return above && host.height - screen.height < rowHeight;
    })
    .toBe(true);
  const rows40 = await terminalRows(window, shell);
  expect(rows40).toBeLessThanOrEqual(rows28);
  expect(rows40).toBeLessThan(noBarRows);
  // The comments stay.
  const text = readFileSync(settingsFile, 'utf8');
  expect(text).toContain('# Mindal settings.');
  expect(text).toMatch(/height: 40 +# session bar height/);
  await screenshot(window, 'session-bar-settings');

  // A hand-written wrong value: the message names it, the default is used.
  writeFileSync(settingsFile, text.replace(/height: 40/, 'height: 100'));
  const message = window.locator('.error-bar');
  await expect(message).toBeVisible();
  await expect(message).toHaveText('settings.yaml: bar.height must be a whole number from 20 to 48; 28 is used');
  await expect.poll(async () => (await bar.boundingBox())?.height).toBe(28);
  // The message keeps above the bar.
  const box = await message.boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
  await screenshot(window, 'session-bar-settings-error');
  // Fixing the file hides the message at once, not its own 5 s timer: another wrong value shows a
  // new message (its timer starts after the write), the file is fixed at once, and the message goes
  // in less than 5 s from that write.
  const wrongAt = Date.now();
  writeFileSync(settingsFile, text.replace(/font-size: 16/, 'font-size: 99'));
  await expect(message).toHaveText('settings.yaml: bar.font-size must be a whole number from 9 to 20; 12 is used');
  writeFileSync(settingsFile, text);
  await expect(message).toBeHidden({ timeout: 3_000 });
  expect(Date.now() - wrongAt, 'the message went with its timer, not with the fix').toBeLessThan(5000);
  await expect.poll(async () => (await bar.boundingBox())?.height).toBe(40);
});

/** The bar's content box (inside its padding) and the boxes of its shown spans, in page pixels. */
async function barGeometry(window: LaunchedApp['window']): Promise<{ left: number; right: number; spans: { text: string; spacer: boolean; left: number; right: number }[] }> {
  return window.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('.pane.focused .session-bar')!;
    const box = bar.getBoundingClientRect();
    const style = getComputedStyle(bar);
    const left = box.left + bar.clientLeft + parseFloat(style.paddingLeft);
    const right = box.left + bar.clientLeft + bar.clientWidth - parseFloat(style.paddingRight);
    const spans = [...bar.querySelectorAll('span')]
      .filter((span) => !span.hidden)
      .map((span) => {
        const rect = span.getBoundingClientRect();
        return { text: span.textContent ?? '', spacer: span.classList.contains('bar-spacer'), left: rect.left, right: rect.right };
      });
    return { left, right, spans };
  });
}

/** How far the last shown span ends from the bar's right content edge, in px. */
async function endGap(window: LaunchedApp['window']): Promise<number> {
  const geometry = await barGeometry(window);
  const last = geometry.spans[geometry.spans.length - 1];
  return last ? Math.abs(last.right - geometry.right) : Infinity;
}

test('spacers take the free width: a text pushed to the right end, a middle text centred, following a resize', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = sessionBar(window);

  // text, spacer, text: the second text ends at the bar's right content edge.
  const pushed = [{ type: 'text', text: 'build' }, { type: 'spacer' }, { type: 'text', text: 'ok', color: 'green' }];
  expect(await mindal(dataDir, ['bar', 'set', shell, '--items', JSON.stringify(pushed)])).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toBe('build  ok');
  await expect(bar.locator('.bar-spacer')).toHaveCount(1);
  const endsAtRight = (): Promise<number> => endGap(window);
  await expect.poll(endsAtRight).toBeLessThanOrEqual(2);
  const first = (await barGeometry(window)).spans[0]!;
  expect(Math.abs(first.left - (await barGeometry(window)).left)).toBeLessThanOrEqual(2);
  await screenshot(window, 'session-bar-spacer-right');

  // The layout follows a window resize.
  const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize());
  const wide = (await barGeometry(window)).right;
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setSize(w! - 300, h!), size);
  await expect.poll(async () => (await barGeometry(window)).right).toBeLessThan(wide - 200);
  await expect.poll(endsAtRight).toBeLessThanOrEqual(2);
  await screenshot(window, 'session-bar-spacer-resized');
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setSize(w!, h!), size);
  await expect.poll(async () => (await barGeometry(window)).right).toBeGreaterThan(wide - 2);
  await expect.poll(endsAtRight).toBeLessThanOrEqual(2);

  // Two spacers around a middle text, with the same text at both ends: the middle text is centred.
  const centred = [
    { type: 'text', text: 'edge' },
    { type: 'spacer' },
    { type: 'text', text: 'middle', color: 'blue' },
    { type: 'spacer' },
    { type: 'text', text: 'edge' },
  ];
  expect(await mindal(dataDir, ['bar', 'set', shell, '--items', JSON.stringify(centred)])).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toBe('edge  middle  edge');
  const offCentre = async (): Promise<number> => {
    const geometry = await barGeometry(window);
    const middle = geometry.spans.find((span) => span.text === 'middle')!;
    return Math.abs((middle.left + middle.right) / 2 - (geometry.left + geometry.right) / 2);
  };
  await expect.poll(offCentre).toBeLessThanOrEqual(2);
  await expect.poll(endsAtRight).toBeLessThanOrEqual(2);
  await screenshot(window, 'session-bar-spacer-centred');

  // A bar of spacers and separators alone draws no line.
  await mindal(dataDir, ['bar', 'set', shell, '--items', '[{"type": "spacer"}, {"type": "separator"}]']);
  await expect(bar).toBeHidden();
});

test('the default line sits at the right edge; in a narrow window its spacer shrinks to nothing and the line is cut at the right', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = sessionBar(window);
  const now = Math.floor(Date.now() / 1000);
  const statusLine = {
    model: { display_name: 'Opus' },
    effort: { level: 'xhigh' },
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: now + 2 * 3600 },
      seven_day: { used_percentage: 67, resets_at: now + 3 * 86400 },
    },
  };
  const env = claudeEnv(join(dataDir, 'claude'), { MINDAL_SESSION_ID: shell }, MAX_5X);
  expect(await mindal(dataDir, ['bar', 'report'], env, JSON.stringify(statusLine))).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toMatch(/^Max 5x │ Opus ● xhigh │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% \S+ │ Week ▰▰▰▰▰▰▰▱▱▱ 67% /);
  await expect(bar.locator('.bar-spacer')).toHaveCount(1);
  await expect.poll(() => endGap(window)).toBeLessThanOrEqual(2);
  const wide = await barGeometry(window);
  const plan = wide.spans.find((span) => !span.spacer)!;
  expect(plan.left - wide.left, 'the line is pushed right').toBeGreaterThan(50);
  await screenshot(window, 'session-bar-default-right');

  // The narrowest window: the line no longer fits. The spacer shrinks to nothing, the plan starts
  // at the bar's left content edge, and the line overflows at the right, where the bar cuts it.
  const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize());
  await app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0]!.setSize(600, h), size[1]!);
  const overflows = (): Promise<boolean> => bar.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
  await expect.poll(overflows).toBe(true);
  const firstGap = async (): Promise<number> => {
    const geometry = await barGeometry(window);
    return Math.abs(geometry.spans.find((span) => !span.spacer)!.left - geometry.left);
  };
  await expect.poll(firstGap).toBeLessThanOrEqual(1);
  await expect(bar.locator('.bar-spacer')).toHaveCSS('width', '0px');
  await expect(bar).toHaveCSS('text-overflow', 'ellipsis');
  await expect(bar).toHaveCSS('overflow-x', 'hidden');
  await expect(bar).toHaveCSS('white-space', 'nowrap');
  await screenshot(window, 'session-bar-default-narrow');

  // Wide again: back at the right edge.
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setSize(w!, h!), size);
  await expect.poll(overflows).toBe(false);
  await expect.poll(() => endGap(window)).toBeLessThanOrEqual(2);
});

/** A screenshot clip's pixels (RGBA, device pixels), decoded in the page. */
async function clipPixels(
  window: LaunchedApp['window'],
  clip: { x: number; y: number; width: number; height: number },
): Promise<{ width: number; height: number; data: number[] }> {
  const png = await window.screenshot({ clip });
  return window.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return { width: canvas.width, height: canvas.height, data: [...context.getImageData(0, 0, canvas.width, canvas.height).data] };
  }, png.toString('base64'));
}

type Rgb = [number, number, number];

/** `rgb(r, g, b)` as numbers. */
function parseRgb(css: string): Rgb {
  const parts = css.match(/\d+/g)!.map(Number);
  return [parts[0]!, parts[1]!, parts[2]!];
}

/** Whether a pixel is within `tolerance` of `colour` in every channel. */
function near(data: number[], offset: number, colour: Rgb, tolerance: number): boolean {
  return colour.every((channel, i) => Math.abs(data[offset + i]! - channel) <= tolerance);
}

/**
 * The painted fill of a meter in CSS px: the most pixels near the full `colour` in one row of a
 * clip around the meter (its middle row; the 25 % track and antialiased edges do not count).
 */
async function fillWidth(window: LaunchedApp['window'], meter: ReturnType<LaunchedApp['window']['locator']>, colour: Rgb): Promise<number> {
  const box = (await meter.boundingBox())!;
  const pixels = await clipPixels(window, { x: box.x - 2, y: box.y - 2, width: box.width + 4, height: box.height + 4 });
  const ratio = await window.evaluate(() => devicePixelRatio);
  let most = 0;
  for (let y = 0; y < pixels.height; y++) {
    let count = 0;
    for (let x = 0; x < pixels.width; x++) if (near(pixels.data, (y * pixels.width + x) * 4, colour, 24)) count++;
    most = Math.max(most, count);
  }
  return most / ratio;
}

test('a graphic meter is a track filled to its value, as long as the text meter; bar show and the window text keep ▰▱', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = window.locator('.session-bar:visible');
  const items = [
    { type: 'meter', value: 0.42, width: 10, color: 'yellow', style: 'graphic' },
    { type: 'text', text: ' ' },
    { type: 'meter', value: 0.42, width: 10, color: 'yellow' },
    { type: 'text', text: ' ' },
    { type: 'meter', value: 0, width: 10, color: 'yellow', style: 'graphic' },
    { type: 'text', text: ' ' },
    { type: 'meter', value: 0.01, width: 10, color: 'yellow', style: 'graphic' },
    { type: 'text', text: ' ' },
    { type: 'meter', value: 0.08, width: 10, color: 'yellow', style: 'graphic' },
  ];
  expect(await mindal(dataDir, ['bar', 'set', shell, '--items', JSON.stringify(items)])).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toBe('▰▰▰▰▱▱▱▱▱▱ ▰▰▰▰▱▱▱▱▱▱ ▱▱▱▱▱▱▱▱▱▱ ▰▱▱▱▱▱▱▱▱▱ ▰▱▱▱▱▱▱▱▱▱');
  expect(await mindal(dataDir, ['bar', 'show', shell])).toEqual({ code: 0, stdout: '▰▰▰▰▱▱▱▱▱▱ ▰▰▰▰▱▱▱▱▱▱ ▱▱▱▱▱▱▱▱▱▱ ▰▱▱▱▱▱▱▱▱▱ ▰▱▱▱▱▱▱▱▱▱\n', stderr: '' });
  await window.evaluate(() => document.fonts.ready);
  const meters = bar.locator('.bar-meter');
  const [graphic, text, empty, one, eight] = [0, 1, 2, 3, 4].map((i) => meters.nth(i));
  await expect(graphic!).toHaveAttribute('data-style', 'graphic');
  await expect(text!).toHaveAttribute('data-style', 'text');
  await expect(graphic!).toHaveAttribute('role', 'meter');
  await expect(graphic!).toHaveAttribute('aria-valuenow', '42');
  // As long as the ▰▱ meter of that width.
  const graphicBox = (await graphic!.boundingBox())!;
  const textBox = (await text!.boundingBox())!;
  expect(Math.abs(graphicBox.width - textBox.width)).toBeLessThanOrEqual(1);
  // The line keeps its height.
  expect((await bar.boundingBox())!.height).toBe(28);
  // The fill is the value's part of the track, in the level colour.
  const yellow = parseRgb(await graphic!.evaluate((element) => getComputedStyle(element).color));
  expect(yellow).toEqual([233, 162, 59]);
  const fill = await fillWidth(window, graphic!, yellow);
  // Up to 2 px off: at a device pixel ratio of 1 (Linux CI) each end of the fill can sit on a
  // fractional pixel, whose antialiased colour is not counted.
  expect(Math.abs(fill - 0.42 * graphicBox.width), `fill ${fill} of ${graphicBox.width}`).toBeLessThanOrEqual(2);
  expect(await fillWidth(window, empty!, yellow)).toBe(0);
  const oneFill = await fillWidth(window, one!, yellow);
  const eightFill = await fillWidth(window, eight!, yellow);
  // The 2 px sliver: at a device pixel ratio of 1 (Linux CI) on a fractional x its ends are
  // antialiased and not counted, so only 1 whole pixel may show.
  const ratio = await window.evaluate(() => devicePixelRatio);
  expect(oneFill).toBeGreaterThanOrEqual(ratio >= 2 ? 2 : 1);
  expect(oneFill).toBeLessThan(eightFill);
  await screenshot(window, 'session-bar-graphic-meters');
});

test('the default line with meter style: graphic in a narrow window is cut at the … with the meter hidden whole', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const bar = window.locator('.session-bar:visible');
  // A Windows checkout may give the file CRLF line ends.
  const template = readFileSync(join(__dirname, '..', '..', 'src', 'core', 'bar-default.txt'), 'utf8').replace(/\r\n/g, '\n');
  expect(template).toContain('\nmeter style: text\n');
  writeFileSync(join(dataDir, 'bar.txt'), template.replace('\nmeter style: text\n', '\nmeter style: graphic\n'));
  const now = Math.floor(Date.now() / 1000);
  const statusLine = {
    model: { display_name: 'Opus' },
    effort: { level: 'xhigh' },
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: now + 2 * 3600 },
      seven_day: { used_percentage: 67, resets_at: now + 3 * 86400 },
    },
  };
  const env = claudeEnv(join(dataDir, 'claude'), { MINDAL_SESSION_ID: shell }, MAX_5X);
  expect(await mindal(dataDir, ['bar', 'report'], env, JSON.stringify(statusLine))).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => barText(window)).toMatch(/^Max 5x │ Opus ● xhigh │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% \S+ │ Week ▰▰▰▰▰▰▰▱▱▱ 67% /);
  const meters = bar.locator('.bar-meter[data-style="graphic"]:not([hidden])');
  await expect(meters).toHaveCount(2);

  // The narrowest window, then one a little wider whose bar ends in the middle of the first meter
  // that does not fit there (the spacer stays at 0, so the meters do not move).
  const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize());
  await app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0]!.setSize(600, h), size[1]!);
  await expect(bar.locator('.bar-spacer')).toHaveCSS('width', '0px');
  const narrow = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize()[0]!);
  const right = (await barGeometry(window)).right;
  const boxes = await Promise.all((await meters.all()).map(async (element) => (await element.boundingBox())!));
  const index = boxes.findIndex((candidate) => candidate.x + candidate.width / 2 > right + 1);
  expect(index, 'a meter that does not fit').toBeGreaterThanOrEqual(0);
  const meter = meters.nth(index);
  const box = boxes[index]!;
  const middle = box.x + box.width / 2;
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setSize(w!, h!), [Math.round(narrow + middle - right), size[1]!]);
  await expect.poll(async () => Math.abs((await barGeometry(window)).right - middle)).toBeLessThanOrEqual(1);
  await expect(bar.locator('.bar-spacer')).toHaveCSS('width', '0px');
  expect((await meter.boundingBox())!.x, 'the meter has not moved').toBeCloseTo(box.x, 0);

  // Between the meter's start and the bar's content edge: the … is painted (its dots sit on the
  // baseline, below the meter's box, where no meter pixel can be), and nothing of the meter is on
  // its middle row.
  const background = parseRgb(await bar.evaluate((element) => getComputedStyle(element).backgroundColor));
  const barBox = (await bar.boundingBox())!;
  const region = { x: Math.floor(box.x), y: barBox.y + 1, width: Math.floor(middle) - Math.floor(box.x), height: barBox.height - 1 };
  const pixels = await clipPixels(window, region);
  const ratio = await window.evaluate(() => devicePixelRatio);
  const painted = (y: number): number => {
    let count = 0;
    for (let x = 0; x < pixels.width; x++) if (!near(pixels.data, (y * pixels.width + x) * 4, background, 12)) count++;
    return count;
  };
  const belowMeter = Math.ceil((box.y + box.height - region.y) * ratio) + 1;
  let ellipsis = 0;
  for (let y = belowMeter; y < pixels.height; y++) ellipsis += painted(y);
  expect(ellipsis, 'the … is painted').toBeGreaterThan(0);
  const meterRow = Math.round((box.y + box.height / 2 - region.y) * ratio);
  await screenshot(window, 'session-bar-graphic-narrow');
  expect(painted(meterRow), 'no meter pixels past the …').toBe(0);
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setSize(w!, h!), size);
});
