// Choosing the shell in the window: `mindal settings set terminal.shell <zsh>` through the app's
// shim makes new sessions from the window run zsh (its prompt, its folder after `cd`, Split Session
// in that folder running zsh too), while the session started before keeps its bash. On Windows (run
// by CI only): `terminal.shell: cmd` gives a cmd.exe session that runs a command, and a
// `--shell git-bash` session (when Git Bash is installed) follows `cd` as a Windows path and runs
// `mindal session list` typed in it.
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join, win32 } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  expectTerminalText,
  launchApp,
  literal,
  mindal,
  mindalJson,
  readySelectedSession,
  removeTempDir,
  screenshot,
  selectedSession,
  sessionRow,
  shownPanes,
  tempDir,
  terminalText,
  typeCommand,
  type LaunchedApp,
  windows,
} from './helpers';

const mac = process.platform === 'darwin';
/** New Session and Split Session as Playwright presses them. */
const NEW_SESSION_KEY = mac ? 'Meta+T' : 'Control+Shift+T';
const SPLIT_KEY = mac ? 'Meta+Backslash' : 'Control+Shift+Digit5';
/** The prompt the temp home's `.zshrc` sets, at the end of the terminal text (`zsh% `). */
const ZSH_PROMPT_AT_END = /zsh% ?$/;
/** Prints `shell=zsh` in zsh, `shell=bash` in bash. */
const WHICH_SHELL = 'echo "shell=${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"';

