// The app's lifecycle: closing the window keeps Mindal and its sessions running; quitting and
// starting again restores workspaces, sessions, their output and locks; a crashed window reloads
// with its sessions intact; a corrupted state file is reset with a message.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import { checkHostsEnded } from '../leftovers';
import {
  expectTerminalText,
  killApp,
  launchApp,
  mindal,
  mindalJson,
  PROMPT_AT_END,
  readySelectedSession,
  screenshot,
  screenshotDir,
  selectedSession,
  sessionRow,
  tempDir,
  terminalSize,
  terminalText,
  typeCommand,
  workspaceGroup,
  type LaunchedApp,
  windows,
  removeTempDir,
} from './helpers';

/** An exec session's command that runs for ten minutes (exec sessions run in cmd.exe on Windows). */
const LONG_RUNNING = windows ? 'ping -n 600 127.0.0.1' : 'sleep 600';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

const SEPARATOR = /── restarted · \d{4}-\d{2}-\d{2} \d{2}:\d{2} ──/;

function windowState(app: ElectronApplication): Promise<{ visible: boolean; minimized: boolean; count: number }> {
  return app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows();
    const win = all[0];
    return { visible: win?.isVisible() ?? false, minimized: win?.isMinimized() ?? false, count: all.length };
  });
}

/** Waits until the window is closed the way this OS closes it: hidden, or minimized on Linux. */
async function expectClosed(app: ElectronApplication): Promise<void> {
  if (process.platform === 'linux') await expect.poll(async () => (await windowState(app)).minimized).toBe(true);
  else await expect.poll(async () => (await windowState(app)).visible).toBe(false);
}

test('closing the window keeps Mindal and its sessions running', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await expect.poll(async () => (await windowState(app)).visible).toBe(true);

  // The window's close button (or Alt+F4) closes the window, not the app.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expectClosed(app);
  expect((await windowState(app)).count).toBe(1);

  // The CLI still answers, and the session still runs commands.
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.find((s) => s.id === shell)?.state).toBe('running');
  expect((await mindal(dataDir, ['session', 'write', shell, 'echo while-hidden'])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', shell, 'enter'])).code).toBe(0);
  await expect
    .poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', shell])).text)
    .toMatch(/^while-hidden$/m);

  // The dock icon (macOS) or a second launch shows the window again, with what happened meanwhile.
  await app.evaluate(({ app: electronApp }) => {
    electronApp.emit(process.platform === 'darwin' ? 'activate' : 'second-instance');
  });
  // A minimized window counts as visible, and on Linux the window manager restores it after
  // `restore()` returns: wait for both.
  await expect.poll(async () => windowState(app)).toEqual({ visible: true, minimized: false, count: 1 });
  await expectTerminalText(window, shell, /^while-hidden$/m);
  await screenshot(window, 'lifecycle-shown-again');
});

/** What the replaced quit question was asked: the question and whether it was a sheet on the window. */
interface Asked {
  question: string;
  sheet: boolean;
}

/**
 * Replaces the native message box in main: it records each question and answers `response`
 * (0 Quit, 1 Cancel), or, with null, waits for `answerPending(response)`.
 */
function stubQuitQuestion(app: ElectronApplication, response: number | null): Promise<void> {
  return app.evaluate(({ dialog }, answer) => {
    const g = globalThis as { asked?: Asked[]; answerPending?: (response: number) => void };
    const asked = (g.asked ??= []);
    dialog.showMessageBox = ((...args: unknown[]) => {
      const options = args.at(-1) as Electron.MessageBoxOptions;
      asked.push({ question: `${options.message} [${options.buttons?.join('/')}]`, sheet: args.length > 1 });
      if (answer !== null) return Promise.resolve({ response: answer, checkboxChecked: false });
      return new Promise((resolve) => {
        g.answerPending = (r) => resolve({ response: r, checkboxChecked: false });
      });
    }) as typeof dialog.showMessageBox;
  }, response);
}

function askedQuestions(app: ElectronApplication): Promise<Asked[]> {
  return app.evaluate(() => (globalThis as { asked?: Asked[] }).asked ?? []);
}

test('closing a full-screen window leaves full screen, then hides it (macOS)', async () => {
  test.skip(process.platform !== 'darwin', 'macOS full screen');
  launched = await launchApp();
  const { app } = launched;
  await readySelectedSession(launched);
  const fullScreen = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFullScreen());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setFullScreen(true));
  await expect.poll(fullScreen, { timeout: 10_000 }).toBe(true);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect.poll(async () => (await windowState(app)).visible, { timeout: 10_000 }).toBe(false);
  expect(await fullScreen()).toBe(false);
});

