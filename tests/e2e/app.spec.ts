// The window with its sidebar and terminals: first launch, typing, Shift+Enter's bytes, heavy
// output and resync, sessions created by the CLI from inside a session, rename and close, new
// sessions and workspaces, one instance per data folder, a dropped file and navigation away from
// the app.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import {
  expectTerminalText,
  isolatedEnv,
  launchApp,
  literal,
  mindalJson,
  PROMPT,
  PROMPT_AT_END,
  PROMPT_READ,
  readySelectedSession,
  screenshot,
  selectedSession,
  sessionRow,
  tempDir,
  terminalText,
  typeCommand,
  workspaceGroup,
  type LaunchedApp,
  windows,
} from './helpers';

/** A command that prints the numbers 1 to `n`, one per line, then `end-of-output`. */
function countTo(n: number): string {
  // pwsh: one write of the whole text (its formatter would print the numbers one by one, slowly).
  return windows ? `[Console]::Write(((1..${n}) -join [char]10) + [char]10); echo end-of-output` : `seq 1 ${n}; echo end-of-output`;
}

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Checks that the numbers the session's terminal shows are consecutive: nothing lost or doubled. */
async function expectConsecutiveNumbers(launch: LaunchedApp, session: string): Promise<void> {
  const lines = (await launch.window.evaluate((s) => (window as unknown as { mindalDebug: { terminalText(s: string): string[] } }).mindalDebug.terminalText(s), session)) ?? [];
  const numbers = lines.filter((l) => /^\d+$/.test(l)).map(Number);
  expect(numbers.length).toBeGreaterThan(1000);
  for (let i = 1; i < numbers.length; i++) expect(numbers[i]).toBe(numbers[i - 1]! + 1);
}

test('first launch shows the default workspace with its shell selected; typing runs commands', async () => {
  launched = await launchApp();
  const { window } = launched;

  await expect(workspaceGroup(window, 'default')).toBeVisible();
  await expect(sessionRow(window, 'shell')).toHaveClass(/selected/);
  const id = await readySelectedSession(launched);

  await typeCommand(launched, 'echo hi');
  await expectTerminalText(window, id, /^hi$/m);
  // The same text is in main's terminal, which agents read.
  const { text } = await mindalJson<{ text: string }>(launched.dataDir, ['session', 'read', id]);
  expect(text).toMatch(/^hi$/m);
  // The default workspace is in the test's temp home folder, never the real one.
  const [workspace] = await mindalJson<Workspace[]>(launched.dataDir, ['workspace', 'list']);
  expect(workspace?.cwd).toBe(join(launched.dataDir, 'home'));
  await screenshot(window, 'app-first-launch');
});

