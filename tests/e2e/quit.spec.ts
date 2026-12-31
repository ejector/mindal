// Quitting: the question while programs run, and what its answers do. The native message box is
// replaced in main; a test that needs the answer later gives it with `answerQuestion`.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { readPid } from '../host-process';
import { checkHostsEnded, endHosts, leftovers } from '../leftovers';
import { TestProcesses } from '../processes';
import {
  answerQuestion,
  askedQuestions,
  expectTerminalText,
  killApp,
  launchApp,
  mac,
  mindal,
  mindalJson,
  readySelectedSession,
  removeTempDir,
  screenshot,
  sessionRow,
  stubMessageBox,
  tempDir,
  terminalText,
  typeCommand,
  windows,
  type LaunchedApp,
} from './helpers';

const [LEAVE, STOP, CANCEL] = [0, 1, 2];

let launched: LaunchedApp | null = null;
let dataDir = '';
const processes = new TestProcesses();

test.beforeEach(() => {
  dataDir = tempDir('mindal-e2e-quit-');
});

test.afterEach(async () => {
  try {
    if (launched) await stubMessageBox(launched.app, STOP).catch(() => {});
    await launched?.close();
    // What a test left running and did not find again.
    if (!launched) await endHosts(dataDir);
    await processes.endAll();
  } finally {
    launched = null;
    removeTempDir(dataDir);
  }
});

/** The app as it is for a user: it asks. */
async function launch(): Promise<LaunchedApp> {
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_AUTO_CONFIRM: '' } });
  return launched;
}

const quit = (app: ElectronApplication): Promise<void> => app.evaluate(({ app: electronApp }) => electronApp.quit());

/** The app exits because of what `action` does, and no Mindal answers any more. */
async function exits({ app }: LaunchedApp, action: () => Promise<unknown>): Promise<void> {
  const exited = app.waitForEvent('close');
  await action().catch(() => {});
  await exited;
  launched = null;
  expect((await mindal(dataDir, ['workspace', 'list'])).code).toBe(4);
}

/** Writes a program that counts, and leaves its PID in `<name>.pid`. */
function writeCounter(): void {
  writeFileSync(
    join(dataDir, 'home', 'count.cjs'),
    "require('fs').writeFileSync(process.argv[2] + '.pid', String(process.pid));\nlet n = 0;\nsetInterval(() => console.log(`tick ${++n}`), 50);\n",
  );
}

async function pidOf(name: string): Promise<number> {
  const file = join(dataDir, 'home', `${name}.pid`);
  await expect.poll(() => readPid(file), { timeout: 20_000 }).not.toBeNull();
  return processes.note(readPid(file), { commandLine: 'count.cjs' });
}

const newSession = (...args: string[]): Promise<Session> => mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', ...args]);
const ticks = (text: string): number[] => [...text.matchAll(/^tick (\d+) *$/gm)].map((match) => Number(match[1]));

test('asks while a program runs, on the window, which it shows for that; Cancel changes nothing', async () => {
  const { app, window } = await launch();
  await readySelectedSession(launched!);
  writeCounter();
  await newSession('--name', 'worker', '--exec', 'node count.cjs a');
  const pid = await pidOf('a');
  const question = {
    message: 'Quit Mindal?',
    detail:
      '"node" is still running in session "worker".\n\n' +
      'Leave Running: it goes on in the background, and you see it again when you open Mindal.\n\n' +
      'Stop: it ends now. Your sessions come back with their output when you open Mindal.',
    buttons: ['Leave Running', 'Stop', 'Cancel'],
    defaultId: LEAVE,
    cancelId: CANCEL,
    onWindow: true,
    isShown: true,
  };
  await stubMessageBox(app, null);
  await quit(app);
  await expect.poll(() => askedQuestions(app)).toEqual([question]);
  // A second quit while the question stands asks no second time, and shows the window again.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide());
  await quit(app);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(true);
  expect(await askedQuestions(app)).toHaveLength(1);
  await answerQuestion(app, CANCEL);

  // With the window closed: hidden, or minimized on Linux.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible() && !w.isMinimized())))
    .toBe(false);
  await stubMessageBox(app, CANCEL);
  await quit(app);
  await expect.poll(async () => (await askedQuestions(app)).length).toBe(2);
  // On Linux the window manager restores it a little later.
  expect((await askedQuestions(app))[1]).toEqual(process.platform === 'linux' ? { ...question, isShown: expect.any(Boolean) } : question);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible() && !w.isMinimized()))).toBe(true);

  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.map((s) => s.state)).toEqual(['running', 'running']);
  expect(processes.isAlive(pid)).toBe(true);
  await expect(sessionRow(window, 'worker')).toBeVisible();
});

