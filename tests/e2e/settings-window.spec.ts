// The settings window: its own OS window that main keeps one of, showing the settings page,
// whose requests main answers as it answers the main window's.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp, mindal, mindalJson, readySelectedSession, screenshot, terminalLook, terminalText, type LaunchedApp } from './helpers';

const mac = process.platform === 'darwin';
/** Cmd+, on macOS, Ctrl+, elsewhere. */
const SETTINGS_KEY = mac ? 'Meta+Comma' : 'Control+Comma';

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

/**
 * Writes `settings.yaml` by hand. The page follows it through the watcher's `settings.changed`
 * (window focus re-reads the Model, which only the watcher updates), so tests poll for it.
 */
async function writeSettingsFile(file: string, text: string): Promise<void> {
  writeFileSync(file, text);
}

/** How many settings windows main has open. */
function settingsWindowCount(launch: LaunchedApp): Promise<number> {
  return launch.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.getTitle() === 'Settings').length);
}

/** Whether the settings window has the focus (undefined when there is none). */
function settingsFocused(app: ElectronApplication): Promise<boolean | undefined> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')?.isFocused());
}

/** Gives the main window the focus. */
async function focusMainWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    // macOS: an app that is not active gets no window focus.
    electronApp.focus({ steal: true });
    BrowserWindow.getAllWindows().find((w) => w.getTitle() !== 'Settings')?.focus();
  });
  await expect.poll(() => settingsFocused(app)).toBe(false);
}

/** Every comment of `text` (from ` #` to the end of its line). */
function comments(text: string): string[] {
  return text.split('\n').flatMap((line) => line.match(/(?:^|\s)(#.*)$/)?.[1] ?? []);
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
  await expect.poll(() => settingsFocused(app)).toBe(true);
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
  const writeFile = (text: string): Promise<void> => writeSettingsFile(file, text);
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

test('Cmd/Ctrl+, and Settings… open one settings window and bring it forward; Cmd+W closes it on macOS', async () => {
  launched = await launchApp();
  const { app, window } = launched;
  await readySelectedSession(launched);
  // The key in the main window (its terminal has the focus).
  await window.keyboard.press(SETTINGS_KEY);
  const page = await settingsPage(launched);
  await expect.poll(() => settingsFocused(app)).toBe(true);

  // Again, with the main window in front: the same window comes forward.
  await focusMainWindow(app);
  await window.keyboard.press(SETTINGS_KEY);
  await expect.poll(() => settingsFocused(app)).toBe(true);
  expect(await settingsWindowCount(launched)).toBe(1);

  // The menu item (clicked from main by its id) does the same.
  await focusMainWindow(app);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('settings.open')?.click());
  await expect.poll(() => settingsFocused(app)).toBe(true);
  expect(await settingsWindowCount(launched)).toBe(1);

  // The key in the settings window: it is open already, so the page takes the key and does
  // nothing with it (a capture listener added after the page's sees it prevented).
  await page.evaluate(() => {
    const rec = globalThis as unknown as { settingsKeys: boolean[] };
    rec.settingsKeys = [];
    globalThis.addEventListener(
      'keydown',
      (event) => {
        if (event.key === ',') rec.settingsKeys.push(event.defaultPrevented);
      },
      true,
    );
  });
  await page.keyboard.press(SETTINGS_KEY);
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { settingsKeys: boolean[] }).settingsKeys)).toEqual([true]);
  expect(await settingsWindowCount(launched)).toBe(1);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);

  if (mac) {
    // Cmd+W closes the settings window, not a session. The window closes before the key is
    // released, so the press itself fails ("Target page… has been closed").
    const dataDir = launched.dataDir;
    const sessions = (await mindalJson<unknown[]>(dataDir, ['session', 'list'])).length;
    // The menu commands main sends to the main window from here on (`mindal:command`).
    await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows().find((w) => w.getTitle() !== 'Settings')!.webContents;
      const sent: unknown[] = [];
      (globalThis as unknown as { sentCommands: unknown[] }).sentCommands = sent;
      const send = contents.send.bind(contents);
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'mindal:command') sent.push(args[0]);
        send(channel, ...args);
      };
    });
    await page.keyboard.press('Meta+W').catch((error: unknown) => {
      if (!String(error).includes('has been closed')) throw error;
    });
    await expect.poll(() => settingsWindowCount(launched!)).toBe(0);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    // No Close Session went to the main window (a menu command is sent before the window it
    // closes is gone), and no session closed.
    expect(await app.evaluate(() => (globalThis as unknown as { sentCommands: unknown[] }).sentCommands)).toEqual([]);
    expect((await mindalJson<unknown[]>(dataDir, ['session', 'list'])).length).toBe(sessions);
  }
});

