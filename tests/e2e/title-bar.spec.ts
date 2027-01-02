// The title bar the page draws: the window frame per OS (Electron's window buttons over the bar
// off macOS, centred traffic lights on macOS, no native menu bar), the title following the
// selection, renames and closes, the drag regions, a narrow window, the notice bar below it; the
// Split Session button (a click splits the selected session, its tooltip, disabled with no
// session); the page menu (on macOS through `MINDAL_TEST_PAGE_MENU=1`) and, off macOS, the native
// menu's accelerators with its menu bar hidden.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { pageMenu, type MenuLike } from '../../src/main/menu';
import { titleBarOptions } from '../../src/main/title-bar';
import { TITLE_BAR_HEIGHT, TRAFFIC_LIGHT_GAP, TRAFFIC_LIGHT_X } from '../../src/preload/messages';
import {
  hiddenWindows,
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  NEEDS_REAL_WINDOWS,
  PROMPT,
  PROMPT_AT_END,
  PROMPT_AT_END_WRAPPED,
  readySelectedSession,
  screenshot,
  screenshotDir,
  selectedSession,
  sessionRow,
  shownPanes,
  tempDir,
  terminalText,
  typeCommand,
  type LaunchedApp,
  windows,
  removeTempDir,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

const offMac = process.platform !== 'darwin';

/** `navigator` with the Window Controls Overlay API (Electron's `titleBarOverlay`, off macOS). */
type WcoNavigator = Navigator & { windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect(): DOMRect } };
/** The width of macOS's three traffic lights, in CSS pixels. */
const TRAFFIC_LIGHTS_WIDTH = 52;

/** The OS window's title, as main sets it. */
function osWindowTitle(app: ElectronApplication): Promise<string> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle());
}

/** Expects the bar's text, the page's title and the OS window's title. */
async function expectTitles(launch: LaunchedApp, bar: string, windowTitle: string): Promise<void> {
  await expect(launch.window.locator('.titlebar-title')).toHaveText(bar);
  await expect(launch.window).toHaveTitle(windowTitle);
  await expect.poll(() => osWindowTitle(launch.app)).toBe(windowTitle);
}

/** Keys sent from main (`webContents.sendInputEvent`): they reach the window as the OS's would. */
function sendKey(app: ElectronApplication, keyCode: string): Promise<void> {
  return app.evaluate(({ BrowserWindow }, key) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    contents.sendInputEvent({ type: 'keyDown', keyCode: key });
    contents.sendInputEvent({ type: 'keyUp', keyCode: key });
  }, keyCode);
}

/**
 * Sends a lone Shift from main and waits until the page has seen it: the keys sent before it
 * have reached the page and come back to main by then (one ordered channel), so their effect on
 * the window (a native menu bar shown by Alt or F10) has happened. A lone Shift types nothing.
 */
async function keyRoundTrip(app: ElectronApplication, window: Page): Promise<void> {
  await window.evaluate(() => {
    const page = globalThis as typeof globalThis & { shiftSeen?: boolean };
    page.shiftSeen = false;
    globalThis.addEventListener('keyup', (event) => { if (event.key === 'Shift') page.shiftSeen = true; }, { capture: true });
  });
  await sendKey(app, 'Shift');
  await expect
    .poll(() => window.evaluate(() => (globalThis as typeof globalThis & { shiftSeen?: boolean }).shiftSeen === true))
    .toBe(true);
}

function menuBarVisible(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMenuBarVisible());
}

/** An element's box in the page, or null when it is not drawn. */
function box(window: Page, selector: string) {
  return window.locator(selector).boundingBox();
}

/** The `-webkit-app-region` of the first element matching `selector`. */
function appRegion(window: Page, selector: string): Promise<string> {
  return window.locator(selector).first().evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'));
}

/** The right end of the bar's content area: where the window buttons start off macOS. */
function contentAreaRight(window: Page): Promise<number> {
  return window.evaluate(() => {
    const overlay = (navigator as WcoNavigator).windowControlsOverlay;
    if (overlay?.visible) {
      const rect = overlay.getTitlebarAreaRect();
      return rect.x + rect.width;
    }
    return globalThis.innerWidth;
  });
}

/**
 * Makes the window 600 × 500 and waits until the bar follows: its CSS (`env(titlebar-area-width)`)
 * can take the overlay's new geometry a moment after the page's width (seen under openbox).
 */
async function resizeTo600(app: ElectronApplication, window: Page): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(600, 500));
  await expect.poll(() => window.evaluate(() => globalThis.innerWidth)).toBe(600);
  await expect
    .poll(async () => {
      const area = (await box(window, '.titlebar-content'))!;
      return Math.abs(area.x + area.width - (await contentAreaRight(window)));
    })
    .toBeLessThanOrEqual(0.5);
}

