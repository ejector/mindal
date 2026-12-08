// Closing a session or workspace from the window asks first while a program runs in it (the ×
// buttons, the Close Session shortcut); an idle shell closes at once, and the CLI never asks. The
// native question is replaced in main through `app.evaluate`, as in `lifecycle.spec.ts`.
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

/** The app without the test switch that answers questions, so the close question is asked. */
async function launchAsking(): Promise<LaunchedApp> {
  launched = await launchApp({ env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  return launched;
}

/** A question the replaced message box was asked, and whether it was a sheet on the window. */
interface Asked {
  message: string;
  detail: string;
  buttons: string;
  sheet: boolean;
}

/**
 * Replaces the native message box in main: it records each question and answers `response`
 * (0 Close, 1 Cancel), or leaves it open (`null`) until it is aborted, which answers Cancel, as
 * Electron's message box does. `blur` takes the focus from the page before answering, as a real
 * question does. Each answer is counted (`answered()`), and whether the window was shown when asked
 * (`shownWhenAsked()`).
 */
function stubQuestion(app: ElectronApplication, response: number | null, { blur = false } = {}): Promise<void> {
  return app.evaluate(
    ({ dialog, BrowserWindow }, { answer, blur }) => {
      const g = globalThis as { asked?: Asked[]; answered?: number; shown?: boolean[] };
      const asked = (g.asked ??= []);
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

  // The ×: asks; Cancel keeps the session.
  await stubQuestion(app, 1);
  await clickSessionClose(window, 'shell');
  await expect.poll(() => asked(app)).toEqual([sessionQuestion('shell')]);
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

test('closing a workspace asks while a program runs in one of its sessions', async () => {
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

  // Idle shells only: no question.
  await stubQuestion(app, null);
  await clickWorkspaceClose(window, 'quiet');
  await expect(workspaceGroup(window, 'quiet')).toHaveCount(0);
  const workspaces = await mindalJson<Workspace[]>(dataDir, ['workspace', 'list']);
  expect(workspaces.map((ws) => ws.name)).toEqual(['default']);
  expect(await asked(app)).toHaveLength(2);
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
