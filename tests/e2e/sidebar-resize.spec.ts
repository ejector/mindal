// The sidebar's drag handle (`#sidebar-sash`): the default width, the resize cursor, a drag that
// refits the shown terminal and keeps the keyboard in it, the limits on both sides, a double-click
// back to the default, a press on the list's scrollbar that does not resize, the page menu's list
// keeping its clicks over the handle, and the width kept across a relaunch.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  expectTerminalText,
  launchApp,
  type LaunchedApp,
  mindal,
  readySelectedSession,
  screenshot,
  tempDir,
  typeCommand,
  windows,
} from './helpers';

/** `#sidebar`'s computed CSS `width`, in pixels (its 1 px border comes on top). */
function sidebarWidth(window: Page): Promise<number> {
  return window.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#sidebar')!).width));
}

/** Where the sidebar's right border is: its x (the border's own pixel), and a y in the middle. */
async function border(window: Page): Promise<{ x: number; y: number }> {
  return window.evaluate(() => {
    const box = document.querySelector('#sidebar')!.getBoundingClientRect();
    return { x: box.right - 0.5, y: box.top + box.height / 2 };
  });
}

/** `#terminal-area`'s width on screen. */
function terminalAreaWidth(window: Page): Promise<number> {
  return window.evaluate(() => document.querySelector('#terminal-area')!.getBoundingClientRect().width);
}

/** The column count of a session's terminal in the window. */
function cols(window: Page, session: string): Promise<number | null> {
  return window.evaluate(
    (id) => (window as unknown as { mindalDebug: { cols(id: string): number | null } }).mindalDebug.cols(id),
    session,
  );
}

/** Presses the primary button at (x, y), moves to `toX` in steps (drifting down too), releases. */
async function drag(window: Page, x: number, y: number, toX: number): Promise<void> {
  await window.mouse.move(x, y);
  await window.mouse.down();
  await window.mouse.move((x + toX) / 2, y + 20, { steps: 5 });
  await window.mouse.move(toX, y + 40, { steps: 5 });
  await window.mouse.up();
}

/** Drags the sash from the middle of the sidebar's border to `toX`. */
async function dragSash(window: Page, toX: number): Promise<void> {
  const at = await border(window);
  await drag(window, at.x, at.y, toX);
}

test('dragging the sidebar edge resizes it, refits the terminal and is kept across a relaunch', async () => {
  const dataDir = tempDir('mindal-e2e-');
  let launched: LaunchedApp | undefined;
  try {
    launched = await launchApp({ dataDir });
    let window = launched.window;
    const session = await readySelectedSession(launched);

    // First launch: the default width.
    expect(await sidebarWidth(window)).toBe(240);

    // The point on the sidebar's border is the sash, with the resize cursor.
    const at = await border(window);
    await window.mouse.move(at.x, at.y);
    expect(
      await window.evaluate(({ x, y }) => {
        const element = document.elementFromPoint(x, y);
        return element === null ? null : { id: element.id, cursor: getComputedStyle(element).cursor };
      }, at),
    ).toEqual({ id: 'sidebar-sash', cursor: 'ew-resize' });

    // 100 px to the right: the sidebar is 100 px wider, the terminal has fewer columns.
    const colsBefore = (await cols(window, session))!;
    await dragSash(window, at.x + 100);
    expect(await sidebarWidth(window)).toBe(340);
    await expect.poll(() => cols(window, session)).toBeLessThan(colsBefore);
    await expect(window.locator('#sidebar-sash')).not.toHaveClass(/dragging/);
    await expect(window.locator('body')).not.toHaveClass(/sidebar-resizing/);

    // The keyboard stayed in the terminal: a command typed right away reaches the session.
    await typeCommand(launched, windows ? 'echo "typed-$(6*7)"' : 'echo typed-$((6*7))');
    await expectTerminalText(window, session, /typed-42/);
    await screenshot(window, 'sidebar-resized');

    // Far left stops at the minimum, far right leaves the terminal area its 300 px.
    await dragSash(window, 5);
    expect(await sidebarWidth(window)).toBe(160);
    const innerWidth = await window.evaluate(() => globalThis.innerWidth);
    await dragSash(window, innerWidth - 5);
    const areaWidth = await terminalAreaWidth(window);
    expect(areaWidth).toBeGreaterThanOrEqual(300);
    expect(areaWidth).toBeLessThan(310);

    // A double-click goes back to the default.
    const edge = await border(window);
    await window.mouse.dblclick(edge.x, edge.y);
    expect(await sidebarWidth(window)).toBe(240);

    // A dragged width survives a relaunch with the same data folder.
    await dragSash(window, (await border(window)).x + 80);
    expect(await sidebarWidth(window)).toBe(320);
    await launched.app.close();

    launched = await launchApp({ dataDir });
    window = launched.window;
    await readySelectedSession(launched);
    expect(await sidebarWidth(window)).toBe(320);
    await launched.app.close();
  } finally {
    // Closed before the folder goes, also when an assertion failed (it may be closed already).
    await launched?.app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a press on the sidebar list near its right edge (its scrollbar) does not resize', async () => {
  const launched = await launchApp();
  try {
    const window = launched.window;
    await readySelectedSession(launched);
    // Enough workspaces for the list to scroll.
    const home = join(launched.dataDir, 'home');
    for (let i = 1; i <= 20; i++) {
      const result = await mindal(launched.dataDir, ['workspace', 'new', `w${i}`, '--cwd', home]);
      expect(result.code, result.stderr).toBe(0);
    }
    await expect
      .poll(() => window.evaluate(() => {
        const list = document.querySelector('.sidebar-list')!;
        return list.scrollHeight > list.clientHeight;
      }))
      .toBe(true);

    const at = await border(window);
    const inside = at.x - 3;
    expect(await window.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('#sidebar'), { x: inside, y: at.y })).toBe(true);
    await drag(window, inside, at.y, inside + 80);
    expect(await sidebarWidth(window)).toBe(240);
    await expect(window.locator('body')).not.toHaveClass(/sidebar-resizing/);
  } finally {
    await launched.close();
  }
});

test("the page menu's list keeps its clicks where it crosses the sidebar's edge", async () => {
  const launched = await launchApp({ env: { MINDAL_TEST_PAGE_MENU: '1' } });
  try {
    const window = launched.window;
    await readySelectedSession(launched);
    await expect(window.locator('.session')).toHaveCount(1);

    await window.locator('.titlebar-menu-top', { hasText: /^File$/ }).click();
    const list = window.locator('.titlebar-dropdown');
    await expect(list).toHaveAttribute('aria-label', 'File');
    const entry = list.locator('.titlebar-menu-entry', {
      has: window.locator('.titlebar-menu-label', { hasText: /^New Session$/ }),
    });
    const entryBox = (await entry.boundingBox())!;
    const { x } = await border(window);
    // The list crosses the sidebar's border.
    expect(entryBox.x).toBeLessThan(x);
    expect(entryBox.x + entryBox.width).toBeGreaterThan(x);

    const y = entryBox.y + entryBox.height / 2;
    expect(
      await window.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.titlebar-dropdown'), { x, y }),
    ).toBe(true);
    // A click there runs the item (a new session) and does not resize.
    await window.mouse.click(x, y);
    await expect(window.locator('.session')).toHaveCount(2);
    await expect(list).toHaveCount(0);
    expect(await sidebarWidth(window)).toBe(240);
  } finally {
    await launched.close();
  }
});