test('the window frame: the page draws the bar; window buttons per OS, no native menu bar', async () => {
  launched = await launchApp();
  const { app, window } = launched;
  await readySelectedSession(launched);

  // The bar spans the window above the sidebar and the terminal.
  const bar = (await box(window, '#titlebar'))!;
  expect(bar.y).toBe(0);
  expect(bar.width).toBe(await window.evaluate(() => globalThis.innerWidth));
  expect(await window.locator('#titlebar').evaluate((el) => el.clientHeight)).toBe(TITLE_BAR_HEIGHT);
  const sidebar = (await box(window, '#sidebar'))!;
  const terminal = (await box(window, '#terminal-area'))!;
  expect(sidebar.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(terminal.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu() !== null)).toBe(true);

  if (offMac) {
    const overlay = await window.evaluate(() => {
      const wco = (navigator as WcoNavigator).windowControlsOverlay;
      return wco ? { visible: wco.visible, height: wco.getTitlebarAreaRect().height } : null;
    });
    expect(overlay).toEqual({ visible: true, height: TITLE_BAR_HEIGHT });
    // The native menu bar stays hidden, also after a lone Alt and F10.
    expect(await menuBarVisible(app)).toBe(false);
    await sendKey(app, 'Alt');
    await sendKey(app, 'F10');
    await keyRoundTrip(app, window);
    expect(await menuBarVisible(app)).toBe(false);
    await expect(window.locator('.titlebar-icon')).toBeVisible();
  } else {
    const position = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getWindowButtonPosition());
    expect(position).toEqual(titleBarOptions('darwin').trafficLightPosition);
    await expect(window.locator('.titlebar-icon')).toHaveCount(0);
    // The page's gap covers the lights (main's constants place both).
    const gap = (await box(window, '.titlebar-traffic-lights'))!;
    expect(gap.width).toBe(TRAFFIC_LIGHT_GAP);
  }
  await window.locator('#titlebar').screenshot({ path: join(screenshotDir, 'title-bar.png') });
  await screenshot(window, 'title-bar-window');
});

test('the title follows the selection, renames through the CLI and closing every session', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await expectTitles(launched, 'shell — default', 'shell — default — Mindal');

  const worker = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'worker']);
  await sessionRow(window, 'worker').click();
  await expect(sessionRow(window, 'worker')).toHaveClass(/selected/);
  await expectTitles(launched, 'worker — default', 'worker — default — Mindal');

  // Renames through the CLI: the session's and its workspace's.
  expect((await mindal(dataDir, ['session', 'rename', worker.id, 'builder'])).code).toBe(0);
  await expectTitles(launched, 'builder — default', 'builder — default — Mindal');
  expect((await mindal(dataDir, ['workspace', 'rename', 'default', 'project'])).code).toBe(0);
  await expectTitles(launched, 'builder — project', 'builder — project — Mindal');

  await sessionRow(window, 'shell').click();
  await expectTitles(launched, 'shell — project', 'shell — project — Mindal');

  for (const id of [shell, worker.id]) expect((await mindal(dataDir, ['session', 'close', id])).code).toBe(0);
  await expect(window.locator('.session')).toHaveCount(0);
  await expectTitles(launched, 'Mindal', 'Mindal');
});

test('the bar drags the window; the icon and the menu do not', async () => {
  launched = await launchApp();
  const { window } = launched;
  await readySelectedSession(launched);
  expect(await appRegion(window, '#titlebar')).toBe('drag');
  expect(await appRegion(window, '.titlebar-title')).toBe('drag');
  expect(await appRegion(window, '.titlebar-menu')).toBe('no-drag');
  if (offMac) expect(await appRegion(window, '.titlebar-icon')).toBe('no-drag');
  // Nothing below the bar drags.
  expect(await appRegion(window, '#app')).not.toBe('drag');
});

