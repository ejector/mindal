// Closing a workspace from the window always asks; closing a session with helpers (child sessions)
// always asks whether to close them too; another session asks while a program runs in it, an idle
// shell closes at once (the × buttons, the Close Session shortcut, the sidebar's context menu).
// The CLI never asks. The native question is replaced in main through `app.evaluate`, as in
// `lifecycle.spec.ts`. The page draws the sidebar's context menu on every OS: its tests run with
// `MINDAL_TEST_PAGE_MENU=1` (the page menu, which they use too, then shows on macOS as well), and
// one test checks it on macOS without that switch (the app menu native).
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import { COMMAND_CHANNEL } from '../../src/preload/commands';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  screenshot,
  selectedSession,
  sessionRow,
  workspaceGroup,
  windows,
  type LaunchedApp,
} from './helpers';

const mac = process.platform === 'darwin';

/** A command line that prints `started` and then runs a program for 100 seconds. */
const RUN_PROGRAM = windows ? 'echo started; Start-Sleep 100' : 'echo started; sleep 100';
/** The program's part of the question (Windows cannot tell the program's name). */
const PROGRAM_DETAIL = windows ? 'A program is still running.' : '"sleep" is still running.';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  // The quit question goes through the replaced message box too: answer it.
  if (launched) await stubQuestion(launched.app, 0).catch(() => {});
  await launched?.close();
  launched = null;
});

/**
 * The app without the test switch that answers questions, so the close question is asked;
 * `pageMenu`: the page draws its menus (the context menu too) on every OS.
 */
async function launchAsking({ pageMenu = false } = {}): Promise<LaunchedApp> {
  launched = await launchApp({ env: { MINDAL_TEST_AUTO_CONFIRM: '', ...(pageMenu ? { MINDAL_TEST_PAGE_MENU: '1' } : {}) } });
  return launched;
}

/** A question the replaced message box was asked, and whether it was a sheet on the window. */
interface Asked {
  message: string;
  detail: string;
  buttons: string;
  sheet: boolean;
}

/** A question's default button, its Cancel button (Esc, an abort) and whether Windows may show command links. */
interface Choices {
  defaultId: number | undefined;
  cancelId: number | undefined;
  noLink: boolean | undefined;
}

/**
 * Replaces the native message box in main: it records each question and answers `response` (the
 * button's index: 0 Close or Close All, the last one Cancel), or leaves it open (`null`) until it
 * is aborted, which answers Cancel, as Electron's message box does. `blur` takes the focus from the
 * page before answering, as a real question does. Each answer is counted (`answered()`), and whether the window was shown when asked
 * (`shownWhenAsked()`) and the question's default and Cancel buttons (`choices()`).
 */
function stubQuestion(app: ElectronApplication, response: number | null, { blur = false } = {}): Promise<void> {
  return app.evaluate(
    ({ dialog, BrowserWindow }, { answer, blur }) => {
      const g = globalThis as { asked?: Asked[]; answered?: number; shown?: boolean[]; choices?: Choices[] };
      const asked = (g.asked ??= []);
      const choices = (g.choices ??= []);
      const shown = (g.shown ??= []);
      g.answered ??= 0;
      const answered = (response: number): { response: number; checkboxChecked: boolean } => {
        g.answered = (g.answered ?? 0) + 1;
        return { response, checkboxChecked: false };
      };
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        asked.push({
          message: options.message,
          detail: options.detail ?? '',
          buttons: options.buttons?.join('/') ?? '',
          sheet: args.length > 1,
        });
        choices.push({ defaultId: options.defaultId, cancelId: options.cancelId, noLink: options.noLink });
        const window = BrowserWindow.getAllWindows()[0];
        shown.push(!!window && window.isVisible() && !window.isMinimized());
        if (blur) await window?.webContents.executeJavaScript('document.activeElement?.blur()');
        if (answer !== null) return answered(answer);
        return new Promise((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(answered(options.cancelId ?? 1)));
        });
      }) as typeof dialog.showMessageBox;
    },
    { answer: response, blur },
  );
}

function asked(app: ElectronApplication): Promise<Asked[]> {
  return app.evaluate(() => (globalThis as { asked?: Asked[] }).asked ?? []);
}

/** Per question the replaced message box was asked: its default button, Cancel button and `noLink`. */
function choices(app: ElectronApplication): Promise<Choices[]> {
  return app.evaluate(() => (globalThis as { choices?: Choices[] }).choices ?? []);
}