/** zsh's full path (macOS/Linux), or null when it is not installed. */
function findZsh(): string | null {
  if (windows) return null;
  try {
    return execFileSync('/bin/sh', ['-c', 'command -v zsh'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

/** Git for Windows' `bash.exe` in the folders Mindal looks in first, or null (Windows only). */
function findGitBash(): string | null {
  if (!windows) return null;
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  const candidates = roots.filter((root): root is string => !!root).map((root) => win32.join(root, 'Git', 'bin', 'bash.exe'));
  if (process.env.LOCALAPPDATA) candidates.push(win32.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
  return candidates.find((file) => existsSync(file)) ?? null;
}

const zsh = findZsh();

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

/** The `terminal.shell` the app uses now (main's settings, read once the core saw the file). */
function shellSetting(window: Page): Promise<string> {
  // In the page, `window` is the page's global (the parameter only types the call).
  return window.evaluate(async () => {
    const api = (window as unknown as { mindal: { invoke<T>(method: string): Promise<T> } }).mindal;
    const state = await api.invoke<{ settings: { values: { terminal: { shell: string } } } }>('app.state');
    return state.settings.values.terminal.shell;
  });
}

/** `mindal settings set terminal.shell <value>` through the app's shim; waits until the app uses it. */
async function setShell(launch: LaunchedApp, value: string): Promise<void> {
  const result = await mindal(launch.dataDir, ['settings', 'set', 'terminal.shell', value]);
  expect(result.code, result.stderr).toBe(0);
  await expect.poll(() => shellSetting(launch.window)).toBe(value);
}

/** A session as `mindal session list` gives it. */
async function sessionOf(dataDir: string, id: string): Promise<Session | undefined> {
  return (await mindalJson<Session[]>(dataDir, ['session', 'list'])).find((s) => s.id === id);
}

/** Presses New Session and returns the new session (selected) once it differs from `before`. */
async function newSessionFromWindow(launch: LaunchedApp, before: string): Promise<string> {
  await launch.window.keyboard.press(NEW_SESSION_KEY);
  await expect.poll(() => selectedSession(launch.window)).not.toBe(before);
  return (await selectedSession(launch.window))!;
}

test('terminal.shell set through the shim: a new session from the window runs zsh with its prompt and folder, Split Session opens there in zsh, the older session keeps bash', async () => {
  test.skip(windows, 'zsh is a macOS/Linux shell');
  test.skip(zsh === null, 'zsh is not installed');
  // Ubuntu's /etc/zsh/zshrc runs compinit, which may stop at a question about insecure folders.
  launched = await launchApp({ env: { skip_global_compinit: '1' } });
  const { window, dataDir } = launched;
  // zsh reads the temp home's .zshrc through Mindal's integration (no ZDOTDIR is set).
  writeFileSync(join(dataDir, 'home', '.zshrc'), "PS1='zsh%# '\n");
  const first = await readySelectedSession(launched);

  await setShell(launched, zsh!);

  // A new session from the window runs zsh and follows the setting (no own shell).
  const z = await newSessionFromWindow(launched, first);
  await expectTerminalText(window, z, ZSH_PROMPT_AT_END);
  await typeCommand(launched, WHICH_SHELL);
  await expectTerminalText(window, z, /^shell=zsh$/m);
  expect(await sessionOf(dataDir, z)).toMatchObject({ mode: 'shell', shell: null });

  // Its folder follows `cd` (zsh's OSC 7 through the integration).
  const dir = tempDir('mindal-e2e-zsh-cwd-');
  extraDirs.push(dir);
  await typeCommand(launched, `cd '${dir}'`);
  await expect.poll(async () => (await sessionOf(dataDir, z))?.cwd).toBe(dir);
  await expectTerminalText(window, z, ZSH_PROMPT_AT_END);
  await screenshot(window, 'shell-choice-zsh');

  // Split Session opens a focused pane in that folder, running zsh as well.
  await window.keyboard.press(SPLIT_KEY);
  await expect.poll(async () => (await shownPanes(window)).length).toBe(2);
  const split = (await shownPanes(window))[1]!;
  await expect.poll(() => selectedSession(window)).toBe(split);
  expect(await sessionOf(dataDir, split)).toMatchObject({ cwd: dir, mode: 'shell', shell: null });
  await expectTerminalText(window, split, ZSH_PROMPT_AT_END);
  await typeCommand(launched, `${WHICH_SHELL}; pwd`);
  await expectTerminalText(window, split, /^shell=zsh$/m);
  // The narrow pane may wrap the long path.
  await expect.poll(async () => (await terminalText(window, split)).replace(/\n/g, '')).toContain(basename(dir));
  await screenshot(window, 'shell-choice-split');

  // The session started before the change still runs bash.
  expect((await mindal(dataDir, ['session', 'write', first, WHICH_SHELL])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', first, 'enter'])).code).toBe(0);
  await expect
    .poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', first])).text)
    .toMatch(/^shell=bash$/m);
});

test('Windows: terminal.shell cmd gives a new session from the window running cmd.exe', async () => {
  test.skip(!windows, 'cmd.exe is a Windows shell (this case runs in CI only)');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const first = await readySelectedSession(launched);

  await setShell(launched, 'cmd');
  const c = await newSessionFromWindow(launched, first);
  // cmd.exe's prompt: the folder and `>`.
  await expectTerminalText(window, c, /[A-Za-z]:\\[^\n]*> ?$/, 20_000);
  // `%OS%` is expanded by cmd.exe only (PowerShell would print it as typed).
  await typeCommand(launched, 'echo cmd-%OS%');
  await expectTerminalText(window, c, /^cmd-Windows_NT *$/m, 20_000);
  expect(await sessionOf(dataDir, c)).toMatchObject({ mode: 'shell', shell: null });
  await screenshot(window, 'shell-choice-cmd');
});

test('Windows: a git-bash session follows cd as a Windows path and runs mindal typed in it', async () => {
  test.skip(!windows, 'Git Bash is a Windows shell (this case runs in CI only)');
  test.skip(findGitBash() === null, 'Git Bash is not installed');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const first = await readySelectedSession(launched);

  const created = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'gitbash', '--shell', 'git-bash']);
  expect(created.shell).toBe('git-bash');
  await sessionRow(window, 'gitbash').click();
  await expect.poll(() => selectedSession(window)).toBe(created.id);
  // Git Bash's prompt ends with `$ ` (its own two-line prompt, or the temp home's `.bashrc`).
  await expectTerminalText(window, created.id, /\$ ?$/, 30_000);

  // `cd` to a folder given with forward slashes; the session's folder is its Windows path.
  const dir = tempDir('mindal-e2e-gbcd-');
  extraDirs.push(dir);
  const posixDir = dir.replace(/\\/g, '/');
  await typeCommand(launched, `cd '${posixDir}'`);
  const sameFolder = (path: string | undefined) => (path ?? '').replace(/\\/g, '/').toLowerCase();
  await expect.poll(async () => sameFolder((await sessionOf(dataDir, created.id))?.cwd), { timeout: 20_000 }).toBe(sameFolder(dir));
  expect((await sessionOf(dataDir, created.id))?.cwd).toMatch(/^[A-Z]:[\\/]/);

  // `mindal` typed in Git Bash (the POSIX shim, first on its PATH) lists the sessions.
  await expectTerminalText(window, created.id, /\$ ?$/, 20_000);
  await typeCommand(launched, 'mindal session list');
  await expectTerminalText(window, created.id, new RegExp(`^${literal(created.id)} +default +gitbash +running`, 'm'), 30_000);
  await expectTerminalText(window, created.id, new RegExp(`^${literal(first)} +default +`, 'm'));
  await screenshot(window, 'shell-choice-git-bash');
});