test('the title is centred; in a narrow window it is cut before the left part and the window buttons', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);

  // Centred in the bar's content area while it fits.
  const content = (await box(window, '.titlebar-content'))!;
  const title = (await box(window, '.titlebar-title'))!;
  expect(Math.abs(title.x + title.width / 2 - (content.x + content.width / 2))).toBeLessThanOrEqual(2);

  const long = 'a-session-with-a-very-long-name-that-does-not-fit-in-a-narrow-window-at-all-even-without-the-workspace';
  expect((await mindal(dataDir, ['session', 'rename', shell, long])).code).toBe(0);
  await expect(window.locator('.titlebar-title')).toHaveText(`${long} — default`);
  await resizeTo600(app, window);

  const cut = await window.locator('.titlebar-title').evaluate((el) => ({
    overflow: el.scrollWidth > el.clientWidth,
    ellipsis: getComputedStyle(el).textOverflow,
  }));
  expect(cut).toEqual({ overflow: true, ellipsis: 'ellipsis' });
  const narrow = (await box(window, '.titlebar-title'))!;
  const left = (await box(window, '.titlebar-left'))!;
  expect(narrow.x).toBeGreaterThanOrEqual(left.x + left.width - 0.5);
  if (!offMac) {
    // The title never starts under the traffic lights: after the gap, which covers them.
    const gap = (await box(window, '.titlebar-traffic-lights'))!;
    expect(gap.width).toBe(TRAFFIC_LIGHT_GAP);
    expect(narrow.x).toBeGreaterThanOrEqual(gap.x + gap.width - 0.5);
    expect(narrow.x).toBeGreaterThanOrEqual(TRAFFIC_LIGHT_X + TRAFFIC_LIGHTS_WIDTH);
  }
  // The title ends before the content area's right edge: off macOS the window buttons' left edge,
  // on macOS (no overlay) only the window's right edge; and before the Split Session button.
  expect(narrow.x + narrow.width).toBeLessThanOrEqual((await contentAreaRight(window)) + 0.5);
  expect(narrow.x + narrow.width).toBeLessThanOrEqual((await box(window, '.titlebar-split'))!.x + 0.5);
  // The button stays left of the window buttons (off macOS) even at the minimum width.
  const narrowButton = (await box(window, '.titlebar-split'))!;
  expect(narrowButton.x + narrowButton.width).toBeLessThanOrEqual((await contentAreaRight(window)) + 0.5);
  await window.locator('#titlebar').screenshot({ path: join(screenshotDir, 'title-bar-narrow.png') });
});

test('the Split Session button splits the selected session; the new pane takes the keyboard', async () => {
  launched = await launchApp();
  const { window } = launched;
  const shell = await readySelectedSession(launched);
  const button = window.locator('.titlebar-split');
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute('title', offMac ? 'Split Session (Ctrl+Shift+5)' : 'Split Session (⌘\\)');
  await expect(button).toHaveAttribute('aria-label', 'Split Session');
  expect(await appRegion(window, '.titlebar-split')).toBe('no-drag');
  // At the content area's right end: off macOS left of the window buttons; inside the bar.
  const place = (await box(window, '.titlebar-split'))!;
  const bar = (await box(window, '#titlebar'))!;
  expect(place.x + place.width).toBeLessThanOrEqual((await contentAreaRight(window)) + 0.5);
  expect(place.x + place.width).toBeGreaterThan((await contentAreaRight(window)) - 40);
  expect(place.y).toBeGreaterThanOrEqual(bar.y);
  expect(place.y + place.height).toBeLessThanOrEqual(bar.y + bar.height);
  // The icon has the title's colour.
  const colours = await window.evaluate(() => ({
    button: getComputedStyle(document.querySelector('.titlebar-split')!).color,
    title: getComputedStyle(document.querySelector('.titlebar-title')!).color,
  }));
  expect(colours.button).toBe(colours.title);
  // Page screenshots clipped to the bar (an element screenshot drops the hover).
  await window.screenshot({ path: join(screenshotDir, 'title-bar-split-button.png'), clip: bar });
  // Highlighted on hover as the menu's top-level items are.
  await button.hover();
  await expect(button).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.1)');
  // The computed style above is the check; the screenshot is for a person to look at. Taken after a
  // new frame, it usually shows the highlight, but a window that the OS does not repaint (covered by
  // another one) may give the last frame, so the image is not compared.
  await window.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await window.screenshot({ path: join(screenshotDir, 'title-bar-split-button-hover.png'), clip: bar });

  // A press on the button leaves the keyboard focus in the terminal; the release away from the
  // button makes no click.
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  await window.mouse.down();
  expect(await terminalFocused(window, shell)).toBe(true);
  const title = (await box(window, '.titlebar-title'))!;
  await window.mouse.move(title.x + title.width / 2, title.y + title.height / 2);
  await window.mouse.up();
  expect(await terminalFocused(window, shell)).toBe(true);
  expect(await shownPanes(window)).toEqual([shell]);

  await button.click();
  await expect.poll(() => shownPanes(window).then((panes) => panes.length)).toBe(2);
  const [left, created] = await shownPanes(window);
  expect(left).toBe(shell);
  expect(created).not.toBe(shell);
  await expect.poll(() => selectedSession(window)).toBe(created);
  await expect.poll(() => terminalFocused(window, created!)).toBe(true);
  await expectTerminalText(window, created!, PROMPT_AT_END_WRAPPED, windows ? 20_000 : 10_000);
  await expectTyped(launched, created!, 'after-split-button');
  await screenshot(window, 'title-bar-split-button-split');
});

