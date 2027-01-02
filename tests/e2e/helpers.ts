// Shared E2E helpers: launch the built app in an isolated temp data folder, run its `mindal`
// shim, read what a session's terminal shows.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { _electron as electron, expect, type CDPSession, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import type { Viewer } from '../../src/core/types';
import { sessionOfFrameName } from '../../src/preload/messages';
import { sanitizedEnv } from '../test-env';

// Playwright loads tests as CommonJS here (no "type": "module"), so `__dirname` is used.
export const repoRoot = join(__dirname, '..', '..');
export const screenshotDir = join(repoRoot, 'test-results', 'screenshots');
export const windows = process.platform === 'win32';
export const mac = process.platform === 'darwin';

/**
 * On a developer's Mac the app's windows are invisible and never take the focus
 * (`background-windows.cjs`), so a run does not disturb the user. CI and
 * `MINDAL_TEST_SHOW_WINDOWS=1` use real windows.
 */
export const hiddenWindows = mac && !process.env.CI && process.env.MINDAL_TEST_SHOW_WINDOWS !== '1';
/** Why a test of the system's own focus or of full screen skips itself (`test.skip(hiddenWindows, …)`). */
export const NEEDS_REAL_WINDOWS = 'takes the focus or the screen: runs in CI and with MINDAL_TEST_SHOW_WINDOWS=1';

/**
 * Electron's arguments that start the built app. Everything in the tests that starts it uses them,
 * with Playwright or without: a plain `repoRoot` would show a window.
 */
export const APP_ARGS = [...(hiddenWindows ? ['-r', join(__dirname, 'background-windows.cjs')] : []), repoRoot];

/** New Session and Split Session as Playwright presses them. */
export const NEW_SESSION_KEY = mac ? 'Meta+T' : 'Control+Shift+T';
export const SPLIT_KEY = mac ? 'Meta+Backslash' : 'Control+Shift+Digit5';