test('Shift+Enter sends ESC CR to the program; Enter still sends CR', async () => {
  test.skip(windows, 'stty and cat -v: POSIX tools');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  // Raw mode: `cat -v` shows every byte it gets (ESC as `^[`, CR as `^M`), on one line (after
  // `cat-ready`'s column: raw mode turns off output processing, so its newline is a bare LF).
  await typeCommand(launched, 'stty raw -echo; echo cat-ready; cat -v');
  await expectTerminalText(window, id, /^cat-ready$/m);

  await window.keyboard.press('Shift+Enter');
  await expectTerminalText(window, id, /\n *\^\[\^M$/);
  await window.keyboard.press('Enter');
  // Exactly ESC CR, then CR: no second CR from Shift+Enter's keypress.
  await expectTerminalText(window, id, /\ncat-ready\n *\^\[\^M\^M$/);
  const { text } = await mindalJson<{ text: string }>(dataDir, ['session', 'read', id]);
  expect(text).toMatch(/^ *\^\[\^M\^M$/m);
  await screenshot(window, 'app-shift-enter');
});

test('heavy output reaches the window complete and in order', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  await typeCommand(launched, countTo(300000));
  await expectTerminalText(window, id, new RegExp(`^299999\n300000\nend-of-output\n${PROMPT}$`, 'm'), 30_000);
  const { text } = await mindalJson<{ text: string }>(dataDir, ['session', 'read', id, '--lines', '4']);
  expect(text).toMatch(new RegExp(`^299999\n300000\nend-of-output\n${PROMPT_READ}$`));
  // Nothing lost or doubled between the snapshot and the batches (this much output stays under
  // the resync limit: the next test forces a resync).
  await expectConsecutiveNumbers(launched, id);
});

test('output the window cannot keep up with is resynced from a snapshot, complete and in order', async () => {
  // Low flow-control limits: output piles up past the limit while the window parses a batch.
  // ConPTY (Windows) sends output in smaller pieces, spread out: lower limits still overflow.
  const [maxPending, maxUnacked] = windows ? ['1024', '256'] : ['16384', '1024'];
  launched = await launchApp({ env: { MINDAL_TEST_MAX_PENDING_CHARS: maxPending, MINDAL_TEST_MAX_UNACKED_CHARS: maxUnacked } });
  const { window } = launched;
  const id = await readySelectedSession(launched);
  await typeCommand(launched, countTo(200000));
  await expectTerminalText(window, id, new RegExp(`^199999\n200000\nend-of-output\n${PROMPT}$`, 'm'), 30_000);
  const attaches = await window.evaluate((s) => (window as unknown as { mindalDebug: { attaches(s: string): number | null } }).mindalDebug.attaches(s), id);
  expect(attaches).toBeGreaterThan(1);
  await expectConsecutiveNumbers(launched, id);
});

test('a session created by the CLI from inside a session appears in the sidebar', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);

  await typeCommand(launched, 'mindal session new --workspace default --name worker');
  await expect(sessionRow(window, 'worker')).toBeVisible({ timeout: 15_000 });
  // `session new` printed the new ID in the shell; the selection stayed.
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  const worker = sessions.find((s) => s.name === 'worker')!;
  expect(worker.owner).toBe(shell);
  await expectTerminalText(window, shell, new RegExp(`^${worker.id}$`, 'm'));
  expect(await selectedSession(window)).toBe(shell);

  // Opening it shows its own terminal.
  await sessionRow(window, 'worker').click();
  await expect(sessionRow(window, 'worker')).toHaveClass(/selected/);
  await expectTerminalText(window, worker.id, PROMPT_AT_END);
  await expect(window.locator(`.terminal-view[data-session="${shell}"]`)).toBeHidden();
  await expect(window.locator(`.terminal-view[data-session="${worker.id}"]`)).toBeVisible();
  await screenshot(window, 'app-cli-session');
});

test('sessions and workspaces are renamed and closed from the sidebar', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await mindalJson(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'worker']);
  await expect(sessionRow(window, 'worker')).toBeVisible();

  // Rename a session: double-click, type, Enter.
  await sessionRow(window, 'worker').locator('.session-name').dblclick();
  const input = window.locator('.session .rename-input');
  await expect(input).toBeFocused();
  await input.fill('builder');
  await input.press('Enter');
  await expect(sessionRow(window, 'builder')).toBeVisible();
  await expect(sessionRow(window, 'worker')).toHaveCount(0);
  let sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => s.name).sort()).toEqual(['builder', 'shell']);

  // Esc cancels a rename.
  await sessionRow(window, 'builder').locator('.session-name').dblclick();
  await window.locator('.session .rename-input').fill('ignored');
  await window.locator('.session .rename-input').press('Escape');
  await expect(sessionRow(window, 'builder')).toBeVisible();

  // Rename the workspace.
  await workspaceGroup(window, 'default').locator('.workspace-name').dblclick();
  await window.locator('.workspace-row .rename-input').fill('main');
  await window.locator('.workspace-row .rename-input').press('Enter');
  await expect(workspaceGroup(window, 'main')).toBeVisible();
  const workspaces = await mindalJson<Workspace[]>(dataDir, ['workspace', 'list']);
  expect(workspaces.map((ws) => ws.name)).toEqual(['main']);
  await screenshot(window, 'app-renamed');

  // Close the selected session with its close button: the session that takes its place is selected.
  await sessionRow(window, 'shell').click(); // the renames' double-clicks selected `builder`
  await expect(sessionRow(window, 'shell')).toHaveClass(/selected/);
  expect(await selectedSession(window)).toBe(shell);
  await sessionRow(window, 'shell').hover();
  await sessionRow(window, 'shell').locator('.close').click();
  await expect(sessionRow(window, 'shell')).toHaveCount(0);
  await expect(sessionRow(window, 'builder')).toHaveClass(/selected/);
  sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => s.name)).toEqual(['builder']);
  expect(await selectedSession(window)).toBe(sessions[0]!.id);

  // Closing the last workspace empties the window.
  await workspaceGroup(window, 'main').locator('.workspace-row').hover();
  await workspaceGroup(window, 'main').locator('.workspace-row .close').click();
  await expect(window.locator('.workspace')).toHaveCount(0);
  await expect(window.locator('.terminal-empty')).toBeVisible();
  expect(await mindalJson<Workspace[]>(dataDir, ['workspace', 'list'])).toEqual([]);
  await screenshot(window, 'app-closed');
});