test('Leave Running: the programs go on, also one that started while the question stood, and are there after the next start', async () => {
  const { app } = await launch();
  const shell = await readySelectedSession(launched!);
  writeCounter();
  await typeCommand(launched!, 'node count.cjs a');
  await expectTerminalText(launched!.window, shell, /^tick 10 *$/m, 20_000);
  const idle = await newSession('--name', 'idle');
  // An overlay is not counted, and goes with Mindal all the same.
  await mindalJson(dataDir, ['overlay', 'open', idle.id, 'node count.cjs over']);
  const over = await pidOf('over');
  // While a shell starts, a program of its startup files may run in it.
  await expect.poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', idle.id])).text.trim(), { timeout: 20_000 }).not.toBe('');
  await stubMessageBox(app, null);
  await quit(app);
  await expect
    .poll(async () => (await askedQuestions(app)).map((q) => q.detail.split('\n\n').filter((_, i) => i === 0 || i > 2)))
    .toEqual([['"node" is still running in session "shell".', 'Open overlays are closed in both cases, and their programs end.']]);
  // Mindal still works: an agent starts something meanwhile.
  const late = await newSession('--name', 'late', '--exec', 'node count.cjs b');
  const pids = [await pidOf('a'), await pidOf('b')];
  await exits(launched!, () => answerQuestion(app, LEAVE));
  expect(processes.alive(pids)).toEqual(pids);
  await processes.untilEnded([over]);

  const { window } = await launch();
  await expect(window.locator('.session.selected')).toBeVisible({ timeout: 15_000 });
  const before = ticks(await terminalText(window, shell)).length;
  await expect.poll(async () => ticks(await terminalText(window, shell)).length, { timeout: 15_000 }).toBeGreaterThan(before + 20);
  const text = await terminalText(window, shell);
  expect(ticks(text)).toEqual(ticks(text).map((_, i) => i + 1));
  await screenshot(window, 'quit-left-running');
  for (const { id } of [idle, late]) {
    expect((await mindalJson<{ text: string }>(dataDir, ['session', 'read', id])).text).not.toContain('──');
  }
  expect(text).not.toContain('──');
  expect(processes.alive(pids)).toEqual(pids);
});

test('Stop: no process is left, a job in the background included, and the sessions are restored', async () => {
  const { app } = await launch();
  const shell = await readySelectedSession(launched!);
  writeCounter();
  // Its prompt is there again: only the job runs.
  await typeCommand(launched!, windows ? "Start-Job { Set-Location $using:PWD; node count.cjs a } | Out-Null; 'started'" : 'nohup node count.cjs a >/dev/null 2>&1 & echo started');
  await expectTerminalText(launched!.window, shell, /^started *$/m, 20_000);
  const worker = await newSession('--name', 'worker', '--exec', 'node count.cjs b');
  const pids = [await pidOf('a'), await pidOf('b')];
  // It writes its PID before it prints anything.
  await expect.poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', worker.id])).text, { timeout: 20_000 }).toMatch(/^tick 1 *$/m);
  await stubMessageBox(app, STOP);
  await exits(launched!, () => quit(app));
  await expect.poll(() => processes.alive(pids)).toEqual([]);
  checkHostsEnded(dataDir);
  expect(await leftovers(dataDir)).toEqual([]);

  const { window } = await launch();
  await expectTerminalText(window, shell, /^started *$[^]*── restarted · /m, 20_000);
  await sessionRow(window, 'worker').click();
  await expectTerminalText(window, worker.id, /^tick 1 *$[^]*── restarted · [^]*Session exited: the app was restarted/m);
  await screenshot(window, 'quit-stopped');
});

test('with idle shells only it asks nothing, also with the window closed, and nothing stays in the background', async () => {
  const { app } = await launch();
  await readySelectedSession(launched!);
  const { id } = await newSession();
  await expect.poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', id])).text.trim(), { timeout: 20_000 }).not.toBe('');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  // A question would never be answered: the app would not exit.
  await stubMessageBox(app, null);
  await exits(launched!, () => quit(app));
  checkHostsEnded(dataDir);
  expect(await leftovers(dataDir)).toEqual([]);
});

test('Quit in the menu asks the same question, and a page that hangs does not keep it from being asked', async () => {
  const { app, window } = await launch();
  await readySelectedSession(launched!);
  writeCounter();
  await newSession('--name', 'worker', '--exec', 'node count.cjs a');
  const pid = await pidOf('a');
  await stubMessageBox(app, CANCEL);
  // The menu that the page draws has it off macOS only; there it is in the app's own menu, whose
  // items nobody but the system can click.
  if (mac) await quit(app);
  else {
    await window.locator('.titlebar-menu-top', { hasText: /^File$/ }).click();
    await window.locator('.titlebar-dropdown .titlebar-menu-entry', { hasText: /^(Quit|Exit)/ }).click();
  }
  await expect.poll(async () => (await askedQuestions(app)).map((q) => q.message)).toEqual(['Quit Mindal?']);
  await app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('for (;;);').catch(() => {}));
  await stubMessageBox(app, STOP);
  await exits(launched!, () => quit(app));
  await expect.poll(() => processes.isAlive(pid)).toBe(false);
});

test('a termination signal while the question stands leaves the programs running', async () => {
  test.skip(windows, 'POSIX signals');
  const { app } = await launch();
  await readySelectedSession(launched!);
  writeCounter();
  await newSession('--name', 'worker', '--exec', 'node count.cjs a');
  const pid = await pidOf('a');
  await stubMessageBox(app, null);
  await quit(app);
  await expect.poll(async () => (await askedQuestions(app)).length).toBe(1);
  await killApp(launched!, 'SIGTERM');
  launched = null;
  expect(processes.isAlive(pid)).toBe(true);
});
