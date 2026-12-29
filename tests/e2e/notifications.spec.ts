// Notifications and the badge: a session not looked at that becomes blocked (or done, when
// listed) raises one system notification, its click shows the window and selects the session, and
// the badge counts the blocked and done sessions. `launchApp()` sets `MINDAL_TEST_NOTIFICATIONS=1`:
// main records the notifications (`globalThis.mindalTestNotifications`) instead of showing them,
// `globalThis.mindalTestClicks[i]()` runs a notification's click handler, and the badge's number
// is in `globalThis.mindalTestBadge`.
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { launchApp, mindal, mindalJson, readySelectedSession, screenshot, selectedSession, sessionRow, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

interface RecordedNotice {
  session: string;
  title: string;
  body: string;
  silent: boolean;
}

/** The notifications main recorded. */
const notifications = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { mindalTestNotifications?: RecordedNotice[] }).mindalTestNotifications ?? []);

/** The badge's number (0 before it was ever set). */
const badge = (app: ElectronApplication) => app.evaluate(() => (globalThis as { mindalTestBadge?: number }).mindalTestBadge ?? 0);

/** Clicks the `index`th notification as the system would. */
const click = (app: ElectronApplication, index: number) =>
  app.evaluate((_electron, i) => (globalThis as { mindalTestClicks?: (() => void)[] }).mindalTestClicks?.[i]?.(), index);

const isVisible = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible());

async function settingsSet(dataDir: string, key: string, value: string): Promise<void> {
  const result = await mindal(dataDir, ['settings', 'set', key, value]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
}

async function statusSet(dataDir: string, session: string, state: string): Promise<void> {
  const result = await mindal(dataDir, ['status', 'set', session, state]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
}

test('notifies blocked once, not done, counts the badge; a click selects the session', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const agent = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'agent']);
  const build = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'build']);
  await expect(sessionRow(window, 'build')).toBeVisible();
  await sessionRow(window, 'shell').click();
  expect(await selectedSession(window)).toBe(shell);

  // Off by default: no notification, no badge.
  await statusSet(dataDir, agent.id, 'blocked');
  await expect(sessionRow(window, 'agent').locator('.status')).toHaveAttribute('data-state', 'blocked');
  expect(await notifications(app)).toEqual([]);
  expect(await badge(app)).toBe(0);

  // The core applies a settings change when it sees the file change: the badge says when.
  await settingsSet(dataDir, 'notifications.statuses', 'blocked');
  await expect.poll(() => badge(app)).toBe(1);
  // A session that already was blocked raises nothing; becoming blocked raises one notification,
  // also when the status is reported again.
  expect(await notifications(app)).toEqual([]);
  await statusSet(dataDir, agent.id, 'idle');
  await statusSet(dataDir, agent.id, 'blocked');
  await statusSet(dataDir, agent.id, 'blocked');
  await expect.poll(() => notifications(app)).toEqual([{ session: agent.id, title: 'default / agent', body: 'Waiting for you', silent: true }]);
  // Done is not listed: no notification, but the badge counts it.
  await statusSet(dataDir, build.id, 'done');
  await expect.poll(() => badge(app)).toBe(2);
  expect(await notifications(app)).toHaveLength(1);
  await screenshot(window, 'notifications-badge');

  // The click shows the hidden window and selects the session.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide());
  await expect.poll(() => isVisible(app)).toBe(false);
  await click(app, 0);
  await expect.poll(() => isVisible(app)).toBe(true);
  await expect.poll(() => selectedSession(window)).toBe(agent.id);
  await expect(sessionRow(window, 'agent')).toHaveClass(/selected/);
  await screenshot(window, 'notifications-clicked');

  // Sessions no longer blocked or done leave the badge (here through an agent's status: the
  // window marks the selected one seen when it has the focus, which tests cannot count on).
  await statusSet(dataDir, build.id, 'idle');
  await statusSet(dataDir, agent.id, 'working');
  await expect.poll(() => badge(app)).toBe(0);
  await statusSet(dataDir, build.id, 'blocked');
  await expect.poll(() => badge(app)).toBe(1);
  expect(await notifications(app)).toHaveLength(2);

  // Notifications off: no badge. With sound and done listed, a done session notifies with sound.
  // (Not the selected one in a hidden window: Playwright keeps the page focused, so the window
  // would mark it seen at once.)
  await settingsSet(dataDir, 'notifications.statuses', '');
  await expect.poll(() => badge(app)).toBe(0);
  await settingsSet(dataDir, 'notifications.sound', 'true');
  await settingsSet(dataDir, 'notifications.statuses', 'blocked,done');
  await expect.poll(() => badge(app)).toBe(1);
  await statusSet(dataDir, shell, 'done');
  await expect.poll(async () => (await notifications(app)).slice(2)).toEqual([{ session: shell, title: 'default / shell', body: 'Done', silent: false }]);
  await expect.poll(() => badge(app)).toBe(2);
});

test('the session shown in the focused window raises no notification, also after a reload', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const agent = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'agent']);
  await expect(sessionRow(window, 'agent')).toBeVisible();
  await sessionRow(window, 'shell').click();
  expect(await selectedSession(window)).toBe(shell);
  await settingsSet(dataDir, 'notifications.statuses', 'blocked,done');
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    if (process.platform === 'darwin') electronApp.focus({ steal: true });
    BrowserWindow.getAllWindows()[0]!.focus();
  });
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFocused())).toBe(true);

  // The page reports what it shows: the selected session's status raises nothing, another
  // session's (set after it, so main has handled both) raises one notification. Another status
  // each round: the same one again within a second raises none.
  const check = async (round: number, state: 'blocked' | 'done'): Promise<void> => {
    await statusSet(dataDir, shell, 'working');
    await statusSet(dataDir, agent.id, 'working');
    await statusSet(dataDir, shell, state);
    await statusSet(dataDir, agent.id, state);
    await expect.poll(async () => (await notifications(app)).map((n) => n.session)).toEqual(Array<string>(round).fill(agent.id));
  };
  await check(1, 'blocked');
  // A reloaded page reports again (its report may reach main before `did-finish-load`).
  await window.reload();
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await check(2, 'done');
});