test('new sessions and workspaces from the sidebar', async () => {
  const projects = tempDir('mindal-e2e-pick-');
  extraDirs.push(projects);
  const folder = join(projects, 'project-x');
  mkdirSync(folder);
  launched = await launchApp({ env: { MINDAL_TEST_PICK_FOLDER: folder } });
  const { window, dataDir } = launched;
  const first = await readySelectedSession(launched);

  // + on the workspace: a new shell there, selected.
  await workspaceGroup(window, 'default').locator('.add-session').click();
  await expect(sessionRow(window, 'shell-2')).toHaveClass(/selected/);
  const second = await readySelectedSession(launched);
  expect(second).not.toBe(first);

  // + in the header: the folder picker, a workspace named after the folder with a shell in it.
  await window.locator('.new-workspace').click();
  await expect(workspaceGroup(window, 'project-x')).toBeVisible();
  const third = await readySelectedSession(launched);
  await expect(workspaceGroup(window, 'project-x').locator('.session.selected')).toBeVisible();
  await typeCommand(launched, windows ? '(Get-Location).Path' : 'pwd');
  await expectTerminalText(window, third, new RegExp(`^${literal(folder)}$`, 'm'));
  const workspaces = await mindalJson<Workspace[]>(dataDir, ['workspace', 'list']);
  expect(workspaces.find((ws) => ws.name === 'project-x')?.cwd).toBe(folder);
  await screenshot(window, 'app-new-workspace');
});

test('a second launch on the same data folder shows the first one\'s window and exits', async () => {
  launched = await launchApp();
  await readySelectedSession(launched);
  const windowState = () =>
    launched!.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      return w ? { minimized: w.isMinimized(), visible: w.isVisible() } : null;
    });
  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.minimize());
  await expect.poll(windowState).toMatchObject({ minimized: true });
  const electronPath = require('electron') as unknown as string;
  const second = spawn(electronPath, [join(__dirname, '..', '..')], { env: isolatedEnv(launched.dataDir), stdio: 'ignore' });
  const code = await new Promise<number | null>((resolve) => second.on('exit', (c) => resolve(c)));
  expect(code).toBe(0);
  // The first instance brought its window back.
  await expect.poll(windowState).toEqual({ minimized: false, visible: true });
  // The first instance still serves its sessions.
  const sessions = await mindalJson<Session[]>(launched.dataDir, ['session', 'list']);
  expect(sessions).toHaveLength(1);
  await expect(launched.window.locator('.session.selected')).toBeVisible();
});