test('font size and theme set in the window change the terminal, settings.yaml keeps its comments, and mindal settings set shows in the window', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const file = join(dataDir, 'settings.yaml');
  const session = await readySelectedSession(launched);
  expect(await terminalLook(window, session)).toMatchObject({ fontSize: 13, background: '#1e1e1e' });
  const before = readFileSync(file, 'utf8');
  await openSettings(window);
  const page = await settingsPage(launched);
  await expect(page.locator('#field-terminal-font-size')).toHaveValue('13');

  await page.locator('#field-terminal-font-size').fill('16');
  await page.locator('#field-terminal-font-size').press('Enter');
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontSize: 16 });
  await page.locator('#field-terminal-theme').selectOption('light');
  await expect.poll(() => terminalLook(window, session)).toMatchObject({ background: '#ffffff' });

  const after = readFileSync(file, 'utf8');
  expect(after).toMatch(/^ {2}font-size: 16 .*# terminal text/m);
  expect(after).toMatch(/^ {2}theme: "?light"? .*# dark, light/m);
  // Every comment of the default file is still there.
  expect(comments(after)).toEqual(comments(before));
  await screenshot(window, 'settings-window-light-terminal');

  // `mindal settings set` while the window is open: its field shows the new value.
  const set = await mindal(dataDir, ['settings', 'set', 'bar.height', '30']);
  expect(set, set.stderr).toMatchObject({ code: 0 });
  await expect(page.locator('#field-bar-height')).toHaveValue('30');
  await screenshot(page, 'settings-window-changed');
});

test('the file\'s problems show under their fields and are fixed from them; a wrong typed value is refused', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const file = join(dataDir, 'settings.yaml');
  const defaults = readFileSync(file, 'utf8');
  await openSettings(window);
  const page = await settingsPage(launched);
  const errorOf = (key: string) => page.locator(`.field[data-key="${key}"] .field-error`);
  const writeFile = (text: string): Promise<void> => writeSettingsFile(file, text);

  // A wrong colour and a text size out of range: each error under its field, the defaults shown.
  const broken = defaults.replace('"#d4d4d4"', 'red').replace(/^( {2}font-size: )12\b/m, '$199');
  expect(broken).toContain('color: red');
  expect(broken).toContain('font-size: 99');
  await writeFile(broken);
  await expect(errorOf('bar.color')).toContainText('bar.color must be');
  await expect(errorOf('bar.font-size')).toContainText('bar.font-size must be');
  await expect(page.locator('.field[data-key="bar.color"]')).toHaveClass(/invalid/);
  await expect(page.locator('#field-bar-color')).toHaveValue('#d4d4d4');
  await expect(page.locator('#field-bar-font-size')).toHaveValue('12');
  await expect(page.locator('#settings-problems li')).toHaveCount(0);
  await page.locator('.field[data-key="bar.color"]').scrollIntoViewIfNeeded();
  await screenshot(page, 'settings-window-problems');

  // Choosing a colour in the picker fixes the colour.
  await page.locator('.field[data-key="bar.color"] input[type="color"]').fill('#336699');
  await expect.poll(() => readFileSync(file, 'utf8')).toMatch(/^ {2}color: "#336699"/m);
  await expect(errorOf('bar.color')).toHaveText('');
  await expect(page.locator('#field-bar-color')).toHaveValue('#336699');

  // Enter on the default shown writes it, which fixes the text size.
  await page.locator('#field-bar-font-size').press('Enter');
  await expect.poll(() => readFileSync(file, 'utf8')).toMatch(/^ {2}font-size: 12 /m);
  await expect(errorOf('bar.font-size')).toHaveText('');

  // A height out of range typed: refused with the reason, the typed text kept, the file left.
  const good = readFileSync(file, 'utf8');
  await page.locator('#field-bar-height').fill('99');
  await page.locator('#field-bar-height').press('Enter');
  await expect(errorOf('bar.height')).toHaveText('bar.height must be a whole number from 20 to 48: 99');
  await expect(page.locator('#field-bar-height')).toHaveValue('99');
  expect(readFileSync(file, 'utf8')).toBe(good);
  await page.locator('.field[data-key="bar.height"]').scrollIntoViewIfNeeded();
  await screenshot(page, 'settings-window-refused');
  // Corrected, it is written and the reason goes.
  await page.locator('#field-bar-height').fill('32');
  await page.locator('#field-bar-height').press('Enter');
  await expect.poll(() => readFileSync(file, 'utf8')).toMatch(/^ {2}height: 32 /m);
  await expect(errorOf('bar.height')).toHaveText('');
});