/** Per question the replaced message box was asked: whether the window was shown (visible, not minimized). */
function shownWhenAsked(app: ElectronApplication): Promise<boolean[]> {
  return app.evaluate(() => (globalThis as { shown?: boolean[] }).shown ?? []);
}

/** How many questions the replaced message box has answered. */
function answered(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as { answered?: number }).answered ?? 0);
}

/**
 * A request from the window to main and back. Main answers the window's requests over one ordered
 * channel, so once this returns, a reply main sent before it has reached the window and been handled.
 */
async function windowRoundTrip(window: Page): Promise<void> {
  await window.evaluate(() => (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.state'));
}

/** The question for closing session `name` while the test program runs in it. */
function sessionQuestion(name: string): Asked {
  return { message: `Close session "${name}"?`, detail: PROGRAM_DETAIL, buttons: 'Close/Cancel', sheet: true };
}

/** Starts the test program in a session through the CLI and waits until it runs. */
async function runProgram(launch: LaunchedApp, session: string): Promise<void> {
  expect((await mindal(launch.dataDir, ['session', 'write', session, RUN_PROGRAM])).code).toBe(0);
  expect((await mindal(launch.dataDir, ['session', 'press', session, 'enter'])).code).toBe(0);
  await expect
    .poll(async () => (await mindalJson<{ text: string }>(launch.dataDir, ['session', 'read', session])).text, { timeout: 10_000 })
    .toMatch(/^started$/m);
}

async function sessionNames(dataDir: string): Promise<string[]> {
  return (await mindalJson<Session[]>(dataDir, ['session', 'list'])).map((s) => s.name);
}

async function pressCloseShortcut(window: Page): Promise<void> {
  await window.keyboard.press(mac ? 'Meta+W' : 'Control+Shift+W');
}

/** The × of a session row (shown on hover). */
async function clickSessionClose(window: Page, name: string): Promise<void> {
  await sessionRow(window, name).hover();
  await sessionRow(window, name).locator('.close').click();
}

/** The × of a workspace row (shown on hover). */
async function clickWorkspaceClose(window: Page, name: string): Promise<void> {
  await workspaceGroup(window, name).locator('.workspace-row').hover();
  await workspaceGroup(window, name).locator('.workspace-row .close').click();
}

test('closing a session with a running program asks; Cancel keeps it, Close closes it', async () => {
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  const shell = await readySelectedSession(launch);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'idle']);
  await expect(sessionRow(window, 'idle')).toBeVisible();
  await sessionRow(window, 'shell').click();
  await runProgram(launch, shell);
  await expectTerminalText(window, shell, /^started$/m);

  // The ×: asks; Cancel keeps the session and gives the focus to the terminal (not to the ×, which
  // the click focused).
  await expect(window.locator('.xterm-helper-textarea:focus')).toHaveCount(1);
  await stubQuestion(app, 1, { blur: true });
  await clickSessionClose(window, 'shell');
  await expect.poll(() => asked(app)).toEqual([sessionQuestion('shell')]);
  await expect(window.locator('.xterm-helper-textarea:focus')).toHaveCount(1);
  await expect(sessionRow(window, 'shell')).toBeVisible();
  expect(await sessionNames(dataDir)).toEqual(['shell', 'idle']);

  // The shortcut from the terminal: asks (the program still runs); the question takes the focus,
  // and Cancel gives it back to the terminal.
  await sessionRow(window, 'shell').click();
  await expect(window.locator('.xterm-helper-textarea:focus')).toHaveCount(1);
  await stubQuestion(app, 1, { blur: true });
  await pressCloseShortcut(window);
  await expect.poll(async () => (await asked(app)).length).toBe(2);
  expect((await asked(app))[1]).toEqual(sessionQuestion('shell'));
  await expect(window.locator('.xterm-helper-textarea:focus')).toHaveCount(1);
  expect(await sessionNames(dataDir)).toEqual(['shell', 'idle']);
  await screenshot(window, 'close-confirm-cancelled');

  // Close: the session closes.
  await stubQuestion(app, 0);
  await pressCloseShortcut(window);
  await expect(sessionRow(window, 'shell')).toHaveCount(0);
  expect(await asked(app)).toHaveLength(3);
  // Close is the default and the last button, Cancel, is what Esc or an abort answers.
  expect(await choices(app)).toEqual(Array(3).fill({ defaultId: 0, cancelId: 1, noLink: true }));
  expect(await sessionNames(dataDir)).toEqual(['idle']);
  await expect(window.locator('.error-bar')).toBeHidden();
});