test('with no session left the Split Session button is disabled', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const button = window.locator('.titlebar-split');
  await expect(button).toBeEnabled();

  expect((await mindal(dataDir, ['session', 'close', shell])).code).toBe(0);
  await expect(window.locator('.session')).toHaveCount(0);
  // The disabled attribute is what makes a click do nothing (a disabled <button> gets no click
  // event); the forced click proves it from the user's side: no session opens.
  await expect(button).toBeDisabled();
  await button.click({ force: true });
  expect(await mindalJson<Session[]>(dataDir, ['session', 'list'])).toEqual([]);
  await window.locator('#titlebar').screenshot({ path: join(screenshotDir, 'title-bar-split-button-disabled.png') });
});

test('full screen drops the traffic lights\' gap (macOS)', async () => {
  test.skip(offMac, 'macOS traffic lights');
  test.skip(hiddenWindows, NEEDS_REAL_WINDOWS);
  launched = await launchApp();
  const { app, window } = launched;
  await readySelectedSession(launched);
  const gap = window.locator('.titlebar-traffic-lights');
  await expect(gap).toBeVisible();
  const fullScreen = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFullScreen());

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setFullScreen(true));
  await expect.poll(fullScreen, { timeout: 10_000 }).toBe(true);
  await expect(gap).toBeHidden();
  await screenshot(window, 'title-bar-full-screen');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setFullScreen(false));
  await expect.poll(fullScreen, { timeout: 10_000 }).toBe(false);
  await expect(gap).toBeVisible();
});

test('the notice bar sits below the title bar and Dismiss closes it', async () => {
  const dataDir = tempDir('mindal-e2e-notice-');
  extraDirs.push(dataDir);
  writeFileSync(join(dataDir, 'state.json'), '{"version": 1, "workspaces": [');
  launched = await launchApp({ dataDir });
  const { window } = launched;
  await readySelectedSession(launched);

  const notice = window.locator('.notice-bar');
  await expect(notice).toBeVisible();
  const bar = (await box(window, '#titlebar'))!;
  expect((await notice.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await screenshot(window, 'title-bar-notice');
  await notice.locator('.notice-dismiss').click();
  await expect(notice).toHaveCount(0);
});

// The page menu: drawn off macOS, and on macOS with the test switch.

/** Launches the app with the page menu drawn on every OS. */
function launchWithMenu(env: Record<string, string> = {}): Promise<LaunchedApp> {
  return launchApp({ env: { MINDAL_TEST_PAGE_MENU: '1', ...env } });
}

/** A top-level item of the page menu, by its label. */
function menuTop(window: Page, label: string) {
  return window.locator('.titlebar-menu-top', { hasText: new RegExp(`^${label}$`) });
}

/** The open list. */
function openList(window: Page) {
  return window.locator('.titlebar-dropdown');
}

/** An item of the open list, by its label. */
function menuEntry(window: Page, label: string) {
  return openList(window).locator('.titlebar-menu-entry', {
    has: window.locator('.titlebar-menu-label', { hasText: new RegExp(`^${label}$`) }),
  });
}

/** Opens a top-level menu and clicks one of its items. */
async function runMenu(window: Page, top: string, entry: string): Promise<void> {
  await menuTop(window, top).click();
  await expect(openList(window)).toHaveAttribute('aria-label', top);
  await menuEntry(window, entry).click();
  await expect(openList(window)).toHaveCount(0);
}

/** Whether the keyboard focus is in the terminal of `session`. */
function terminalFocused(window: Page, session: string): Promise<boolean> {
  return window.evaluate(
    (id) => document.activeElement?.closest('.terminal-view')?.getAttribute('data-session') === id,
    session,
  );
}

/** Types a command into the focused terminal and waits for its output there. */
async function expectTyped(launch: LaunchedApp, session: string, word: string): Promise<void> {
  await typeCommand(launch, `echo ${word}-${windows ? '$(40+2)' : '$((40+2))'}`);
  await expectTerminalText(launch.window, session, new RegExp(`^${word}-42$`, 'm'));
}

/** The installed app menu in main, as the plain data `pageMenu()` reads. */
function installedMenu(app: ElectronApplication): Promise<MenuLike[]> {
  return app.evaluate(({ Menu }) => {
    const plain = (items: Electron.MenuItem[]): MenuLike[] =>
      items.map((item) => ({
        label: item.label,
        role: item.role ?? null,
        type: item.type,
        id: item.id ?? null,
        accelerator: item.accelerator ?? null,
        visible: item.visible,
        enabled: item.enabled,
        submenu: item.submenu ? { items: plain(item.submenu.items) } : null,
      }));
    return plain(Menu.getApplicationMenu()?.items ?? []);
  });
}

/** Saves the clipboard's text in main; the returned function puts it back. */
async function saveClipboard(app: ElectronApplication): Promise<() => Promise<void>> {
  const saved = await app.evaluate(({ clipboard }) => clipboard.readText());
  return async () => {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  };
}

function clipboardText(app: ElectronApplication): Promise<string> {
  return app.evaluate(({ clipboard }) => clipboard.readText());
}

/** The first row of what a session's terminal shows. */
async function firstRow(window: Page, session: string): Promise<string | undefined> {
  return (await terminalText(window, session)).split('\n')[0];
}

/**
 * Prints `word` alone on the terminal's first row and selects it with a double-click there (the
 * WebGL renderer draws no DOM text, but the first cell's place is known).
 */
async function selectFirstWord(launch: LaunchedApp, session: string, word: string): Promise<void> {
  const { window } = launch;
  await typeCommand(launch, `clear; echo ${word}`);
  await expect.poll(() => firstRow(window, session)).toBe(word);
  const screen = (await box(window, `.terminal-view[data-session="${session}"] .xterm-screen`))!;
  await window.mouse.dblclick(screen.x + 4, screen.y + 6);
}

/** Keys with modifiers sent from main (`webContents.sendInputEvent`), as the OS's would come. */
function sendChord(app: ElectronApplication, keyCode: string, modifiers: string[]): Promise<void> {
  return app.evaluate(
    ({ BrowserWindow }, { key, mods }) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      const modifiers = mods as Electron.KeyboardInputEvent['modifiers'];
      contents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers });
      contents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers });
    },
    { key: keyCode, mods: modifiers },
  );
}

