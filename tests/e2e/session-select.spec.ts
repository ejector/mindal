// `mindal session select`: the window selects the session, unfolding the folded sessions above
// it, and a hidden window is shown without taking the focus.
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  screenshot,
  selectedSession,
  sessionRow,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** `session new` in the default workspace, run as an agent in `caller` when given. */
function newSession(dataDir: string, name: string, caller?: string): Promise<Session> {
  return mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name], caller ? { MINDAL_SESSION_ID: caller } : {});
}

/** The session rows the sidebar shows (not hidden), by name. */
const shownNames = (window: Page) => workspaceGroup(window, 'default').locator('.session:visible .session-name').allTextContents();

test('selects a session under folded parents and unfolds them', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'A');
  const child = await newSession(dataDir, 'child', a.id);
  const grandchild = await newSession(dataDir, 'grandchild', child.id);
  await expect(sessionRow(window, 'grandchild')).toBeVisible();
  // Fold child, then A: grandchild is two folded levels down.
  await sessionRow(window, 'child').locator('.fold').click();
  await sessionRow(window, 'A').locator('.fold').click();
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A']);
  await sessionRow(window, 'shell').click();
  expect(await selectedSession(window)).toBe(shell);

  const result = await mindal(dataDir, ['session', 'select', grandchild.id]);
  expect(result, result.stderr).toMatchObject({ code: 0, stdout: '' });
  await expect.poll(() => selectedSession(window)).toBe(grandchild.id);
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'child', 'grandchild']);
  await expect(sessionRow(window, 'grandchild')).toHaveClass(/selected/);
  // The Model saved the unfolds.
  const listed = await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', 'default']);
  expect(listed.filter((s) => s.folded).map((s) => s.name)).toEqual([]);
  await screenshot(window, 'session-select');

  // By name in a workspace, with --json: the selected session. The user works in the sidebar:
  // an agent's select of a shown window leaves the keyboard there.
  await window.locator('.sidebar-list').focus();
  expect(await mindalJson<Session>(dataDir, ['session', 'select', 'A', '--workspace', 'default'])).toMatchObject({ id: a.id });
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  expect(await window.evaluate(() => document.activeElement?.className ?? '')).toContain('sidebar-list');
  // An unknown session: exit 3, the selection stays.
  expect((await mindal(dataDir, ['session', 'select', 'none', '--workspace', 'default'])).code).toBe(3);
  expect(await selectedSession(window)).toBe(a.id);
});

test('shows a hidden window without focusing it', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  await readySelectedSession(launched);
  const other = await newSession(dataDir, 'other');
  await expect(sessionRow(window, 'other')).toBeVisible();

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide());
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(false);
  // Count how main shows and focuses the window: whether the test app had the focus before
  // `hide()` depends on how it is run, so `isFocused()` alone would prove nothing.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    const calls: string[] = [];
    (globalThis as { windowCalls?: string[] }).windowCalls = calls;
    for (const name of ['show', 'showInactive', 'focus'] as const) {
      const original = win[name].bind(win);
      win[name] = () => {
        calls.push(name);
        original();
      };
    }
  });
  const windowCalls = () => app.evaluate(() => (globalThis as { windowCalls?: string[] }).windowCalls ?? []);

  const result = await mindal(dataDir, ['session', 'select', other.id]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(true);
  await expect.poll(() => selectedSession(window)).toBe(other.id);
  expect(await windowCalls()).toEqual(['showInactive']);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFocused())).toBe(false);
  // The page's keyboard goes to the selected terminal, not to the first button of the page.
  await expect.poll(() => window.evaluate(() => document.activeElement?.className ?? '')).toContain('xterm-helper-textarea');
  await screenshot(window, 'session-select-shown');

  // A minimized window comes back too.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(true);
  expect((await mindal(dataDir, ['session', 'select', 'shell', '--workspace', 'default'])).code).toBe(0);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(false);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(true);
  expect(await windowCalls()).toEqual(['showInactive', 'showInactive']);
});
