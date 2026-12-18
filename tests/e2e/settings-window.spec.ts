// The settings window: its own OS window that main keeps one of, showing the settings page,
// whose requests main answers as it answers the main window's.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { launchApp, mindalJson, screenshot, type LaunchedApp } from './helpers';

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
  await expect(page.locator('#settings-path')).toHaveText(join(dataDir, 'settings.yaml'));
  expect(await settingsWindowCount(launched)).toBe(1);

  // A second open brings the same window forward: a minimized one comes back, with the focus.
  const settingsState = () =>
    launched!.app.evaluate(({ BrowserWindow }) => {
      const settings = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings');
      return settings && { visible: settings.isVisible(), minimized: settings.isMinimized(), focused: settings.isFocused() };
    });
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')?.minimize());
  await expect.poll(async () => (await settingsState())?.minimized).toBe(true);
  await openSettings(window);
  await expect.poll(settingsState).toEqual({ visible: true, minimized: false, focused: true });
  expect(await settingsWindowCount(launched)).toBe(1);
  await screenshot(page, 'settings-window-open');

  // Closed, it is gone (not hidden); the next open makes a new one.
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')?.close());
  await expect.poll(() => settingsWindowCount(launched!)).toBe(0);
  await openSettings(window);
  await expect.poll(() => settingsWindowCount(launched!)).toBe(1);
});

test('a menu command from the focused settings window brings the hidden main window forward', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  await openSettings(window);
  await settingsPage(launched);
  // The main window closed to the tray (hidden), the settings window in front.
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows();
    all.find((w) => w.getTitle() !== 'Settings')?.hide();
    // macOS: hiding the focused window can leave the app inactive; take the focus back for it.
    electronApp.focus({ steal: true });
    all.find((w) => w.getTitle() === 'Settings')?.focus();
  });
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')?.isFocused())).toBe(true);
  // New Session (⌘T) from the app menu.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('session.new')?.click());
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() !== 'Settings')?.isVisible())).toBe(true);
  await expect.poll(async () => (await mindalJson<unknown[]>(dataDir, ['session', 'list'])).length).toBe(2);
});

test('a value refused because settings.yaml did not parse recovers once the file is fixed', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const file = join(dataDir, 'settings.yaml');
  const good = 'bar:\n  height: 28\n';
  await openSettings(window);
  const page = await settingsPage(launched);
  const height = page.locator('#field-bar-height');
  const error = page.locator('.field[data-key="bar.height"] .field-error');
  const problems = page.locator('#settings-problems li');
  /** Writes the file and refreshes the page as window focus does (the watcher may come later). */
  const writeFile = async (text: string): Promise<void> => {
    writeFileSync(file, text);
    await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  };
  await writeFile(good);
  await expect(height).toHaveValue('28');

  // Broken: a typed value is refused, the file is left.
  await writeFile('bar:\n  x: [\n');
  await expect(problems).not.toHaveCount(0);
  await height.fill('33');
  await height.press('Enter');
  await expect(error).toContainText('settings.yaml does not parse');
  expect(readFileSync(file, 'utf8')).toBe('bar:\n  x: [\n');

  // Fixed while the field keeps the focus: the error goes, the text stays, Enter writes it.
  await writeFile(good);
  await expect(problems).toHaveCount(0);
  await expect(error).toHaveText('');
  await expect(height).toHaveValue('33');
  await height.press('Enter');
  await expect.poll(() => readFileSync(file, 'utf8')).toContain('height: 33');
  await expect(height).toHaveValue('33');

  // Broken again and refused; the field left (a click on a heading): once fixed, it shows the file's value.
  await writeFile('bar:\n  x: [\n');
  await expect(problems).not.toHaveCount(0);
  await height.fill('34');
  await height.press('Enter');
  await expect(error).toContainText('settings.yaml does not parse');
  await page.locator('.settings-group-title').first().click();
  await expect(height).toHaveValue('34');
  await writeFile('bar:\n  height: 30\n');
  await expect(problems).toHaveCount(0);
  await expect(height).toHaveValue('30');
  await expect(error).toHaveText('');
  expect(readFileSync(file, 'utf8')).toBe('bar:\n  height: 30\n');
  await screenshot(page, 'settings-window-parse-recovered');
});
