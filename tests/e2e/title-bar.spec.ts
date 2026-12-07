// The title bar the page draws: the window frame per OS (Electron's window buttons over the bar
// off macOS, centred traffic lights on macOS, no native menu bar), the title following the
// selection, renames and closes, the drag regions, a narrow window, the notice bar below it.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { titleBarOptions } from '../../src/main/title-bar';
import { TITLE_BAR_HEIGHT, TRAFFIC_LIGHT_GAP, TRAFFIC_LIGHT_X } from '../../src/preload/messages';
import {
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  screenshot,
  screenshotDir,
  sessionRow,
  tempDir,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
    expect(position!.y * 2 + 16).toBeGreaterThanOrEqual(TITLE_BAR_HEIGHT - 1);
    expect(position!.y * 2 + 16).toBeLessThanOrEqual(TITLE_BAR_HEIGHT + 1);
    await expect(window.locator('.titlebar-icon')).toHaveCount(0);
    // The page's gap covers the lights (main's constants place both).
    const gap = (await box(window, '.titlebar-traffic-lights'))!;
    expect(gap.width).toBe(TRAFFIC_LIGHT_GAP);
    expect(position!.x).toBe(TRAFFIC_LIGHT_X);
    expect(gap.x + gap.width).toBeGreaterThanOrEqual(position!.x + TRAFFIC_LIGHTS_WIDTH);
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
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(600, 500));
  await expect.poll(() => window.evaluate(() => globalThis.innerWidth)).toBe(600);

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
  // Off macOS this is the window buttons' left edge; on macOS (no overlay) it is only the
  // window's right edge, so the bound against the window buttons is checked off macOS only.
  expect(narrow.x + narrow.width).toBeLessThanOrEqual((await contentAreaRight(window)) + 0.5);
  await window.locator('#titlebar').screenshot({ path: join(screenshotDir, 'title-bar-narrow.png') });
});

test('full screen drops the traffic lights\' gap (macOS)', async () => {
  test.skip(offMac, 'macOS traffic lights');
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
