// Shared E2E helpers: launch the built app in an isolated temp data folder, run its `mindal`
// shim, read what a session's terminal shows.
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { sanitizedEnv } from '../test-env';

// Playwright loads tests as CommonJS here (no "type": "module"), so `__dirname` is used.
export const repoRoot = join(__dirname, '..', '..');
export const screenshotDir = join(repoRoot, 'test-results', 'screenshots');
/**
 * The sessions' shell in E2E: no login files; its rc file is the temp home's `.bashrc`, which sets
 * the prompt `$ `. Not `--norc`: Mindal replaces it with `--rcfile`, and Debian/Ubuntu's bash then
 * still reads /etc/bash.bashrc, which sets its own prompt; `~/.bashrc` runs after it.
 */
export const TEST_SHELL = '/bin/bash --noprofile';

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
  env.SHELL = '/bin/bash';
  delete env.ZDOTDIR;
  delete env.BASH_ENV;
  delete env.ENV;
  env.MINDAL_DATA_DIR = dataDir;
  env.MINDAL_TEST_AUTO_CONFIRM = '1';
  env.MINDAL_TEST_SHELL = TEST_SHELL;
  env.BASH_SILENCE_DEPRECATION_WARNING = '1'; // macOS's bash 3.2 notice
  return { ...env, ...extra };
}

/** A new temp folder (realpath: macOS reports /private/var/… for the temp folder). */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export async function launchApp(options: { dataDir?: string; env?: Record<string, string> } = {}): Promise<LaunchedApp> {
  const dataDir = options.dataDir ?? tempDir('mindal-e2e-');
  const removeDataDir = () => {
    if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true });
  };
  let app: ElectronApplication;
  try {
    app = await electron.launch({ args: [repoRoot], env: isolatedEnv(dataDir, options.env) });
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
 * `env` adds variables (e.g. `MINDAL_SESSION_ID`, to act as an agent in that session).
 */
export function mindal(dataDir: string, args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(join(dataDir, 'bin', 'mindal'), args, { env: { ...sanitizedEnv(), ...env } }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

/** `mindal … --json`, expecting success. */
export async function mindalJson<T>(dataDir: string, args: string[], env: Record<string, string> = {}): Promise<T> {
  const result = await mindal(dataDir, [...args, '--json'], env);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as T;
}

interface MindalDebug {
  terminalText(session: string): string[] | null;
  selected(): string | null;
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
  await expectTerminalText(launch.window, id!, /\$ $/);
  return id!;
}
