// The session bar: Claude Code's status line (`mindal bar report`) draws a line under the
// selected session's terminal: a Max subscription's limits in one session, an API key's cost in
// another. Switching sessions switches the line; a session without a bar has none and its
// terminal takes the height; the reset times show by the clock; meters are coloured by the part
// used; items drawn with `bar set` switch at their from/until and take hex colours; the
// SessionEnd hook (`status set idle --hook`) takes the line away. Every `bar report` and hook
// run gets `claudeEnv()`: a temp Claude config and home, no API key unless the test sets one.
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import { barText, launchApp, mindal, mindalJson, readySelectedSession, screenshot, sessionRow, terminalRows, type LaunchedApp } from './helpers';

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
  const bar = window.locator('#session-bar');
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
  await expect.poll(() => barText(window)).toBe(`Max 5x │ 5h ▰▰▰▰▰▰▰▰▱▱ 80% ${fiveHourAt} │ Week ▰▰▰▰▰▰▰▰▰▰ 95% ${weekAt}`);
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
  // One line, left-aligned, under the terminal; the terminal gives up the height.
  const area = await window.locator('#terminal-area').boundingBox();
  const line = await bar.boundingBox();
  const first = await bar.locator('span').first().boundingBox();
  expect(area && line && first).toBeTruthy();
  expect(line!.y).toBeGreaterThanOrEqual(area!.y + area!.height - 1);
  expect(line!.height).toBeLessThan(30);
  expect(first!.x - line!.x).toBeLessThan(20);
  await expect.poll(() => terminalRows(window, max.id)).toBeLessThan(shellRows);
  await screenshot(window, 'session-bar-max');

  await sessionRow(window, 'api').click();
  await expect.poll(() => barText(window)).toBe('API │ $1.84');
  await expect(bar.locator('.bar-meter')).toHaveCount(0);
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
  const bar = window.locator('#session-bar');
  const now = Math.floor(Date.now() / 1000);
  // Far enough ahead for bar set, the checks and the screenshot before the switch on a slow runner.
  const switchAt = now + 20;
  const at = now + 2 * 3600;
  const date = new Date(at * 1000);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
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