test('the page menu is the installed app menu: File Edit View Go Window', async () => {
  launched = await launchWithMenu();
  const { app, window } = launched;
  await readySelectedSession(launched);
  const expected = pageMenu(await installedMenu(app));
  expect(expected.map((top) => top.label)).toEqual(['File', 'Edit', 'View', 'Go', 'Window']);
  const described = await window.evaluate(() =>
    (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.menu'),
  );
  expect(described).toEqual(expected);
  await expect(window.locator('.titlebar-menu-top')).toHaveText(['File', 'Edit', 'View', 'Go', 'Window']);
  await window.locator('#titlebar').screenshot({ path: join(screenshotDir, 'title-bar-menu.png') });

  // Every list shows its items, separators, labels, accelerators and disabled items in order.
  for (const top of expected) {
    await menuTop(window, top.label).click();
    await expect(openList(window)).toHaveAttribute('aria-label', top.label);
    const shown = await openList(window).evaluate((list) =>
      [...list.children].map((row) =>
        row.classList.contains('titlebar-menu-separator')
          ? { kind: 'separator' }
          : {
              kind: 'item',
              id: (row as HTMLElement).dataset.id,
              label: row.querySelector('.titlebar-menu-label')?.textContent,
              accelerator: row.querySelector('.titlebar-menu-accelerator')?.textContent || null,
              enabled: row.getAttribute('aria-disabled') !== 'true',
            },
      ),
    );
    expect(shown).toEqual(top.items);
    await screenshot(window, `title-bar-menu-${top.label.toLowerCase()}`);
    await window.keyboard.press('Escape');
    await expect(openList(window)).toHaveCount(0);
  }
});

test('page menu commands: New Session, Next Session, Copy and Paste on the terminal', async () => {
  launched = await launchWithMenu();
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);

  // File → New Session: a new session, selected, with the keyboard.
  await runMenu(window, 'File', 'New Session');
  await expect(window.locator('.session')).toHaveCount(2);
  const created = (await selectedSession(window))!;
  expect(created).not.toBe(shell);
  await expectTerminalText(window, created, PROMPT_AT_END);
  await expect.poll(() => terminalFocused(window, created)).toBe(true);
  await expectTyped(launched, created, 'new');

  // Go → Next Session: from the new (last) session around to the first.
  await runMenu(window, 'Go', 'Next Session');
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);

  // Edit → Copy copies the terminal's selection; Edit → Paste types it into the terminal.
  const restore = await saveClipboard(app);
  try {
    await app.evaluate(({ clipboard }) => clipboard.writeText('before-copy'));
    await selectFirstWord(launched, shell, 'copyme42');
    await runMenu(window, 'Edit', 'Copy');
    await expect.poll(() => clipboardText(app)).toBe('copyme42');
    await typeCommand(launched, 'clear');
    await expect.poll(() => firstRow(window, shell)).toMatch(new RegExp(`^${PROMPT}$`));
    await runMenu(window, 'Edit', 'Paste');
    await expectTerminalText(window, shell, new RegExp(`^${PROMPT}copyme42$`, 'm'));
  } finally {
    await restore();
  }
});