test('quitting with running sessions asks first; Cancel keeps everything running', async () => {
  const dataDir = tempDir('mindal-e2e-quit-');
  extraDirs.push(dataDir);
  // Without the test switch, so the question is asked; the native dialog is replaced in main.
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  const { app } = launched;
  await readySelectedSession(launched);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--exec', LONG_RUNNING]);
  const question = '2 sessions are running. Quit? [Quit/Cancel]';
  const quit = () => app.evaluate(({ app: electronApp }) => electronApp.quit());

  // The window is shown: a sheet on it. Cancel.
  await stubQuitQuestion(app, 1);
  await quit();
  await expect.poll(() => askedQuestions(app)).toEqual([{ question, sheet: true }]);
  // Still running: the CLI answers and the window is there.
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => s.state)).toEqual(['running', 'running']);
  expect((await windowState(app)).visible).toBe(true);

  // The window is closed (hidden, or minimized on Linux): an app dialog, not a sheet on it. Cancel.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expectClosed(app);
  await quit();
  await expect.poll(() => askedQuestions(app)).toEqual([
    { question, sheet: true },
    { question, sheet: false },
  ]);

  // A second quit while the question is open is ignored; then Quit: the app saves and exits.
  await stubQuitQuestion(app, null);
  await quit();
  await expect.poll(async () => (await askedQuestions(app)).length).toBe(3);
  await quit();
  expect(await askedQuestions(app)).toHaveLength(3);
  const exited = app.waitForEvent('close');
  await app
    .evaluate(() => (globalThis as { answerPending?: (response: number) => void }).answerPending?.(0))
    .catch(() => {});
  await exited;
  launched = null;
  expect((await mindal(dataDir, ['workspace', 'list'])).code).toBe(4);
  expect(existsSync(join(dataDir, 'state.json'))).toBe(true);
});

test('a termination signal quits without asking, saves and leaves the programs running', async () => {
  test.skip(process.platform === 'win32', 'POSIX signals');
  const dataDir = tempDir('mindal-e2e-signal-');
  extraDirs.push(dataDir);
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  const { app } = launched;
  const shell = await readySelectedSession(launched);
  await typeCommand(launched, 'echo before-signal');
  await expectTerminalText(launched.window, shell, /^before-signal$/m);
  // A question would never be answered: the app would not exit.
  await stubQuitQuestion(app, null);

  await killApp(launched, 'SIGTERM');
  launched = null;
  expect((await mindal(dataDir, ['workspace', 'list'])).code).toBe(4);
  expect(existsSync(join(dataDir, 'state.json'))).toBe(true);
  expect(readFileSync(join(dataDir, 'history', `${shell}.snap`), 'utf8')).toContain('before-signal');

  launched = await launchApp({ dataDir });
  expect(await readySelectedSession(launched)).toBe(shell);
  expect(await terminalText(launched.window, shell)).toMatch(/^\$ echo before-signal\nbefore-signal\n\$ $/);
});

test('the shutdown of the system stops the programs', async () => {
  test.skip(process.platform === 'win32', "Windows uses the window's session-end");
  const dataDir = tempDir('mindal-e2e-shutdown-');
  extraDirs.push(dataDir);
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  await readySelectedSession(launched);
  const { app } = launched;
  const exited = app.waitForEvent('close');
  await app.evaluate(({ powerMonitor }) => void powerMonitor.emit('shutdown', { preventDefault: () => {} })).catch(() => {});
  await exited;
  launched = null;
  checkHostsEnded(dataDir);
});

