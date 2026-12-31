// Shared E2E helpers: launch the built app in an isolated temp data folder, run its `mindal`
// shim, read what a session's terminal shows.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import type { Overlay, Viewer } from '../../src/core/types';
import type { OverlayDebug } from '../../src/renderer/overlay';
import { checkHostsEnded, endHosts } from '../leftovers';
import { TestProcesses } from '../processes';
import { sanitizedEnv } from '../test-env';

// Playwright loads tests as CommonJS here (no "type": "module"), so `__dirname` is used.
export const repoRoot = join(__dirname, '..', '..');
export const screenshotDir = join(repoRoot, 'test-results', 'screenshots');
export const windows = process.platform === 'win32';
export const mac = process.platform === 'darwin';

/** New Session and Split Session as Playwright presses them. */
export const NEW_SESSION_KEY = mac ? 'Meta+T' : 'Control+Shift+T';
export const SPLIT_KEY = mac ? 'Meta+Backslash' : 'Control+Shift+Digit5';

/** Presses an app shortcut: `macKeys` on macOS, `otherKeys` on Windows and Linux. */
export async function pressShortcut(window: Page, macKeys: string, otherKeys: string): Promise<void> {
  await window.keyboard.press(mac ? macKeys : otherKeys);
}

/** A key sent from main (`webContents.sendInputEvent`), as the OS's would come: it reaches the focused frame. */
export function sendKey(app: ElectronApplication, key: { keyCode: string; modifiers: string[] }): Promise<void> {
  return app.evaluate(({ BrowserWindow }, { keyCode, mods }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    const modifiers = mods as Electron.KeyboardInputEvent['modifiers'];
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }, { keyCode: key.keyCode, mods: key.modifiers });
}

/** Close Session as `sendKey` takes it on this OS. */
export const CLOSE_SESSION = mac ? { keyCode: 'W', modifiers: ['meta'] } : { keyCode: 'W', modifiers: ['control', 'shift'] };

/** Whether main sees a viewer frame (a frame but the app page's own) with the keyboard focus. */
export function frameFocused(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }) => {
    const frame = BrowserWindow.getAllWindows()[0]!.webContents.focusedFrame;
    return frame !== null && frame.parent !== null;
  });
}

/** PowerShell 7's `pwsh.exe` on PATH (Windows). */
function findPwsh(): string {
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    const file = join(dir, 'pwsh.exe');
    if (dir && existsSync(file)) return file;
  }
  throw new Error('pwsh.exe (PowerShell 7) is not on PATH: Windows E2E runs its sessions in it');
}

/**
 * The sessions' shell in E2E. macOS/Linux: bash without login files; its rc file is the temp
 * home's `.bashrc`, which sets the prompt `$ `. Not `--norc`: Mindal replaces it with `--rcfile`,
 * and Debian/Ubuntu's bash then still reads /etc/bash.bashrc, which sets its own prompt;
 * `~/.bashrc` runs after it. Windows: PowerShell 7, the shell Mindal picks there, without
 * profiles; its prompt is the default `PS <folder>> `.
 */
export function testShell(): string {
  return windows ? `"${findPwsh()}" -NoLogo -NoProfile` : '/bin/bash --noprofile';
}

/**
 * The test shell's prompt, as a RegExp source: `$ `, or pwsh's `PS <folder>> ` (Windows; ConPTY
 * may leave out the trailing space).
 */
export const PROMPT = windows ? 'PS [^\\n]*> ?' : '\\$ ';
/** The prompt as `mindal session read` gives it (trailing spaces trimmed), as a RegExp source. */
export const PROMPT_READ = windows ? 'PS [^\\n]*>' : '\\$';
/** A terminal text that ends with the prompt. */
export const PROMPT_AT_END = new RegExp(`${PROMPT}$`);
/**
 * A terminal text that ends with the prompt, which a narrow terminal (a split pane) may wrap:
 * on Windows pwsh's long `PS <folder>> ` takes several rows (a folder holds no `>`).
 */
export const PROMPT_AT_END_WRAPPED = windows ? /PS [^>]*> ?$/ : PROMPT_AT_END;

/** `text` as a RegExp source that matches it literally. */
export function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
  dataDir: string;
  close(): Promise<void>;
}

/**
 * Environment for the app: the test's own data folder, no variables leaked from a parent Mindal,
 * Claude Code or dev server, and a temp home folder (`<dataDir>/home`) with bash as the login
 * shell, so the login-environment capture and the default workspace never use the user's own
 * home and startup files.
 */