test('the page menu: hover switches lists, keys run items, Esc and presses outside close it', async () => {
  launched = await launchWithMenu();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const worker = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'worker']);
  await expect(window.locator('.session')).toHaveCount(2);

  // Opening a list: the whole bar stops dragging; hovering another top-level item switches.
  await menuTop(window, 'File').click();
  await expect(openList(window)).toHaveAttribute('aria-label', 'File');
  await expect(menuTop(window, 'File')).toHaveClass(/open/);
  expect(await appRegion(window, '#titlebar')).toBe('no-drag');
  expect(await appRegion(window, '.titlebar-title')).toBe('no-drag');
  await menuTop(window, 'Edit').hover();
  await expect(openList(window)).toHaveAttribute('aria-label', 'Edit');
  await expect(menuTop(window, 'File')).not.toHaveClass(/open/);
  await menuTop(window, 'View').hover();
  await expect(openList(window)).toHaveAttribute('aria-label', 'View');
  await menuEntry(window, 'Reload').hover();
  await expect(menuEntry(window, 'Reload')).toHaveClass(/active/);
  const reloadId = await menuEntry(window, 'Reload').getAttribute('id');
  expect(reloadId).toBeTruthy();
  await expect(openList(window)).toHaveAttribute('aria-activedescendant', reloadId!);
  await screenshot(window, 'title-bar-menu-open');

  // Esc closes; the next typed text reaches the terminal; the bar drags again.
  await window.keyboard.press('Escape');
  await expect(openList(window)).toHaveCount(0);
  expect(await appRegion(window, '#titlebar')).toBe('drag');
  expect(await appRegion(window, '.titlebar-title')).toBe('drag');
  await expectTyped(launched, shell, 'after-escape');

  // Left/Right switch menus; Down/Enter run an item (Go → Next Session).
  await menuTop(window, 'View').click();
  await window.keyboard.press('ArrowRight');
  await expect(openList(window)).toHaveAttribute('aria-label', 'Go');
  await expect(openList(window)).not.toHaveAttribute('aria-activedescendant', /./);
  await window.keyboard.press('ArrowDown');
  await expect(menuEntry(window, 'Next Session')).toHaveClass(/active/);
  await window.keyboard.press('Enter');
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => selectedSession(window)).toBe(worker.id);
  await expect.poll(() => terminalFocused(window, worker.id)).toBe(true);
  await expectTerminalText(window, worker.id, PROMPT_AT_END);

  // A press on the terminal closes the list; typing goes to the terminal.
  await menuTop(window, 'File').click();
  await expect(openList(window)).toBeVisible();
  await window.locator(`.terminal-view[data-session="${worker.id}"] .xterm-screen`).click();
  await expect(openList(window)).toHaveCount(0);
  await expectTyped(launched, worker.id, 'after-click');

  // A second click on File closes it; the keyboard is back in the terminal.
  await menuTop(window, 'File').click();
  await expect(openList(window)).toBeVisible();
  await menuTop(window, 'File').click();
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => terminalFocused(window, worker.id)).toBe(true);
  await expectTyped(launched, worker.id, 'after-second-click');

  // A press on the bar's empty part or on the title closes it; the keyboard goes back to the
  // terminal.
  await menuTop(window, 'Edit').click();
  await expect(openList(window)).toBeVisible();
  const title = (await box(window, '.titlebar-title'))!;
  const emptyX = (title.x + title.width + (await contentAreaRight(window))) / 2;
  await window.mouse.click(emptyX, title.y + title.height / 2);
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => terminalFocused(window, worker.id)).toBe(true);
  await expectTyped(launched, worker.id, 'after-empty-bar');
  await menuTop(window, 'Edit').click();
  await expect(openList(window)).toBeVisible();
  await window.locator('.titlebar-title').click();
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => terminalFocused(window, worker.id)).toBe(true);
  await expectTyped(launched, worker.id, 'after-title');

  // A press on a sidebar row closes it and does what the press does: selects that session.
  await menuTop(window, 'Go').click();
  await expect(openList(window)).toBeVisible();
  await sessionRow(window, 'shell').click();
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => selectedSession(window)).toBe(shell);

  // A resize of the window closes it (the list would stay where it was drawn).
  await menuTop(window, 'File').click();
  await expect(openList(window)).toBeVisible();
  const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize());
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setSize(w! - 40, h!), size);
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
});