test('a close question for a hidden window shows the window first', async () => {
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  const shell = await readySelectedSession(launch);
  await runProgram(launch, shell);
  await stubQuestion(app, 1);
  // Close Session from the app menu while the window is hidden (macOS: ⌘W after closing the window).
  await app.evaluate(({ BrowserWindow }, channel) => {
    const main = BrowserWindow.getAllWindows()[0]!;
    main.hide();
    main.webContents.send(channel, { command: 'session.close' });
  }, COMMAND_CHANNEL);
  await expect.poll(() => asked(app)).toEqual([sessionQuestion('shell')]);
  expect(await shownWhenAsked(app)).toEqual([true]);
  expect(await sessionNames(dataDir)).toEqual(['shell']);
});

test('an idle shell closes by the × and by the shortcut without a question', async () => {
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  await readySelectedSession(launch);
  // A question would stay open: the session would not close.
  await stubQuestion(app, null);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'second']);
  await expect(sessionRow(window, 'second')).toBeVisible();

  await clickSessionClose(window, 'second');
  await expect(sessionRow(window, 'second')).toHaveCount(0);
  await sessionRow(window, 'shell').click();
  await pressCloseShortcut(window);
  await expect(sessionRow(window, 'shell')).toHaveCount(0);
  expect(await sessionNames(dataDir)).toEqual([]);
  expect(await asked(app)).toEqual([]);
});

test('closing a workspace always asks; the question names a running program', async () => {
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  await readySelectedSession(launch);
  await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'main', '--cwd', join(dataDir, 'home')]);
  const busy = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'main', '--name', 'agent']);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'main', '--name', 'idle']);
  await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'quiet', '--cwd', join(dataDir, 'home')]);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'quiet']);
  await expect(workspaceGroup(window, 'quiet')).toBeVisible();
  await runProgram(launch, busy.id);

  // Cancel keeps the workspace.
  await stubQuestion(app, 1);
  await clickWorkspaceClose(window, 'main');
  const question: Asked = {
    message: 'Close workspace "main"?',
    detail: windows ? 'A program is still running in session "agent".' : '"sleep" is still running in session "agent".',
    buttons: 'Close/Cancel',
    sheet: true,
  };
  await expect.poll(() => asked(app)).toEqual([question]);
  await expect(workspaceGroup(window, 'main')).toBeVisible();

  // Close closes it.
  await stubQuestion(app, 0);
  await clickWorkspaceClose(window, 'main');
  await expect(workspaceGroup(window, 'main')).toHaveCount(0);
  expect(await asked(app)).toEqual([question, question]);

  // Idle shells only: asks too, without saying a program runs. Cancel keeps it, Close closes it.
  const quiet: Asked = {
    message: 'Close workspace "quiet"?',
    detail: 'Its session will be closed.',
    buttons: 'Close/Cancel',
    sheet: true,
  };
  await stubQuestion(app, 1);
  await clickWorkspaceClose(window, 'quiet');
  await expect.poll(async () => (await asked(app)).length).toBe(3);
  expect((await asked(app))[2]).toEqual(quiet);
  await expect(workspaceGroup(window, 'quiet')).toBeVisible();
  await stubQuestion(app, 0);
  await clickWorkspaceClose(window, 'quiet');
  await expect(workspaceGroup(window, 'quiet')).toHaveCount(0);
  const workspaces = await mindalJson<Workspace[]>(dataDir, ['workspace', 'list']);
  expect(workspaces.map((ws) => ws.name)).toEqual(['default']);
  expect(await asked(app)).toEqual([question, question, quiet, quiet]);
});

test('the CLI closes sessions and workspaces with running programs without a question', async () => {
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  const shell = await readySelectedSession(launch);
  await stubQuestion(app, null);
  await runProgram(launch, shell);
  expect((await mindal(dataDir, ['session', 'close', shell])).code).toBe(0);
  await expect(sessionRow(window, 'shell')).toHaveCount(0);

  await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'main', '--cwd', join(dataDir, 'home')]);
  const busy = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'main']);
  await runProgram(launch, busy.id);
  expect((await mindal(dataDir, ['workspace', 'close', 'main'])).code).toBe(0);
  await expect(workspaceGroup(window, 'main')).toHaveCount(0);
  expect(await asked(app)).toEqual([]);
});