export function isolatedEnv(dataDir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env = sanitizedEnv();
  const home = join(dataDir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.bashrc'), "PS1='$ '\n");
  env.HOME = home;
  // Windows: `os.homedir()` (the default workspace's folder) reads USERPROFILE.
  if (windows) env.USERPROFILE = home;
  env.SHELL = '/bin/bash';
  delete env.ZDOTDIR;
  delete env.BASH_ENV;
  delete env.ENV;
  env.MINDAL_DATA_DIR = dataDir;
  // The sidebar's context menu reads Claude's session folder: never the real one.
  env.CLAUDE_CONFIG_DIR = join(dataDir, 'claude');
  // `mindal setup codex` writes Codex's hooks there: never the real `~/.codex`.
  env.CODEX_HOME = join(dataDir, 'codex');
  env.MINDAL_TEST_AUTO_CONFIRM = '1';
  // Notifications are recorded in main, never shown (`globalThis.mindalTestNotifications`).
  env.MINDAL_TEST_NOTIFICATIONS = '1';
  env.MINDAL_TEST_SHELL = testShell();
  env.BASH_SILENCE_DEPRECATION_WARNING = '1'; // macOS's bash 3.2 notice
  return { ...env, ...extra };
}

/**
 * A new temp folder, by its real path: macOS reports /private/var/… for the temp folder, and
 * Windows' temp folder may have a short 8.3 name (`RUNNER~1`) that shells show in full.
 */
export function tempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Removes a temp folder. Retries for a while: on Windows a shell that is still exiting can keep
 * the folder busy (EBUSY) just after the app has closed.
 */
export function removeTempDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

/** Launches the app from `out/`, or a packaged one: its `executable`. */
export async function launchApp(options: { dataDir?: string; env?: Record<string, string>; executable?: string } = {}): Promise<LaunchedApp> {
  const dataDir = options.dataDir ?? tempDir('mindal-e2e-');
  const removeDataDir = () => {
    if (!options.dataDir) removeTempDir(dataDir);
  };
  let app: ElectronApplication;
  try {
    const { executable: executablePath } = options;
    app = await electron.launch({ ...(executablePath ? { executablePath, args: [] } : { args: [repoRoot] }), env: isolatedEnv(dataDir, options.env) });
  } catch (error) {
    removeDataDir();
    throw error;
  }
  let window: Page;
  try {
    window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
  } catch (error) {
    await app.close().catch(() => {});
    removeDataDir();
    throw error;
  }
  return {
    app,
    window,
    dataDir,
    async close() {
      const child = app.process();
      await app.close();
      // One that was killed could not end them.
      if (child.signalCode === null) checkHostsEnded(dataDir);
      else await endHosts(dataDir);
      removeDataDir();
    },
  };
}

/**
 * Ends the app with a signal (default: as a crash does). The programs of its sessions go on: the
 * test launches it again on the same data folder, or ends them with `endHosts`.
 */
export async function killApp({ app }: LaunchedApp, signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
  // Not `app.process()`: on Windows Playwright starts the app through cmd.exe, and that is the shell.
  const pid = await app.evaluate(() => process.pid);
  const exited = app.waitForEvent('close');
  const processes = new TestProcesses();
  processes.note(pid);
  processes.signal(pid, signal);
  await exited;
}

/** A question that the replaced message box was asked, whether it was on a window, and whether that was to be seen. */
export interface AskedQuestion {
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number | undefined;
  cancelId: number | undefined;
  onWindow: boolean;
  isShown: boolean;
}

/**
 * Replaces the native message box in main: it records each question and answers with the button
 * `response`, or, with null, waits for `answerQuestion`.
 */
export function stubMessageBox(app: ElectronApplication, response: number | null): Promise<void> {
  return app.evaluate(({ dialog, BrowserWindow }, answer) => {
    const g = globalThis as { asked?: AskedQuestion[]; answerPending?: (response: number) => void };
    const asked = (g.asked ??= []);
    dialog.showMessageBox = ((...args: unknown[]) => {
      const { message, detail = '', buttons = [], defaultId, cancelId } = args.at(-1) as Electron.MessageBoxOptions;
      const window = args.length > 1 ? (args[0] as Electron.BrowserWindow) : BrowserWindow.getAllWindows()[0]!;
      asked.push({ message, detail, buttons, defaultId, cancelId, onWindow: args.length > 1, isShown: window.isVisible() && !window.isMinimized() });
      if (answer !== null) return Promise.resolve({ response: answer, checkboxChecked: false });
      return new Promise((resolve) => {
        g.answerPending = (r) => resolve({ response: r, checkboxChecked: false });
      });
    }) as typeof dialog.showMessageBox;
  }, response);
}

export function askedQuestions(app: ElectronApplication): Promise<AskedQuestion[]> {
  return app.evaluate(() => (globalThis as { asked?: AskedQuestion[] }).asked ?? []);
}

/** Answers the question that waits (`stubMessageBox(app, null)`); the app may be gone before this has an answer. */
export async function answerQuestion(app: ElectronApplication, response: number): Promise<void> {
  await app.evaluate((_electron, r) => (globalThis as { answerPending?: (response: number) => void }).answerPending?.(r), response).catch(() => {});
}

export async function screenshot(window: Page, name: string): Promise<void> {
  mkdirSync(screenshotDir, { recursive: true });
  await window.screenshot({ path: join(screenshotDir, `${name}.png`) });
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs the app's `mindal` shim (`<dataDir>/bin/mindal`) from outside the app, as a user would;
 * `env` adds variables (e.g. `MINDAL_SESSION_ID`, to act as an agent in that session). On Windows
 * it runs what `mindal.cmd` runs (Electron as Node with the bundled CLI and the data folder):
 * Node starts a `.cmd` only through cmd.exe, whose quoting would change the arguments. Sessions
 * there run `mindal.cmd` itself. `input` is its stdin (empty when not given), e.g. the status line
 * JSON for `bar report`. `CODEX_HOME` is `<dataDir>/codex`, as in the app (`isolatedEnv()`).
 * `cwd` is the folder it runs in (a relative path argument is resolved against it).
 */
export function mindal(dataDir: string, args: string[], env: Record<string, string> = {}, input?: string, cwd?: string): Promise<CliResult> {
  const [file, fileArgs, shimEnv]: [string, string[], Record<string, string>] = windows
    ? [require('electron') as unknown as string, [join(repoRoot, 'out', 'cli', 'mindal.js'), ...args], { ELECTRON_RUN_AS_NODE: '1', MINDAL_DATA_DIR: dataDir }]
    : [join(dataDir, 'bin', 'mindal'), args, {}];
  // `sanitizedEnv()` drops CODEX_HOME: `setup codex` would write the real ~/.codex without it.
  const codexHome = { CODEX_HOME: join(dataDir, 'codex') };
  return new Promise((resolve) => {
    const child = execFile(file, fileArgs, { cwd, env: { ...sanitizedEnv(), ...codexHome, ...shimEnv, ...env } }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
    child.stdin?.end(input ?? '');
  });
}

/** `mindal … --json`, expecting success. */
export async function mindalJson<T>(dataDir: string, args: string[], env: Record<string, string> = {}): Promise<T> {
  const result = await mindal(dataDir, [...args, '--json'], env);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as T;
}

/** `window.mindalDebug` (src/renderer/main.ts). */
interface MindalDebug {
  terminalText(session: string): string[] | null;
  selected(): string | null;
  /** How many snapshots the session's view has taken (null when the window has not opened it). */
  attaches(session: string): number | null;
  terminalSize(session: string): { cols: number; rows: number } | null;
  /** A session's bar text, by default the selected session's ('' when hidden or not opened). */
  bar(session?: string): string;
  /** The sessions shown side by side, left to right. */
  panes(): string[];
  /** The shown panes' widths in CSS px, left to right. */
  paneWidths(): number[];
  /** The font, text size and background colour of the session's terminal (null when the window has not opened it). */
  look(session: string): TerminalLook | null;
  /** The session's viewer as the window shows it, null without one (or when the window has not opened the session). */
  viewer(session: string): ViewerDebug | null;
  /** The session's viewer as the window's state knows it (also for a session it has not opened), null without one. */
  knownViewer(session: string): Viewer | null;
  /** What runs over the session as the window shows it, by default over the selected one; null without one. */
  overlay(session?: string): OverlayDebug | null;
  /** The session's overlay as the window's state knows it (also for a session it does not show), null without one. */
  knownOverlay(session: string): Overlay | null;
}

/** A viewer in the window (`mindal view open`): on screen or not, the strip's name, the frame's `src` and `sandbox`, its error panel and focus. */
export interface ViewerDebug {
  shown: boolean;
  label: string;
  src: string | null;
  sandbox: string;
  /** The error panel's text while it is shown (the page could not be loaded), else null. */
  failure: string | null;
  /** Whether the keyboard focus is in the viewer (its frame or its strip). */
  focused: boolean;
}

/** The session's viewer as the window shows it (null without one, or when the window has not opened the session). */
export function viewerState(window: Page, session: string): Promise<ViewerDebug | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.viewer(id), session);
}

/** The session's viewer as the window's state knows it, shown or not (null without one). */
export function knownViewer(window: Page, session: string): Promise<Viewer | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.knownViewer(id), session);
}