test('the page menu closes when the window loses the focus', async () => {
  test.skip(hiddenWindows, NEEDS_REAL_WINDOWS);
  launched = await launchWithMenu();
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);
  // The window losing the focus closes it: a second window takes the focus. Playwright pins the
  // page's focus (focus emulation), so that is off while the focus moves for real.
  // (`BrowserWindow.blur()` is not used: on macOS it moves the page's focus to its first button.)
  await menuTop(window, 'File').click();
  await expect(openList(window)).toBeVisible();
  const cdp = await window.context().newCDPSession(window);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await app.evaluate(({ BrowserWindow }) => {
    const other = new BrowserWindow({ width: 200, height: 200 });
    void other.loadURL('about:blank');
    other.focus();
  });
  const blurred = await expect
    .poll(() => window.evaluate(() => document.hasFocus()), { timeout: 3000 })
    .toBe(false)
    .then(() => true, () => false);
  // Fallback where the OS does not move the focus (no window manager, e.g. a bare X server): the
  // page gets the event the lost focus would send.
  if (!blurred) await window.evaluate(() => globalThis.dispatchEvent(new Event('blur')));
  await expect(openList(window)).toHaveCount(0);
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  await app.evaluate(({ BrowserWindow }) => {
    const [main, ...others] = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
    for (const other of others) other.destroy();
    main!.focus();
  });
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp.detach();
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  await expectTyped(launched, shell, 'after-blur');
});

test('no key opens the page menu: Alt, F10 and Alt+F reach the terminal', async () => {
  launched = await launchWithMenu();
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);
  // `cat -v` shows the keys the terminal got. Not on Windows: ConPTY turns them into key events
  // and pwsh has no `cat -v`; there only the menu staying closed is checked.
  if (!windows) await typeCommand(launched, 'cat -v');

  await window.keyboard.press('Alt');
  await window.keyboard.press('F10');
  await sendKey(app, 'Alt');
  await sendKey(app, 'F10');
  await keyRoundTrip(app, window);
  await expect(openList(window)).toHaveCount(0);
  await expect(window.locator('#titlebar')).not.toHaveClass(/menu-open/);

  await window.keyboard.press('Alt+f');
  await expect(openList(window)).toHaveCount(0);
  if (windows) return;
  await window.keyboard.press('Enter');
  // Two F10s (one from the page's keyboard, one from main), then Alt+F: ESC f off macOS. On
  // macOS Option+F is a character of the keyboard layout, which Playwright's key does not carry
  // (xterm.js sends nothing for it, as without the menu).
  const altF = offMac ? '\\^\\[f' : '';
  await expectTerminalText(window, shell, new RegExp(`^\\^\\[\\[21~\\^\\[\\[21~${altF}$`, 'm'));
  await window.keyboard.press('Control+c');
});

test('a narrow window cuts the title after the page menu', async () => {
  launched = await launchWithMenu();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const long = 'a-session-with-a-very-long-name-that-does-not-fit-in-a-narrow-window-at-all-even-without-the-workspace';
  expect((await mindal(dataDir, ['session', 'rename', shell, long])).code).toBe(0);
  await expect(window.locator('.titlebar-title')).toHaveText(`${long} — default`);
  await resizeTo600(app, window);

  const cut = await window.locator('.titlebar-title').evaluate((el) => ({
    overflow: el.scrollWidth > el.clientWidth,
    ellipsis: getComputedStyle(el).textOverflow,
  }));
  expect(cut).toEqual({ overflow: true, ellipsis: 'ellipsis' });
  const title = (await box(window, '.titlebar-title'))!;
  const lastMenu = (await menuTop(window, 'Window').boundingBox())!;
  expect(title.x).toBeGreaterThanOrEqual(lastMenu.x + lastMenu.width - 0.5);
  expect(title.x + title.width).toBeLessThanOrEqual((await contentAreaRight(window)) + 0.5);
  expect(title.x + title.width).toBeLessThanOrEqual((await box(window, '.titlebar-split'))!.x + 0.5);
  // The button stays left of the window buttons (off macOS) even at the minimum width.
  const narrowButton = (await box(window, '.titlebar-split'))!;
  expect(narrowButton.x + narrowButton.width).toBeLessThanOrEqual((await contentAreaRight(window)) + 0.5);
  await window.locator('#titlebar').screenshot({ path: join(screenshotDir, 'title-bar-menu-narrow.png') });

  // A list near the right edge stays inside the window. The lists are narrower than the room
  // right of `Window` even at the window's minimum width (600 px), so the test widens them.
  await window.addStyleTag({ content: '.titlebar-dropdown { min-width: 520px; }' });
  const windowItem = (await menuTop(window, 'Window').boundingBox())!;
  expect(windowItem.x + 520).toBeGreaterThan(600);
  await menuTop(window, 'Window').click();
  const list = (await openList(window).boundingBox())!;
  expect(list.x + list.width).toBeLessThanOrEqual(600);
  expect(list.x).toBeLessThan(windowItem.x);
  await window.keyboard.press('Escape');
});

