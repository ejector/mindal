// The app's lifecycle: closing the window keeps Mindal and its sessions running; quitting and
// starting again restores workspaces, sessions, their output and locks; a crashed window reloads
// with its sessions intact; a corrupted state file is reset with a message.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  screenshot,
  screenshotDir,
  selectedSession,
  sessionRow,
  tempDir,
  terminalText,
  typeCommand,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
  await expect.poll(async () => (await windowState(app)).visible).toBe(true);
  expect((await windowState(app)).minimized).toBe(false);
  await expectTerminalText(window, shell, /^while-hidden$/m);
  await screenshot(window, 'lifecycle-shown-again');
});

test('quitting with running sessions asks first; Cancel keeps everything running', async () => {
  const dataDir = tempDir('mindal-e2e-quit-');
  extraDirs.push(dataDir);
  // Without the test switch, so the question is asked; the native dialog is replaced in main.
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  const { app } = launched;
  await readySelectedSession(launched);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--exec', 'sleep 600']);
  const answerWith = (response: number) =>
    app.evaluate(({ dialog }, answer) => {
      const asked = ((globalThis as { asked?: string[] }).asked ??= []);
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        asked.push(`${options.message} [${options.buttons?.join('/')}]`);
        return { response: answer, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }, response);
  const asked = () => app.evaluate(() => (globalThis as { asked?: string[] }).asked ?? []);

  await answerWith(1); // Cancel
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect.poll(asked).toEqual(['2 sessions are running. Quit? [Quit/Cancel]']);
  // Still running: the CLI answers and the window is there.
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => s.state)).toEqual(['running', 'running']);
  expect((await windowState(app)).visible).toBe(true);

  // Asked again, Quit: the app saves and exits.
  await answerWith(0);
  const exited = app.waitForEvent('close');
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await exited;
  launched = null;
  expect((await mindal(dataDir, ['workspace', 'list'])).code).toBe(4);
  expect(existsSync(join(dataDir, 'state.json'))).toBe(true);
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
    'session', 'new', '--workspace', 'demo', '--name', 'server', '--exec', "sh -c 'echo exec-output; sleep 600'",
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
  await expectTerminalText(window, shell, /\$ $/);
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
  // snapshot of main's terminal, which kept running).
  await expect.poll(() => reloadedTerminalText(app, shell), { timeout: 15_000 }).toMatch(/^before-crash$/m);
  expect(await inWindow<string | null>(app, 'window.mindalDebug.selected()')).toBe(shell);
  await expect.poll(() => reloadedTerminalText(app, shell)).toMatch(/\$ $/);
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