/**
 * What runs over the session as the window shows it (null without one, or when the window has not
 * opened the session). Its `id` in place of a session's reads its terminal (`terminalText`, `terminalSize`).
 */
export function overlayState(window: Page, session: string): Promise<OverlayDebug | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.overlay(id), session);
}

/** The session's overlay as the window's state knows it, shown or not (null without one). */
export function knownOverlay(window: Page, session: string): Promise<Overlay | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.knownOverlay(id), session);
}

/** The frame of a session's viewer, for locators inside the page. */
export function viewerFrame(window: Page, session: string) {
  return window.frameLocator(`.pane[data-session="${session}"] .viewer-frame`);
}

export interface TerminalLook {
  fontFamily: string;
  fontSize: number;
  background: string;
}

/** The font, text size and background of the session's terminal in the window (null when not opened). */
export function terminalLook(window: Page, session: string): Promise<TerminalLook | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.look(id), session);
}

/** The ID of the session selected in the window. */
export function selectedSession(window: Page): Promise<string | null> {
  return window.evaluate(() => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.selected());
}

/** What the session's terminal in the window shows (null when the window has not opened it). */
export async function terminalText(window: Page, session: string): Promise<string> {
  const lines = await window.evaluate(
    (id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.terminalText(id),
    session,
  );
  return lines === null ? '' : lines.join('\n');
}

/** The columns and rows of the session's terminal in the window (null when the window has not opened it). */
export function terminalSize(window: Page, session: string): Promise<{ cols: number; rows: number } | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.terminalSize(id), session);
}

