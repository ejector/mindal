// The settings window: its own OS window that main keeps one of, showing the settings page,
// whose requests main answers as it answers the main window's.
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { launchApp, screenshot, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** The settings window's page, once it is open. */
async function settingsPage(launch: LaunchedApp): Promise<Page> {
  await expect.poll(() => launch.app.windows().filter((page) => page.url().endsWith('/settings.html')).length).toBe(1);
  const page = launch.app.windows().find((p) => p.url().endsWith('/settings.html'))!;
  await page.waitForLoadState('domcontentloaded');
  return page;
}

/** `app.openSettings` from the main window's page. */
async function openSettings(window: Page): Promise<void> {
  await window.evaluate(() => (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.openSettings'));
}

/** How many settings windows main has open. */
function settingsWindowCount(launch: LaunchedApp): Promise<number> {
  return launch.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.getTitle() === 'Settings').length);
}

test('app.openSettings opens one settings window, whose page main answers', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  await openSettings(window);
  const page = await settingsPage(launched);
  // The page's request (`app.settings`) is answered: it shows the file's path.
  await expect(page.locator('#settings')).toHaveText(join(dataDir, 'settings.yaml'));
  expect(await settingsWindowCount(launched)).toBe(1);

  // A second open brings the same window forward.
  await openSettings(window);
  await expect.poll(() => launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')?.isVisible())).toBe(true);
  expect(await settingsWindowCount(launched)).toBe(1);
  await screenshot(page, 'settings-window-placeholder');

  // Closed, it is gone (not hidden); the next open makes a new one.
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')?.close());
  await expect.poll(() => settingsWindowCount(launched!)).toBe(0);
  await openSettings(window);
  await expect.poll(() => settingsWindowCount(launched!)).toBe(1);
});