test("an agent's close while the question is open takes the question away", async () => {
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  const shell = await readySelectedSession(launch);
  await runProgram(launch, shell);
  await stubQuestion(app, null);
  await clickSessionClose(window, 'shell');
  await expect.poll(async () => (await asked(app)).length).toBe(1);

  expect((await mindal(dataDir, ['session', 'close', shell])).code).toBe(0);
  await expect(sessionRow(window, 'shell')).toHaveCount(0);
  // The question was answered as cancelled, and the window's close counts as done: no error.
  await expect.poll(() => answered(app)).toBe(1);
  await windowRoundTrip(window);
  await expect(window.locator('.error-bar')).toBeHidden();
  expect(await asked(app)).toHaveLength(1);
  // The window closes the next one as usual.
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'next']);
  await clickSessionClose(window, 'next');
  await expect(sessionRow(window, 'next')).toHaveCount(0);
});

/** The page-drawn context menu. */
function contextMenu(window: Page) {
  return window.locator('.context-menu');
}

/** An item of the open context menu, by its label. */
function contextItem(window: Page, label: string) {
  return contextMenu(window).locator('.context-menu-entry', { hasText: new RegExp(`^${label}$`) });
}

/** The labels of the open context menu's items. */
function contextLabels(window: Page): Promise<string[]> {
  return contextMenu(window).locator('.menu-label').allTextContents();
}

