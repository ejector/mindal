// The session bar: Claude Code's status line (`mindal bar report`) draws a line under the
// selected session's terminal: a Max subscription's limits in one session, an API key's cost in
// another. Switching sessions switches the line; a session without a bar has none and its
// terminal takes the height; the countdown ticks; meters are coloured by the part left; the
// SessionEnd hook (`status set idle --hook`) takes the line away. Every `bar report` and hook
// run gets `claudeEnv()`: a temp Claude config and home, no API key unless the test sets one.
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import { launchApp, mindal, mindalJson, readySelectedSession, screenshot, sessionRow, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

interface BarDebug {
  bar(): string;
  terminalSize(session: string): { cols: number; rows: number } | null;
}

const MAX_5X = { oauthAccount: { organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x', hasExtraUsageEnabled: false } };

/** The line's text as the window shows it ('' when hidden). */
function barText(window: Page): Promise<string> {
  return window.evaluate(() => (window as unknown as { mindalDebug: BarDebug }).mindalDebug.bar());
}

/** The rows of a session's terminal in the window. */
async function rows(window: Page, session: string): Promise<number> {
  const size = await window.evaluate((id) => (window as unknown as { mindalDebug: BarDebug }).mindalDebug.terminalSize(id), session);
  return size?.rows ?? 0;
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
  const shellRows = await rows(window, shell);
  const shellName = (await mindalJson<Session[]>(dataDir, ['session', 'list'])).find((s) => s.id === shell)!.name;
  expect(shellRows).toBeGreaterThan(0);

  const max = await newSession(dataDir, 'max');
  const api = await newSession(dataDir, 'api');
  // Max 5x: 80 % of the 5-hour limit used (yellow), resetting in 10 minutes; 95 % of the week (red).
  const now = Math.floor(Date.now() / 1000);
  const maxLine = {
    model: { display_name: 'Opus' },
    cost: { total_cost_usd: 4.2 },
    rate_limits: {
      five_hour: { used_percentage: 80, resets_at: now + 10 * 60 + 30 },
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
  await expect.poll(() => barText(window)).toMatch(/^Max 5x │ 5h ▰▱▱▱▱▱ 10m \d+s │ Week ▰▱▱▱▱▱ 3d 4h$/);
  // Meters by the part left: 20 % of the 5-hour limit is yellow, 5 % of the week red.
  const meters = bar.locator('.bar-meter');
  await expect(meters).toHaveCount(2);
  await expect(meters.nth(0)).toHaveAttribute('data-color', 'yellow');
  await expect(meters.nth(0)).toHaveCSS('color', 'rgb(233, 162, 59)');
  await expect(meters.nth(0)).toHaveAttribute('title', /^5-hour limit: 20% left, resets /);
  await expect(meters.nth(1)).toHaveAttribute('data-color', 'red');
  await expect(meters.nth(1)).toHaveCSS('color', 'rgb(241, 76, 76)');
  // One line, left-aligned, under the terminal; the terminal gives up the height.
  const area = await window.locator('#terminal-area').boundingBox();
  const line = await bar.boundingBox();
  const first = await bar.locator('span').first().boundingBox();
  expect(area && line && first).toBeTruthy();
  expect(line!.y).toBeGreaterThanOrEqual(area!.y + area!.height - 1);
  expect(line!.height).toBeLessThan(30);
  expect(first!.x - line!.x).toBeLessThan(20);
  await expect.poll(() => rows(window, max.id)).toBeLessThan(shellRows);
  await screenshot(window, 'session-bar-max');

  // The countdown ticks every second.
  const countdown = bar.locator('.bar-countdown').first();
  const before = await countdown.textContent();
  expect(before).toMatch(/^10m \d+s$/);
  await expect.poll(() => countdown.textContent(), { timeout: 3000 }).not.toBe(before);

  await sessionRow(window, 'api').click();
  await expect.poll(() => barText(window)).toBe('API │ $1.84');
  await expect(bar.locator('.bar-meter')).toHaveCount(0);
  await screenshot(window, 'session-bar-api');

  // Back to the session without a bar: no line, its terminal keeps the full height.
  await sessionRow(window, shellName).click();
  await expect(bar).toBeHidden();
  expect(await barText(window)).toBe('');
  expect(await rows(window, shell)).toBe(shellRows);
  await screenshot(window, 'session-bar-none');

  // Claude ends in the Max session (its SessionEnd hook): the line goes, the terminal grows back.
  await sessionRow(window, 'max').click();
  await expect(bar).toBeVisible();
  const withBar = await rows(window, max.id);
  const hook = await mindal(dataDir, ['status', 'set', max.id, 'idle', '--hook'], maxEnv);
  expect(hook).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect(bar).toBeHidden();
  await expect.poll(() => rows(window, max.id)).toBeGreaterThan(withBar);
  await expect(window.locator('body')).not.toHaveClass(/has-session-bar/);
});