test('quitting and starting again restores workspaces, sessions, output and locks', async () => {
  const dataDir = tempDir('mindal-e2e-restart-');
  extraDirs.push(dataDir);
  launched = await launchApp({ dataDir });
  let { window } = launched;
  const shell = await readySelectedSession(launched);
  await typeCommand(launched, 'echo before-restart');
  await expectTerminalText(window, shell, /^before-restart$/m);

  // A second workspace, an exec session still running at the quit, and a session an agent locked.
  const demo = await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'demo']);
  const exec = await mindalJson<Session>(dataDir, [
    'session', 'new', '--workspace', 'demo', '--name', 'server', '--exec', windows ? `echo exec-output& ${LONG_RUNNING} >nul` : "sh -c 'echo exec-output; sleep 600'",
  ]);
  const worker = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'demo', '--name', 'worker'], {
    MINDAL_SESSION_ID: shell,
  });
  expect(worker.userInput).toBe('locked');
  await expect
    .poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', exec.id])).text)
    .toMatch(/exec-output/);
  await expect(sessionRow(window, 'worker')).toBeVisible();

  // Quit (the test switch answers the confirmation), then start again on the same data folder.
  await launched.close();
  launched = null;
  // Everything stopped: the CLI finds no Mindal.
  expect((await mindal(dataDir, ['workspace', 'list'])).code).toBe(4);
  launched = await launchApp({ dataDir });
  window = launched.window;

  await expect(workspaceGroup(window, 'default')).toBeVisible({ timeout: 15_000 });
  await expect(workspaceGroup(window, 'demo')).toBeVisible();
  const workspaces = await mindalJson<Workspace[]>(dataDir, ['workspace', 'list']);
  expect(workspaces.map((w) => w.id)).toEqual([expect.stringMatching(/^ws_/), demo.id]);
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => s.id)).toEqual([shell, exec.id, worker.id]);

  // The shell: its previous output, the separator, and a new shell that works.
  expect(await selectedSession(window)).toBe(shell);
  await expectTerminalText(window, shell, SEPARATOR);
  await expectTerminalText(window, shell, PROMPT_AT_END);
  const restored = await terminalText(window, shell);
  expect(restored).toMatch(/^before-restart$/m);
  expect(restored.indexOf('before-restart')).toBeLessThan(restored.search(SEPARATOR));
  await typeCommand(launched, 'echo after-restart');
  await expectTerminalText(window, shell, /^after-restart$/m);
  await screenshot(window, 'lifecycle-restored-shell');

  // The exec session: its output, then exited because of the restart (no program runs).
  expect(sessions.find((s) => s.id === exec.id)).toMatchObject({ state: 'exited', exitCode: null });
  await sessionRow(window, 'server').click();
  await expectTerminalText(window, exec.id, /Session exited: the app was restarted/);
  expect(await terminalText(window, exec.id)).toMatch(/exec-output/);
  await screenshot(window, 'lifecycle-restored-exec');

  // The locked session is still locked, with a new shell.
  expect(sessions.find((s) => s.id === worker.id)).toMatchObject({ state: 'running', userInput: 'locked', owner: shell });
  await sessionRow(window, 'worker').click();
  await expect(window.locator(`.terminal-view[data-session="${worker.id}"] .lock-line`)).toBeVisible();
  await expectTerminalText(window, worker.id, SEPARATOR);
  await screenshot(window, 'lifecycle-restored-locked');
});

// After a renderer crash Playwright's page stays "Target crashed" although main reloads the same
// window, so the reloaded window is driven from main: its renderer through `executeJavaScript`,
// keys through `sendInputEvent`, the screenshot through `capturePage`.

/** Runs `expression` in the window's renderer (from main); rejects while it is not loaded. */
function inWindow<T>(app: ElectronApplication, expression: string): Promise<T> {
  return app.evaluate(
    ({ BrowserWindow }, code) => BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(code) as Promise<T>,
    expression,
  );
}

/** What the reloaded window shows of a session (empty while it is not up yet). */
async function reloadedTerminalText(app: ElectronApplication, session: string): Promise<string> {
  const lines = await inWindow<string[] | null>(
    app,
    `window.mindalDebug ? window.mindalDebug.terminalText(${JSON.stringify(session)}) : null`,
  ).catch(() => null);
  return lines === null ? '' : lines.join('\n');
}

/** Types a command line into the reloaded window's focused terminal and presses Enter. */
async function typeInWindow(app: ElectronApplication, command: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, text) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    for (const ch of text) contents.sendInputEvent({ type: 'char', keyCode: ch });
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    contents.sendInputEvent({ type: 'char', keyCode: '\r' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  }, command);
}

async function screenshotFromMain(app: ElectronApplication, name: string): Promise<void> {
  const png = await app.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0]!.webContents.capturePage()).toPNG().toString('base64'),
  );
  mkdirSync(screenshotDir, { recursive: true });
  writeFileSync(join(screenshotDir, `${name}.png`), Buffer.from(png, 'base64'));
}

test('a crashed window reloads; sessions keep running with their output', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await typeCommand(launched, 'echo before-crash');
  await expectTerminalText(window, shell, /^before-crash$/m);
  const second = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'second']);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
  // The reloaded window selects the same session and shows its earlier output again (from a
  // snapshot of the session's screen, which kept running).
  await expect.poll(() => reloadedTerminalText(app, shell), { timeout: 15_000 }).toMatch(/^before-crash$/m);
  expect(await inWindow<string | null>(app, 'window.mindalDebug.selected()')).toBe(shell);
  await expect.poll(() => reloadedTerminalText(app, shell)).toMatch(PROMPT_AT_END);
  await typeInWindow(app, 'echo after-crash');
  await expect.poll(() => reloadedTerminalText(app, shell)).toMatch(/^after-crash$/m);
  // Both sessions are still the same running sessions; the sidebar lists them.
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => [s.id, s.state])).toEqual([
    [shell, 'running'],
    [second.id, 'running'],
  ]);
  expect(await inWindow<number>(app, "document.querySelectorAll('#sidebar .session').length")).toBe(2);
  await screenshotFromMain(app, 'lifecycle-after-crash');
});