/** The rows of the session's terminal in the window (0 when the window has not opened it). */
export async function terminalRows(window: Page, session: string): Promise<number> {
  return (await terminalSize(window, session))?.rows ?? 0;
}

/** A session's bar text as the window shows it, by default the selected session's ('' when hidden). */
export function barText(window: Page, session?: string): Promise<string> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.bar(id ?? undefined), session ?? null);
}

/** A session's bar under its pane, by default the focused pane's (the selected session's). */
export function sessionBar(window: Page, session?: string) {
  return window.locator(session === undefined ? '.pane.focused .session-bar' : `.pane[data-session="${session}"] .session-bar`);
}

/** The sessions the terminal area shows side by side, left to right. */
export function shownPanes(window: Page): Promise<string[]> {
  return window.evaluate(() => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.panes());
}

/** The shown panes' widths in CSS px, left to right. */
export function paneWidths(window: Page): Promise<number[]> {
  return window.evaluate(() => (window as unknown as { mindalDebug: MindalDebug }).mindalDebug.paneWidths());
}

/** Waits until the session's terminal in the window matches. */
export async function expectTerminalText(window: Page, session: string, pattern: RegExp, timeout = 10_000): Promise<void> {
  await expect.poll(() => terminalText(window, session), { timeout }).toMatch(pattern);
}

/** The sidebar row of a session, by its name. */
export function sessionRow(window: Page, name: string) {
  return window.locator('.session', { has: window.locator('.session-name', { hasText: new RegExp(`^${name}$`) }) });
}

/** The sidebar group of a workspace, by its name. */
export function workspaceGroup(window: Page, name: string) {
  return window.locator('.workspace', { has: window.locator('.workspace-name', { hasText: new RegExp(`^${name}$`) }) });
}

/** Types a command line into the focused terminal and presses Enter. */
export async function typeCommand(launch: LaunchedApp, command: string): Promise<void> {
  await launch.window.keyboard.type(command);
  await launch.window.keyboard.press('Enter');
}

/** The selected session's ID once its terminal shows the shell prompt. */
export async function readySelectedSession(launch: LaunchedApp): Promise<string> {
  await expect(launch.window.locator('.session.selected')).toBeVisible({ timeout: 15_000 });
  const id = await selectedSession(launch.window);
  expect(id).toMatch(/^s_/);
  // The selected session may be a narrow split pane (after a relaunch): its prompt may wrap.
  await expectTerminalText(launch.window, id!, PROMPT_AT_END_WRAPPED, windows ? 20_000 : 10_000);
  return id!;
}