test('a file dropped on the terminal types its quoted path; the window never leaves the app page', async () => {
  launched = await launchApp();
  const { window } = launched;
  const id = await readySelectedSession(launched);
  const appUrl = window.url();
  expect(appUrl).toMatch(/\/renderer\/index\.html$/);

  const dir = tempDir('mindal-e2e-drop-');
  extraDirs.push(dir);
  const file = join(dir, "it's a file.txt");
  writeFileSync(file, 'dropped-content\n');

  await window.keyboard.type('cat '); // pwsh: Get-Content
  // A file input gives the page a File backed by the file on disk, as a real drop does.
  await window.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'e2e-drop-input';
    input.hidden = true;
    document.body.appendChild(input);
  });
  await window.setInputFiles('#e2e-drop-input', file);
  await window.evaluate(() => {
    const input = document.getElementById('e2e-drop-input') as HTMLInputElement;
    const data = new DataTransfer();
    data.items.add(input.files![0]!);
    input.remove();
    const target = document.querySelector('.terminal-view:not([hidden]) .xterm-screen')!;
    const over = new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true });
    target.dispatchEvent(over);
    if (!over.defaultPrevented) throw new Error('dragover was not cancelled');
    const drop = new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
    target.dispatchEvent(drop);
    if (!drop.defaultPrevented) throw new Error('drop was not cancelled');
  });
  // Quoted for the shell: `'\''` for a quote in POSIX shells, `''` in PowerShell.
  const quoted = `'${file.replace(/'/g, windows ? "''" : `'\\''`)}'`;
  // (A long path wraps: the rows are joined.)
  await expect.poll(async () => (await terminalText(window, id)).replace(/\n/g, '')).toMatch(new RegExp(`${PROMPT}cat ${literal(quoted)}$`));
  await window.keyboard.press('Enter');
  await expectTerminalText(window, id, /^dropped-content$/m);

  // Navigation the page starts (what a file dropped outside the terminal would do) is cancelled,
  // and the window keeps showing the session's output.
  const other = join(dir, 'other.html');
  writeFileSync(other, '<p>other</p>');
  await window.evaluate((url) => {
    location.href = url;
  }, pathToFileURL(other).href);
  await typeCommand(launched, 'echo still-here');
  await expectTerminalText(window, id, /^still-here$/m);
  // (Playwright's locators would wait for the cancelled navigation to finish.)
  expect(await window.evaluate(() => [location.href, document.getElementById('sidebar') !== null])).toEqual([appUrl, true]);
});

test('the wheel over a program that tracks the mouse sends one wheel report per two rows scrolled', async () => {
  test.skip(process.platform === 'win32', 'cat -v and stty');
  launched = await launchApp();
  const { window } = launched;
  const id = await readySelectedSession(launched);
  await typeCommand(launched, 'echo size-$(stty size)');
  await expectTerminalText(window, id, /^size-\d+ \d+$/m);
  const rows = Number(/^size-(\d+) /m.exec(await terminalText(window, id))![1]);
  // Wheel reports (SGR encoding) arrive as input: `cat -v` prints them as ^[[<64;col;rowM (up) and
  // ^[[<65;col;rowM (down).
  await typeCommand(launched, "printf '\\033[?1000h\\033[?1006h'; stty -echo -icanon; cat -v");
  const box = await window.locator('.terminal-view:not([hidden]) .xterm-screen').boundingBox();
  expect(box).not.toBeNull();
  await window.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  const rowHeight = box!.height / rows;
  const reports = async (button: number) => (await terminalText(window, id)).replace(/\n/g, '').split(`^[[<${button};`).length - 1;

  // One large event: several reports, where xterm.js alone sends one.
  await window.mouse.wheel(0, rowHeight * 12);
  await expect.poll(() => reports(65)).toBe(6);
  // A trackpad (small steps): they add up, nothing slowed down further.
  for (let i = 0; i < 16; i++) await window.mouse.wheel(0, rowHeight / 2);
  await expect.poll(() => reports(65)).toBe(10);
  await window.mouse.wheel(0, -rowHeight * 6);
  await expect.poll(() => reports(64)).toBe(3);
  await window.keyboard.press('Control+c');
});