/** Presses an app shortcut: `macKeys` on macOS, `otherKeys` on Windows and Linux. */
export async function pressShortcut(window: Page, macKeys: string, otherKeys: string): Promise<void> {
  await window.keyboard.press(mac ? macKeys : otherKeys);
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

/** How long a busy temp folder is tried again, ms. */
const REMOVE_RETRY_MS = 20_000;

/**
 * Removes a temp folder. Retries for a while: on Windows a shell that is still exiting can keep
 * the folder busy (EBUSY) just after the app has closed. `rmSync`'s own `maxRetries` does not
 * cover that: Node 22 throws at once when it cannot remove a busy folder.
 */
export function removeTempDir(path: string): void {
  const until = Date.now() + REMOVE_RETRY_MS;
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const busy = ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '');
      if (!busy || Date.now() > until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

/**
 * What Playwright says when a frame has no CDP session of its own (`about:blank`, a frame in the
 * app's process), or when the frame, its document or the window is gone meanwhile (`emulateFocusInFrames`).
 */
const FRAME_NOT_THERE =
  /does not have a separate CDP session|No target with given id|has been closed|has been detached|Target crashed|Page crashed|Execution context was destroyed|Unable to adopt element handle/;

/**
 * Makes the viewers' pages see their window as focused, as Playwright does for the app's own page:
 * a frame that runs in a process of its own is a CDP target of its own, which Playwright leaves out.
 * It stands for the window's focus alone: a page that is hidden or not the active one has no focus.
 */
function emulateFocusInFrames(app: ElectronApplication, window: Page): void {
  /**
   * Each frame's session with the emulation on. It lasts over the frame's reloads and is never
   * detached: that switches the emulation off, also when another session has it on.
   */
  const sessions = new WeakMap<Frame, Promise<CDPSession>>();
  const startEmulation = async (frame: Frame): Promise<CDPSession> => {
    const cdp = await window.context().newCDPSession(frame);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return cdp;
  };
  const emulation = (frame: Frame): Promise<CDPSession> => {
    const known = sessions.get(frame);
    if (known) return known;
    const session = startEmulation(frame);
    sessions.set(frame, session);
    const forget = (): void => void sessions.delete(frame);
    session.then((cdp) => cdp.on('close', forget), forget);
    return session;
  };
  /** Each frame's last run: a later one (a new page in the frame) does the work of those before it. */
  const lastRun = new WeakMap<Frame, number>();
  const emulate = async (frame: Frame): Promise<void> => {
    if (frame === window.mainFrame()) return;
    const run = (lastRun.get(frame) ?? 0) + 1;
    lastRun.set(frame, run);
    try {
      // Once more: the first try may be an earlier run's, made before the frame had a process of its own.
      await emulation(frame).catch(() => emulation(frame));
      const element = await frame.frameElement();
      const name = await element.evaluate((iframe: HTMLIFrameElement) => (iframe.checkVisibility({ visibilityProperty: true }) ? iframe.name : ''));
      // A viewer's frame alone: main's name for the app's own page is empty.
      if (sessionOfFrameName(name) === null || (await focusedFrameName(app)) !== name) return;
      // Main gave this frame the focus while its window had none, and Chromium does not tell it
      // again, so the frame takes it itself. A frame that main does not have as the focused one is
      // the app's business: helping it would hide a page that never got the keyboard. Main's answer
      // is one round trip old here, in which the focus may still move on. The check in the frame and
      // the step are one: a page that has the focus by now is left alone, and a field that the page
      // has focused stays its active element.
      await frame.evaluate(() => {
        if (!document.hasFocus()) self.focus(); // `window` is the Playwright page here, for TypeScript
      });
    } catch (error) {
      // The frame or its page is gone, or the frame has no session. Any other error fails the test.
      if (frame.isDetached() || window.isClosed() || lastRun.get(frame) !== run) return;
      if (!FRAME_NOT_THERE.test(String(error))) throw error;
    }
  };
  // A frame gets a process of its own, and with it a session, only with its first real page.
  window.on('frameattached', emulate);
  window.on('framenavigated', emulate);
}

/** The name of the frame that main has as the focused one (`viewerFrameName` for a viewer's), null without one. */
function focusedFrameName(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(({ BrowserWindow }) => {
    for (const { webContents } of BrowserWindow.getAllWindows()) {
      try {
        // Only the app's main window has viewers: another window's frame has no such name.
        if (webContents.focusedFrame?.name) return webContents.focusedFrame.name;
      } catch {
        // The frame is gone meanwhile.
      }
    }
    return null;
  });
}

/** Launches the built app; `args` are extra arguments of its command line. */
export async function launchApp(options: { dataDir?: string; env?: Record<string, string>; args?: string[] } = {}): Promise<LaunchedApp> {
  const dataDir = options.dataDir ?? tempDir('mindal-e2e-');
  const removeDataDir = () => {
    if (!options.dataDir) removeTempDir(dataDir);
  };
  let app: ElectronApplication;
  try {
    app = await electron.launch({ args: [...APP_ARGS, ...(options.args ?? [])], env: isolatedEnv(dataDir, options.env) });
  } catch (error) {
    removeDataDir();
    throw error;
  }
  let window: Page;
  try {
    window = await app.firstWindow();
    if (hiddenWindows) emulateFocusInFrames(app, window);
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
      await app.close();
      removeDataDir();
    },
  };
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

/** The text Copy gives (`webContents.copy()`, as the menu's role does it), the user's clipboard put back. */
export async function copied(app: ElectronApplication): Promise<string> {
  return app.evaluate(async ({ BrowserWindow, clipboard }) => {
    const saved = await clipboard.readText();
    try {
      await clipboard.writeText('nothing copied');
      BrowserWindow.getAllWindows()[0]!.webContents.copy();
      let text = 'nothing copied';
      for (let i = 0; i < 40 && text === 'nothing copied'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        text = await clipboard.readText();
      }
      return text;
    } finally {
      await clipboard.writeText(saved);
    }
  });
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