test("mistakes in commands show in the window's message and at the top of the settings window, whose edits leave the list as it is", async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const file = join(dataDir, 'settings.yaml');
  await openSettings(window);
  const page = await settingsPage(launched);
  const text = ['commands:   # mine', '  -  name:  Git    # log', '     run:   git log', '     key: G', '  - {run: htop}', '  # the end', '', ''].join('\n');
  await writeSettingsFile(file, text);
  const problems = [
    `settings.yaml: command "Git": G needs ${mac ? 'Cmd, Ctrl or Alt' : 'Ctrl or Alt'}; the command has no key`,
    'settings.yaml: commands[2]: no name; it is left out',
  ];
  // The message first: it goes after some seconds.
  await expect(window.locator('.error-bar')).toHaveText(problems.join('\n'));
  await screenshot(window, 'commands-problems');
  await expect(page.locator('#settings-problems li')).toHaveText(problems);
  await screenshot(page, 'settings-window-commands');

  // The section is not in the file yet: it is added, and nothing else changes.
  await page.locator('#field-bar-height').fill('32');
  await page.locator('#field-bar-height').press('Enter');
  await expect.poll(() => readFileSync(file, 'utf8')).toBe(`${text}bar:\n  height: 32\n`);

  await writeSettingsFile(file, text.replace('key: G', 'key: Ctrl+G').replace('{run: htop}', '{name: Top, run: htop}'));
  await expect(page.locator('#settings-problems li')).toHaveCount(0);
});

test('text pasted in the settings window lands in its field, not in the terminal', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const session = await readySelectedSession(launched);
  const saved = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await openSettings(window);
    const page = await settingsPage(launched);
    await expect.poll(() => settingsFocused(app)).toBe(true);
    const font = page.locator('#field-terminal-font-family');
    await font.fill('');
    await app.evaluate(({ clipboard }) => clipboard.writeText('Pasted Mono, monospace'));
    if (mac) {
      // Paste is a role on the focused window's contents; `MenuItem.click()` runs no role on
      // macOS, so the role's action runs from main.
      await app.evaluate(({ BrowserWindow }) => {
        const focused = BrowserWindow.getFocusedWindow();
        if (focused?.getTitle() !== 'Settings') throw new Error(`the focused window is ${focused?.getTitle() ?? 'none'}`);
        focused.webContents.paste();
      });
    } else {
      // The settings window has no menu: Chromium's own editing key pastes.
      await font.press('Control+V');
    }
    await expect(font).toHaveValue('Pasted Mono, monospace');
    await font.press('Enter');
    await expect.poll(() => terminalLook(window, session)).toMatchObject({ fontFamily: 'Pasted Mono, monospace' });
    expect(readFileSync(join(dataDir, 'settings.yaml'), 'utf8')).toContain('font-family: "Pasted Mono, monospace"');
    expect(await terminalText(window, session)).not.toContain('Pasted Mono');
  } finally {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  }
});

test('Open settings.yaml opens the file, or shows it in its folder with the reason', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const file = join(dataDir, 'settings.yaml');
  // Nothing opens: main records the paths instead.
  await app.evaluate(({ shell }) => {
    const rec = globalThis as unknown as { opened: string[]; shown: string[]; openError: string };
    rec.opened = [];
    rec.shown = [];
    rec.openError = '';
    shell.openPath = (path: string) => {
      rec.opened.push(path);
      return Promise.resolve(rec.openError);
    };
    shell.showItemInFolder = (path: string) => void rec.shown.push(path);
  });
  const recorded = () =>
    app.evaluate(() => {
      const rec = globalThis as unknown as { opened: string[]; shown: string[] };
      return { opened: rec.opened, shown: rec.shown };
    });
  await openSettings(window);
  const page = await settingsPage(launched);
  await page.locator('#settings-open').click();
  await expect.poll(recorded).toEqual({ opened: [file], shown: [] });
  await expect(page.locator('#settings-open-error')).toHaveText('');

  // No app opens `.yaml`: the file is shown in its folder, and the window says why.
  await app.evaluate(() => ((globalThis as unknown as { openError: string }).openError = 'No application knows how to open the file'));
  await page.locator('#settings-open').click();
  await expect.poll(recorded).toEqual({ opened: [file, file], shown: [file] });
  await expect(page.locator('#settings-open-error')).toContainText('No application knows how to open the file');
  await screenshot(page, 'settings-window-open-failed');
});