test('a reloaded window shows the sessions with their output again and goes on with new output', async () => {
  launched = await launchApp();
  const { window } = launched;
  const shell = await readySelectedSession(launched);
  await typeCommand(launched, 'echo before-reload');
  await expectTerminalText(window, shell, /^before-reload$/m);
  await window.reload();
  await expectTerminalText(window, shell, /^before-reload$/m);
  await expectTerminalText(window, shell, PROMPT_AT_END);
  await window.locator('.terminal-view:not([hidden]) .xterm-helper-textarea').focus();
  await typeCommand(launched, 'echo after-reload');
  await expectTerminalText(window, shell, /^after-reload$/m);
});

test('a window that gets smaller while a terminal takes its screen shows that screen as it is', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await typeCommand(launched, 'echo before-attach');
  await expectTerminalText(window, shell, /^before-attach$/m);
  await expectTerminalText(window, shell, PROMPT_AT_END);
  const text = (await terminalText(window, shell)).trimEnd();
  const { rows } = (await terminalSize(window, shell))!;
  // As on a slow computer: the terminal has time for one piece of what it was given and goes on in
  // a timer (its parser stops after 12 ms); the timers wait here until the test runs them.
  await window.evaluate(() => {
    const page = globalThis as unknown as { runTimers(): void; endSlowness(): void };
    const { setTimeout: realTimeout, performance } = globalThis;
    const realNow = performance.now.bind(performance);
    let now = realNow();
    const held: Array<() => void> = [];
    page.runTimers = () => held.splice(0).forEach((run) => run());
    page.endSlowness = () => {
      globalThis.setTimeout = realTimeout;
      performance.now = realNow;
      page.runTimers();
    };
    performance.now = () => (now += 20);
    globalThis.setTimeout = ((run: () => void) => held.push(run)) as unknown as typeof globalThis.setTimeout;
  });
  // A new theme makes the terminal take the screen again. It is empty before it parses the screen.
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).code).toBe(0);
  await expect
    .poll(async () => {
      await window.evaluate(() => (globalThis as unknown as { runTimers(): void }).runTimers());
      return terminalText(window, shell);
    }, { intervals: [20], timeout: 10_000 })
    .toBe('');
  const height = await window.evaluate(() => innerHeight);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1200, 500));
  await expect.poll(() => window.evaluate(() => innerHeight)).toBeLessThan(height - 100);
  // The terminals fit in the frame after the one that sees the new size.
  await window.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
  expect(await terminalText(window, shell)).toBe('');
  await window.evaluate(() => (globalThis as unknown as { endSlowness(): void }).endSlowness());
  await expect.poll(async () => (await terminalSize(window, shell))!.rows).toBeLessThan(rows - 5);
  // Whatever the shell draws for the new size is there too.
  await window.waitForTimeout(1000);
  expect((await terminalText(window, shell)).trimEnd()).toBe(text);
});

test('a corrupted state file is kept aside; the app starts with the default workspace and says so', async () => {
  const dataDir = tempDir('mindal-e2e-corrupt-');
  extraDirs.push(dataDir);
  writeFileSync(join(dataDir, 'state.json'), '{"version": 1, "workspaces": [');
  launched = await launchApp({ dataDir });
  const { window } = launched;

  await expect(workspaceGroup(window, 'default')).toBeVisible({ timeout: 15_000 });
  await readySelectedSession(launched);
  const copies = readdirSync(dataDir).filter((f) => f.startsWith('state.json.corrupt-'));
  expect(copies).toHaveLength(1);
  const notice = window.locator('.notice-bar');
  await expect(notice).toBeVisible();
  await expect(notice.locator('.notice-text')).toHaveText(
    `The saved state was corrupted and has been reset. A copy was kept at ${join(dataDir, copies[0]!)}.`,
  );
  await screenshot(window, 'lifecycle-corrupt-state');

  // Dismissed, it stays gone after a reload.
  await notice.locator('.notice-dismiss').click();
  await expect(notice).toHaveCount(0);
  await window.reload();
  await readySelectedSession(launched);
  await expect(window.locator('.notice-bar')).toHaveCount(0);
  expect(existsSync(join(dataDir, copies[0]!))).toBe(true);
});