/** Right-clicks a session's row. */
async function rightClickSession(window: Page, name: string): Promise<void> {
  await sessionRow(window, name).locator('.session-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
}

/** Right-clicks a workspace's row. */
async function rightClickWorkspace(window: Page, name: string): Promise<void> {
  await workspaceGroup(window, name).locator('.workspace-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
}

const terminalFocused = (window: Page) => window.locator('.xterm-helper-textarea:focus');

test.describe('the sidebar context menu (drawn by the page)', () => {
  test("a session's menu: outlined row, no selection change; Escape and a press outside close it", async () => {
    const launch = await launchAsking({ pageMenu: true });
    const { window, dataDir } = launch;
    const shell = await readySelectedSession(launch);
    await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'other']);
    await expect(sessionRow(window, 'other')).toBeVisible();
    await sessionRow(window, 'shell').click();
    await expect(terminalFocused(window)).toHaveCount(1);

    await rightClickSession(window, 'other');
    expect(await contextLabels(window)).toEqual(['Rename…', 'Split Session', 'Split With', 'Move to Workspace', 'Close Session', 'Claude Sessions']);
    await expect(sessionRow(window, 'other')).toHaveClass(/context-target/);
    await expect(contextMenu(window)).toBeFocused();
    expect(await selectedSession(window)).toBe(shell);
    // Inside the window, at the mouse.
    const box = (await contextMenu(window).boundingBox())!;
    const row = (await sessionRow(window, 'other').boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(row.y);
    expect(box.y).toBeLessThan(row.y + row.height);
    await contextItem(window, 'Close Session').hover();
    await screenshot(window, 'context-menu-session');

    // Escape closes it and gives the focus back to the terminal.
    await window.keyboard.press('Escape');
    await expect(contextMenu(window)).toHaveCount(0);
    await expect(sessionRow(window, 'other')).not.toHaveClass(/context-target/);
    await expect(terminalFocused(window)).toHaveCount(1);

    // A press outside (on nothing that takes the focus) closes it; the terminal keeps the focus.
    await rightClickSession(window, 'other');
    await window.locator('.sidebar-title').click();
    await expect(contextMenu(window)).toHaveCount(0);
    await expect(terminalFocused(window)).toHaveCount(1);

    // A right-click on another row replaces the menu.
    await rightClickSession(window, 'other');
    await rightClickWorkspace(window, 'default');
    await expect(contextMenu(window)).toHaveCount(1);
    expect(await contextLabels(window)).toEqual(['New Session', 'Rename…', 'Close Workspace', 'Claude Sessions']);
    await expect(sessionRow(window, 'other')).not.toHaveClass(/context-target/);
    await window.keyboard.press('Escape');
    await expect(terminalFocused(window)).toHaveCount(1);
    expect(await selectedSession(window)).toBe(shell);

    // A right-click while the page menu's list is open: the press closes that list (which had the
    // focus), and Escape still gives the focus to the terminal.
    await window.locator('.titlebar-menu-top', { hasText: /^File$/ }).click();
    await expect(window.locator('.titlebar-dropdown')).toBeFocused();
    // Off macOS the File list is long enough to cover the row's name: press the row left of it.
    const otherRow = (await sessionRow(window, 'other').boundingBox())!;
    const fileList = (await window.locator('.titlebar-dropdown').boundingBox())!;
    expect(fileList.x).toBeGreaterThan(otherRow.x + 4);
    await window.mouse.click(otherRow.x + Math.min(8, (fileList.x - otherRow.x) / 2), otherRow.y + otherRow.height / 2, { button: 'right' });
    await expect(contextMenu(window)).toBeVisible();
    await expect(window.locator('.titlebar-dropdown')).toHaveCount(0);
    // The bar's check after the press (a timer the press queued) finds the popup focused and does
    // nothing: the popup still has the focus after a timer queued behind it.
    await expect
      .poll(() =>
        window.evaluate(
          () =>
            new Promise<boolean>((resolve) =>
              setTimeout(() => resolve(document.activeElement?.classList.contains('context-menu') === true), 0),
            ),
        ),
      )
      .toBe(true);
    await expect(contextMenu(window)).toBeFocused();
    await window.keyboard.press('Escape');
    await expect(contextMenu(window)).toHaveCount(0);
    await expect(terminalFocused(window)).toHaveCount(1);
    expect(await selectedSession(window)).toBe(shell);
  });

  test('Rename… starts the inline rename; the keyboard picks items', async () => {
    const launch = await launchAsking({ pageMenu: true });
    const { window, dataDir } = launch;
    const shell = await readySelectedSession(launch);
    await rightClickSession(window, 'shell');
    await contextItem(window, 'Rename…').click();
    await expect(contextMenu(window)).toHaveCount(0);
    const input = window.locator('.rename-input');
    await expect(input).toBeFocused();
    await input.fill('renamed');
    await input.press('Enter');
    await expect(sessionRow(window, 'renamed')).toBeVisible();
    expect(await sessionNames(dataDir)).toEqual(['renamed']);

    // Up/Down, End and Home move over the items; Enter runs the active one (Rename…).
    await rightClickWorkspace(window, 'default');
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp']) await window.keyboard.press(key);
    await expect(contextMenu(window).locator('.menu-entry.active')).toHaveText('New Session');
    await window.keyboard.press('End');
    await expect(contextMenu(window).locator('.menu-entry.active')).toHaveText(/^Claude Sessions/);
    await window.keyboard.press('Home');
    await window.keyboard.press('ArrowDown');
    await window.keyboard.press('Enter');
    await expect(window.locator('.rename-input')).toBeFocused();
    await window.keyboard.press('Escape');
    await expect(window.locator('.rename-input')).toHaveCount(0);
    // No menu while a name is being edited.
    const row = window.locator(`.session[data-id="${shell}"]`);
    await row.dblclick();
    await expect(window.locator('.rename-input')).toBeFocused();
    await row.click({ button: 'right' });
    await expect(contextMenu(window)).toHaveCount(0);
    await expect(window.locator('.rename-input')).toBeFocused();
  });

  test('Close Session closes an idle shell at once and asks while a program runs', async () => {
    const launch = await launchAsking({ pageMenu: true });
    const { app, window, dataDir } = launch;
    const shell = await readySelectedSession(launch);
    await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'idle']);
    await expect(sessionRow(window, 'idle')).toBeVisible();

    // Idle: no question (one would stay open).
    await stubQuestion(app, null);
    await rightClickSession(window, 'idle');
    await contextItem(window, 'Close Session').click();
    await expect(sessionRow(window, 'idle')).toHaveCount(0);
    expect(await asked(app)).toEqual([]);

    // A program runs: asks; Cancel keeps it, Close closes it.
    await runProgram(launch, shell);
    await stubQuestion(app, 1);
    await rightClickSession(window, 'shell');
    await contextItem(window, 'Close Session').click();
    await expect.poll(() => asked(app)).toEqual([sessionQuestion('shell')]);
    expect(await sessionNames(dataDir)).toEqual(['shell']);
    await stubQuestion(app, 0);
    await rightClickSession(window, 'shell');
    await contextItem(window, 'Close Session').click();
    await expect(sessionRow(window, 'shell')).toHaveCount(0);
    expect(await asked(app)).toHaveLength(2);
    await expect(window.locator('.error-bar')).toBeHidden();
  });

  test("a workspace's menu adds a session and closes the workspace", async () => {
    const launch = await launchAsking({ pageMenu: true });
    const { app, window, dataDir } = launch;
    await readySelectedSession(launch);
    await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'extra', '--cwd', join(dataDir, 'home')]);
    await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'extra', '--name', 'first']);
    await expect(sessionRow(window, 'first')).toBeVisible();

    await rightClickWorkspace(window, 'extra');
    await contextItem(window, 'New Session').hover();
    await screenshot(window, 'context-menu-workspace');
    await contextItem(window, 'New Session').click();
    await expect(workspaceGroup(window, 'extra').locator('.session')).toHaveCount(2);
    const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', 'extra']);
    expect(sessions).toHaveLength(2);
    expect(await selectedSession(window)).toBe(sessions[1]!.id);

    // Idle shells only: asks anyway; Close closes it.
    await stubQuestion(app, 0);
    await rightClickWorkspace(window, 'extra');
    await contextItem(window, 'Close Workspace').click();
    await expect(workspaceGroup(window, 'extra')).toHaveCount(0);
    expect((await asked(app)).map((q) => q.detail)).toEqual(['Its 2 sessions will be closed.']);
  });
});