// Off macOS the native menu bar is hidden, but the installed menu's accelerators still run for
// keys the page leaves unhandled. Keys sent from main (`sendInputEvent`) go that way, unlike
// Playwright's (CDP) keys, which never reach the accelerators.

test('the native menu\'s accelerators run with the menu bar hidden: quit, full screen, copy, paste', async () => {
  test.skip(!offMac, 'Windows and Linux: the native menu bar is hidden there');
  launched = await launchApp({ env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);
  expect(await menuBarVisible(app)).toBe(false);

  // Ctrl+Shift+Q asks the quit question (the native dialog replaced in main); Cancel. Afterwards
  // the question answers Quit, so the test's own close goes through.
  type QuitStub = { asked?: string[]; cancel?: boolean };
  await app.evaluate(({ dialog }) => {
    const g = globalThis as QuitStub;
    g.asked = [];
    g.cancel = true;
    dialog.showMessageBox = ((...args: unknown[]) => {
      const options = args.at(-1) as Electron.MessageBoxOptions;
      g.asked!.push(options.message);
      return Promise.resolve({ response: g.cancel ? 1 : 0, checkboxChecked: false });
    }) as typeof dialog.showMessageBox;
  });
  try {
    await sendChord(app, 'Q', ['control', 'shift']);
    await expect.poll(() => app.evaluate(() => (globalThis as QuitStub).asked)).toEqual(['1 session is running. Quit?']);
    expect((await mindal(launched.dataDir, ['session', 'list'])).code).toBe(0);
  } finally {
    await app.evaluate(() => {
      (globalThis as QuitStub).cancel = false;
    });
  }

  // Ctrl+Shift+C copies the terminal's selection; Ctrl+Shift+V pastes it.
  const restore = await saveClipboard(app);
  try {
    await app.evaluate(({ clipboard }) => clipboard.writeText('before-copy'));
    await selectFirstWord(launched, shell, 'copyme42');
    await sendChord(app, 'C', ['control', 'shift']);
    await expect.poll(() => clipboardText(app)).toBe('copyme42');
    await typeCommand(launched, 'clear');
    await expect.poll(() => firstRow(window, shell)).toMatch(new RegExp(`^${PROMPT}$`));
    await sendChord(app, 'V', ['control', 'shift']);
    await expectTerminalText(window, shell, new RegExp(`^${PROMPT}copyme42$`, 'm'));
    // Clears the line: Ctrl+U in bash, Esc in PSReadLine's Windows mode.
    await window.keyboard.press(windows ? 'Escape' : 'Control+u');
  } finally {
    await restore();
  }

  // F11 with the terminal focused is the program's key: it does not toggle full screen.
  const fullScreen = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFullScreen());
  await app.evaluate(({ BrowserWindow }) => {
    const flag = globalThis as typeof globalThis & { enteredFullScreen?: boolean };
    flag.enteredFullScreen = false;
    BrowserWindow.getAllWindows()[0]!.once('enter-full-screen', () => { flag.enteredFullScreen = true; });
  });
  if (!windows) await typeCommand(launched, 'cat -v'); // see 'no key opens the page menu'
  await sendKey(app, 'F11');
  if (!windows) {
    await window.keyboard.press('Enter');
    await expectTerminalText(window, shell, /^\^\[\[23~$/m);
  }
  // Entering full screen is asynchronous: give it time before checking it never started.
  await keyRoundTrip(app, window);
  await window.waitForTimeout(1_000);
  expect(await app.evaluate(() => (globalThis as typeof globalThis & { enteredFullScreen?: boolean }).enteredFullScreen)).toBe(false);
  expect(await fullScreen()).toBe(false);
  if (!windows) await window.keyboard.press('Control+c');

  // F11 with a sidebar row focused toggles full screen through the native menu's accelerator.
  await window.locator('.workspace-name', { hasText: /^default$/ }).click();
  await expect.poll(() => window.evaluate(() => document.activeElement?.closest('#sidebar') !== null)).toBe(true);
  await sendKey(app, 'F11');
  await expect.poll(fullScreen, { timeout: 10_000 }).toBe(true);
  await sendKey(app, 'F11');
  await expect.poll(fullScreen, { timeout: 10_000 }).toBe(false);
});