test('on macOS the context menu is drawn by the page', async () => {
  test.skip(!mac, 'the page draws the app menu off macOS: the menu tests above cover it');
  const launch = await launchAsking();
  const { app, window, dataDir } = launch;
  const shell = await readySelectedSession(launch);
  // The app menu stays native: the page draws no title bar menu.
  await expect(window.locator('.titlebar-menu-top')).toHaveCount(0);
  for (const name of ['other', 'third']) {
    await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name]);
    await expect(sessionRow(window, name)).toBeVisible();
  }
  await sessionRow(window, 'shell').click();
  await expect(terminalFocused(window)).toHaveCount(1);
  await stubQuestion(app, null);

  // Ctrl+click is the secondary click: it shows the menu and leaves the selection.
  await sessionRow(window, 'other').locator('.session-name').click({ modifiers: ['Control'] });
  await expect(contextMenu(window)).toBeVisible();
  expect(await contextLabels(window)).toEqual(['Rename…', 'Split Session', 'Split With', 'Move to Workspace', 'Close Session', 'Claude Sessions']);
  await expect(sessionRow(window, 'other')).toHaveClass(/context-target/);
  expect(await selectedSession(window)).toBe(shell);
  await screenshot(window, 'context-menu-macos');
  await window.keyboard.press('Escape');
  await expect(contextMenu(window)).toHaveCount(0);
  await expect(terminalFocused(window)).toHaveCount(1);

  // A right-click shows it too, and its item runs: an idle shell closes without a question.
  await rightClickSession(window, 'other');
  await contextItem(window, 'Close Session').click();
  await expect(sessionRow(window, 'other')).toHaveCount(0);
  await sessionRow(window, 'third').locator('.session-name').click({ modifiers: ['Control'] });
  await contextItem(window, 'Close Session').click();
  await expect(sessionRow(window, 'third')).toHaveCount(0);
  await expect(contextMenu(window)).toHaveCount(0);
  expect(await sessionNames(dataDir)).toEqual(['shell']);
  expect(await asked(app)).toEqual([]);
});

test.describe('closing a session with helpers', () => {
  /** The question for closing `name`, which has two helpers and nothing running. */
  const helpersQuestion = (name: string): Asked => ({
    message: `Close session "${name}"?`,
    detail: 'This session has 2 helper sessions. Close them too?',
    buttons: 'Close All/Close Only This Session/Cancel',
    sheet: true,
  });

  /** `session new` in the default workspace, run as an agent in `caller` when given. */
  function newSession(dataDir: string, name: string, caller?: string): Promise<Session> {
    return mindalJson<Session>(
      dataDir,
      ['session', 'new', '--workspace', 'default', '--name', name],
      caller ? { MINDAL_SESSION_ID: caller } : {},
    );
  }

  /** `lead` with a helper and the helper's own helper, made as agents make them. */
  async function makeTree(window: Page, dataDir: string, lead: string): Promise<Session[]> {
    const parent = await newSession(dataDir, lead);
    const child = await newSession(dataDir, `${lead}-helper`, parent.id);
    const grand = await newSession(dataDir, `${lead}-subhelper`, child.id);
    expect(child.parent).toBe(parent.id);
    expect(grand.parent).toBe(child.id);
    await expect(sessionRow(window, grand.name)).toBeVisible();
    return [parent, child, grand];
  }

  const parents = async (dataDir: string): Promise<Record<string, string | null>> =>
    Object.fromEntries(
      (await mindalJson<Session[]>(dataDir, ['session', 'list'])).map((s) => [s.name, s.parent]),
    );

  test('asks by ×, context menu and shortcut; Cancel, Close Only This Session and Close All', async () => {
    const launch = await launchAsking({ pageMenu: true });
    const { app, window, dataDir } = launch;
    const shell = await readySelectedSession(launch);
    const [, helper, subhelper] = await makeTree(window, dataDir, 'lead');
    await sessionRow(window, 'shell').click();
    await screenshot(window, 'close-helpers-before');

    // The ×: asks with the count and the three buttons, also though nothing runs; Cancel keeps all.
    await stubQuestion(app, 2);
    await clickSessionClose(window, 'lead');
    await expect.poll(() => asked(app)).toEqual([helpersQuestion('lead')]);
    await windowRoundTrip(window);
    expect(await sessionNames(dataDir)).toEqual(['shell', 'lead', 'lead-helper', 'lead-subhelper']);
    await expect(window.locator('.error-bar')).toBeHidden();

    // The context menu: Close Only This Session closes it alone; its helper moves up a level with
    // the helper's own helper still under it.
    await stubQuestion(app, 1);
    await rightClickSession(window, 'lead');
    await contextItem(window, 'Close Session').click();
    await expect(sessionRow(window, 'lead')).toHaveCount(0);
    expect(await asked(app)).toEqual([helpersQuestion('lead'), helpersQuestion('lead')]);
    expect(await sessionNames(dataDir)).toEqual(['shell', 'lead-helper', 'lead-subhelper']);
    expect(await parents(dataDir)).toEqual({ shell: null, 'lead-helper': null, 'lead-subhelper': helper!.id });
    expect(await selectedSession(window)).toBe(shell);
    await screenshot(window, 'close-helpers-only-this');

    // The shortcut on a new tree's selected parent: Close All (the default) closes all three; the
    // selection lands on a session outside it.
    const tree = await makeTree(window, dataDir, 'boss');
    await sessionRow(window, 'boss').click();
    await expect(terminalFocused(window)).toHaveCount(1);
    await stubQuestion(app, 0);
    await pressCloseShortcut(window);
    await expect(sessionRow(window, 'boss')).toHaveCount(0);
    for (const s of tree) await expect(sessionRow(window, s.name)).toHaveCount(0);
    expect((await asked(app)).at(-1)).toEqual(helpersQuestion('boss'));
    expect(await asked(app)).toHaveLength(3);
    // Close All is the default; Cancel, the last of three buttons, is what Esc or an abort answers.
    expect(await choices(app)).toEqual(Array(3).fill({ defaultId: 0, cancelId: 2, noLink: true }));
    expect(await sessionNames(dataDir)).toEqual(['shell', 'lead-helper', 'lead-subhelper']);
    // 'boss' was the last block in the list: the selection lands on the row before it.
    expect(await selectedSession(window)).toBe(subhelper!.id);
    await expect(window.locator('.error-bar')).toBeHidden();
    await screenshot(window, 'close-helpers-all');
  });

  test('Close All by the × closes a parent, its helper and the helper of its helper', async () => {
    const launch = await launchAsking();
    const { app, window, dataDir } = launch;
    const shell = await readySelectedSession(launch);
    const tree = await makeTree(window, dataDir, 'lead');
    // The selection is in the tree (its deepest helper): it lands outside it.
    await sessionRow(window, 'lead-subhelper').click();
    await stubQuestion(app, 0);
    await clickSessionClose(window, 'lead');
    for (const s of tree) await expect(sessionRow(window, s.name)).toHaveCount(0);
    expect(await asked(app)).toEqual([helpersQuestion('lead')]);
    expect(await sessionNames(dataDir)).toEqual(['shell']);
    expect(await selectedSession(window)).toBe(shell);
  });
});
