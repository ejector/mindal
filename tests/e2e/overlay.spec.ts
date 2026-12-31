// An overlay in the window: a program that runs over a session's terminal, opened with `mindal
// overlay open`. It takes the keyboard and a dropped file, while the terminal under it keeps its size and its
// program, also in a split; its end gives the keyboard back. One that waits for a key keeps its last
// screen through a copy and scrolling. Close Session closes it, then the viewer under it, then the
// session. A program that is not there keeps its message on the screen. A second one is refused while
// the first runs. A locked session stays locked under it. It shows on a session that was not shown once
// that is, and again after a reload of the window.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { MindalClient } from '../../src/cli/client';
import type { Overlay, Session } from '../../src/core/protocol';
import { isAlive } from '../host-process';
import {
  CLOSE_SESSION,
  expectTerminalText,
  frameFocused,
  knownOverlay,
  launchApp,
  literal,
  mindal,
  mindalJson,
  overlayState,
  pressShortcut,
  readySelectedSession,
  removeTempDir,
  screenshot,
  sendKey,
  sessionRow,
  shownPanes,
  tempDir,
  terminalSize,
  terminalText,
  typeCommand,
  viewerState,
  windows,
  type LaunchedApp,
} from './helpers';

/** Says its PID and its terminal's size, at the start and when that changes, and each line that it gets; `quit` ends it. */
const PROGRAM = `console.log('pid ' + process.pid);
const size = () => console.log('size ' + process.stdout.columns + 'x' + process.stdout.rows);
size();
process.stdout.on('resize', size);
// On Windows Node hears of a new size only while it reads keys in raw mode: it is asked for here.
if (process.platform === 'win32') setInterval(() => process.stdout._refreshSize(), 100);
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === 'quit') process.exit(3);
  console.log('got <' + line + '>');
});`;
/** Fills more than a screen and ends. */
const REPORT = `for (let i = 1; i <= 80; i++) console.log('line ' + i); console.log('copyme42');`;

let launched: LaunchedApp;
let client: MindalClient;
let dir: string;
let program: string;
let report: string;

/** Node runs a script; its path in quotes would be taken apart by cmd.exe. */
const node = (file: string): string => `${windows ? 'node' : `"${process.execPath}"`} "${file}"`;

test.beforeEach(async () => {
  dir = tempDir('mindal-e2e-overlay-');
  program = node(join(dir, 'program.cjs'));
  report = node(join(dir, 'report.cjs'));
  writeFileSync(join(dir, 'program.cjs'), PROGRAM);
  writeFileSync(join(dir, 'report.cjs'), REPORT);
  launched = await launchApp();
  await readySelectedSession(launched);
  client = await MindalClient.connect(readFileSync(join(launched.dataDir, 'socket-path'), 'utf8').trim());
});

test.afterEach(async () => {
  client?.close();
  await launched?.close();
  if (dir) removeTempDir(dir);
});

/** Opens an overlay over a session. */
async function open(session: string, command: string, ...options: string[]): Promise<Overlay> {
  return (await mindalJson<Session>(launched.dataDir, ['overlay', 'open', session, command, ...options])).overlay!;
}
/**
 * The PID that the program in an overlay (`PROGRAM`) said, once it has said all that it says at its
 * start: the echo of what is typed before that would stand in the middle of it.
 */
async function pidOf(window: Page, overlay: string): Promise<number> {
  await expectTerminalText(window, overlay, /^size \d+x\d+ *$/m);
  await expectTerminalText(window, overlay, /^pid \d+ *$/m);
  return Number(/^pid (\d+)/m.exec(await terminalText(window, overlay))![1]);
}

const focused = (window: Page, session: string): Promise<boolean | undefined> => overlayState(window, session).then((overlay) => overlay?.focused);
/** The last size that the program in a terminal said. */
const lastSize = async (window: Page, terminal: string): Promise<string | undefined> =>
  [...(await terminalText(window, terminal)).matchAll(/^size (\d+x\d+) *$/gm)].at(-1)?.[1];
/** Ends an input method's composition with a text in the overlay over a session ('': it was cancelled). */
const compose = (window: Page, session: string, text: string): Promise<void> =>
  window.locator(`.pane[data-session="${session}"] .overlay .xterm-helper-textarea`).evaluate((textarea, data) => {
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    textarea.dispatchEvent(new CompositionEvent('compositionend', { data, bubbles: true }));
  }, text);
const closeSession = (window: Page): Promise<void> => pressShortcut(window, 'Meta+W', 'Control+Shift+W');
const sessions = (): Promise<Session[]> => client.call('session.list', {}) as Promise<Session[]>;

test('takes the keyboard and gives it back at its end; the terminal under it keeps its size and program', async () => {
  const { window } = launched;
  const id = await readySelectedSession(launched);
  await typeCommand(launched, node(join(dir, 'program.cjs')));
  await expectTerminalText(window, id, /size \d+x\d+/);
  const size = await terminalSize(window, id);

  const { id: overlay } = await open(id, program);
  await expect.poll(() => focused(window, id)).toBe(true);
  // It has the size of what it covers from the start.
  await expectTerminalText(window, overlay, new RegExp(`^size ${size!.cols}x${size!.rows} *$`, 'm'));
  await typeCommand(launched, 'over');
  await expectTerminalText(window, overlay, /^got <over> *$/m);
  await screenshot(window, 'overlay');

  // The zoom applies to both, and comes back.
  await pressShortcut(window, 'Meta+Equal', 'Control+Equal');
  await expect.poll(async () => (await terminalSize(window, overlay))!.cols).toBeLessThan(size!.cols);
  const zoomed = await terminalSize(window, overlay);
  await expectTerminalText(window, overlay, new RegExp(`^size ${zoomed!.cols}x${zoomed!.rows} *$`, 'm'));
  await expect.poll(() => lastSize(window, id)).toBe(`${zoomed!.cols}x${zoomed!.rows}`);
  await pressShortcut(window, 'Meta+0', 'Control+0');
  await expect.poll(() => terminalSize(window, overlay)).toEqual(size);
  expect(await terminalSize(window, id)).toEqual(size);
  await expect.poll(() => lastSize(window, id)).toBe(`${size!.cols}x${size!.rows}`);
  expect(await terminalText(window, id)).not.toContain('got <over>');

  await typeCommand(launched, 'quit');
  await expect.poll(() => overlayState(window, id)).toBeNull();
  await typeCommand(launched, 'under');
  await expectTerminalText(window, id, /^got <under> *$/m);
  await typeCommand(launched, 'quit');
});

test('waits for a key: a copy, scrolling and bare modifiers keep its last screen, a key closes it and types nothing', async () => {
  const { app, window } = launched;
  const id = await readySelectedSession(launched);
  const saved = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    const { id: overlay } = await open(id, report, '--wait');
    await expectTerminalText(window, overlay, /^copyme42 *\n+\[Program exited \(code 0\)\. Press any key to close\]$/m);
    await expect.poll(() => overlayState(window, id)).toMatchObject({ state: 'exited', shown: true, focused: true });
    await screenshot(window, 'overlay-exited');

    const screen = window.locator(`.pane[data-session="${id}"] .overlay .xterm-screen`);
    const { height } = (await screen.boundingBox())!;
    const { rows } = (await terminalSize(window, overlay))!;
    const lines = (await terminalText(window, overlay)).split('\n');
    const row = lines.findIndex((line) => line.trim() === 'copyme42') - (lines.length - rows);
    await screen.dblclick({ position: { x: 20, y: ((row + 0.5) * height) / rows } });
    // The key as the page sees it, and what the menu does with it (Playwright's keys do not reach the menu).
    await pressShortcut(window, 'Meta+C', 'Control+Shift+C');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.copy());
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('copyme42');
    await window.mouse.wheel(0, -400);
    await window.keyboard.press('Shift+PageUp');
    for (const key of ['Shift', 'Control', 'Alt', 'Meta']) await window.keyboard.press(key);
    // Toggle Full Screen's key off macOS, and a cancelled composition.
    if (process.platform !== 'darwin') await window.keyboard.press('F11');
    await compose(window, id, '');
    // Whatever would have closed it has been asked for before this answer comes.
    await expect.poll(async () => (await sessions())[0]!.overlay).toMatchObject({ id: overlay, state: 'exited' });
    expect(await overlayState(window, id)).toMatchObject({ id: overlay, state: 'exited' });

    const under = await terminalText(window, id);
    await window.keyboard.press('x');
    await expect.poll(() => overlayState(window, id)).toBeNull();
    expect(await terminalText(window, id)).toBe(under);
    await typeCommand(launched, 'echo back-again');
    await expectTerminalText(window, id, /^back-again *$/m);
    // Shift+Enter has bytes of its own.
    await open(id, report, '--wait');
    await expect.poll(() => overlayState(window, id)).toMatchObject({ state: 'exited', focused: true });
    await window.keyboard.press('Shift+Enter');
    await expect.poll(() => overlayState(window, id)).toBeNull();
    // The text of an input method comes without a key.
    await open(id, report, '--wait');
    await expect.poll(() => overlayState(window, id)).toMatchObject({ state: 'exited', focused: true });
    await compose(window, id, 'é');
    await expect.poll(() => overlayState(window, id)).toBeNull();
  } finally {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  }
});

test('Close Session closes the overlay, then the viewer under it, then the session', async () => {
  const { app, window, dataDir } = launched;
  await readySelectedSession(launched);
  const id = (await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'covered'])).id;
  await sessionRow(window, 'covered').click();
  await readySelectedSession(launched);
  const page = join(dir, 'page.md');
  writeFileSync(page, '# Under it\n');
  expect((await mindal(dataDir, ['view', 'open', id, page])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, focused: true });

  // From the viewer's page, which has the keyboard.
  const { id: overlay } = await open(id, program);
  await expect.poll(() => focused(window, id)).toBe(true);
  const pid = await pidOf(window, overlay);
  await typeCommand(launched, 'typed');
  await expectTerminalText(window, overlay, /^got <typed> *$/m);
  expect(await viewerState(window, id)).toMatchObject({ focused: false });
  expect(await frameFocused(app)).toBe(false);
  await closeSession(window);
  await expect.poll(() => overlayState(window, id)).toBeNull();
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, focused: true });
  await expect.poll(() => isAlive(pid)).toBe(false);

  // A viewer that opens under an overlay leaves it the keyboard.
  await expect.poll(() => frameFocused(app)).toBe(true);
  await sendKey(app, CLOSE_SESSION);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  const { id: above } = await open(id, program);
  await expect.poll(() => focused(window, id)).toBe(true);
  // Closed below only once its program runs: one that is just starting could outlive the close.
  const next = await pidOf(window, above);
  expect((await mindal(dataDir, ['view', 'open', id, page])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, focused: false });
  expect(await focused(window, id)).toBe(true);
  await closeSession(window);
  await expect.poll(() => overlayState(window, id)).toBeNull();
  await expect.poll(() => isAlive(next)).toBe(false);
  await expect.poll(() => frameFocused(app)).toBe(true);
  await sendKey(app, CLOSE_SESSION);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  expect((await sessions()).map((s) => s.id)).toContain(id);
  await closeSession(window);
  await expect(sessionRow(window, 'covered')).toHaveCount(0);
});

test('in a split it covers one pane, and typing in the other reaches that; a dropped file goes to the overlay', async () => {
  const { window, dataDir } = launched;
  const left = await readySelectedSession(launched);
  const right = (await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'right', '--split-of', left])).id;
  await expectTerminalText(window, right, /\S/);
  const size = await terminalSize(window, right);
  const { id: overlay } = await open(right, program);
  await expectTerminalText(window, overlay, new RegExp(`^size ${size!.cols}x${size!.rows} *$`, 'm'));
  // The user works in the other pane: it keeps the keyboard.
  expect(await focused(window, right)).toBe(false);
  await typeCommand(launched, 'echo left-pane');
  await expectTerminalText(window, left, /^left-pane *$/m);
  await window.locator(`.pane[data-session="${right}"] .overlay .xterm-screen`).click();
  await expect.poll(() => focused(window, right)).toBe(true);
  await typeCommand(launched, 'right-pane');
  await expectTerminalText(window, overlay, /^got <right-pane> *$/m);
  await screenshot(window, 'overlay-split');
  expect(await terminalSize(window, right)).toEqual(size);

  const file = join(dir, 'dropped.txt');
  writeFileSync(file, 'x');
  await window.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'e2e-drop-input';
    input.hidden = true;
    document.body.appendChild(input);
  });
  await window.setInputFiles('#e2e-drop-input', file);
  await window.evaluate((session) => {
    const input = document.getElementById('e2e-drop-input') as HTMLInputElement;
    const data = new DataTransfer();
    data.items.add(input.files![0]!);
    input.remove();
    const target = document.querySelector(`.pane[data-session="${session}"] .overlay .xterm-screen`)!;
    for (const type of ['dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, right);
  await expect.poll(async () => (await terminalText(window, overlay)).replace(/\n/g, '')).toMatch(new RegExp(`${literal(file)}'? *$`));
  expect(await terminalText(window, right)).not.toContain('dropped.txt');
});

test('shows on a session once that is shown, over its lock, and again after a reload of the window', async () => {
  const { window, dataDir } = launched;
  const first = await readySelectedSession(launched);
  const worker = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'worker'], { MINDAL_SESSION_ID: first });
  expect(worker.userInput).toBe('locked');
  // Its pane is there, but hidden, when the overlay opens.
  await sessionRow(window, 'worker').click();
  await expect.poll(() => shownPanes(window)).toEqual([worker.id]);
  await sessionRow(window, 'shell').click();
  await expect.poll(() => shownPanes(window)).toEqual([first]);
  const { id: overlay } = await open(worker.id, program);
  await expect.poll(() => knownOverlay(window, worker.id)).toMatchObject({ id: overlay });
  expect(await overlayState(window, worker.id)).toBeNull();
  await sessionRow(window, 'worker').click();
  await expect.poll(() => focused(window, worker.id)).toBe(true);
  await pidOf(window, overlay);
  await typeCommand(launched, 'locked-under');
  await expectTerminalText(window, overlay, /^got <locked-under> *$/m);
  expect((await sessions()).find((s) => s.id === worker.id)!.userInput).toBe('locked');

  // Another session and back.
  await sessionRow(window, 'shell').click();
  await expect.poll(() => overlayState(window, worker.id)).toMatchObject({ shown: false, focused: false });
  await sessionRow(window, 'worker').click();
  await expect.poll(() => focused(window, worker.id)).toBe(true);

  await window.reload();
  await sessionRow(window, 'worker').click();
  await expect.poll(() => focused(window, worker.id)).toBe(true);
  await expectTerminalText(window, overlay, /^got <locked-under> *$/m);
  await typeCommand(launched, 'after-reload');
  await expectTerminalText(window, overlay, /^got <after-reload> *$/m);
  await typeCommand(launched, 'quit');
  await expect.poll(() => overlayState(window, worker.id)).toBeNull();
  expect((await sessions()).find((s) => s.id === worker.id)).toMatchObject({ userInput: 'locked', overlay: null });
});

test('a program that is not there keeps its message until a key, with --block it gives 127; a shell that was used closes with any code', async () => {
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const { id: overlay } = await open(id, 'nosuchprogram');
  await expectTerminalText(window, overlay, /nosuchprogram[^]*\n\[Program exited \(code 127\)\. Press any key to close\]$/);
  await expect.poll(() => overlayState(window, id)).toMatchObject({ state: 'exited', focused: true });
  await screenshot(window, 'overlay-not-found');
  await window.keyboard.press('x');
  await expect.poll(() => overlayState(window, id)).toBeNull();
  expect(await mindal(dataDir, ['overlay', 'open', id, 'nosuchprogram', '--block'])).toEqual({ code: 127, stdout: '', stderr: '' });
  expect((await sessions())[0]!.overlay).toBeNull();

  const { id: shell } = await open(id, windows ? 'cmd.exe' : '/bin/bash --noprofile --norc');
  await expect.poll(() => focused(window, id)).toBe(true);
  await expectTerminalText(window, shell, /[$#>] ?$/);
  await typeCommand(launched, 'exit 127');
  await expect.poll(() => overlayState(window, id)).toBeNull();
  await typeCommand(launched, 'echo back-again');
  await expectTerminalText(window, id, /^back-again *$/m);
});

test('a second overlay is refused while the first runs, and takes the place of one that waits for a key', async () => {
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const { id: running } = await open(id, program, '--wait');
  await expect.poll(() => focused(window, id)).toBe(true);
  expect(await mindal(dataDir, ['overlay', 'open', id, report])).toEqual({
    code: 1, stdout: '', stderr: expect.stringMatching(/^mindal: Session s_\w+ has an overlay already: /),
  });
  await pidOf(window, running);
  await typeCommand(launched, 'quit');
  await expectTerminalText(window, running, /\[Program exited \(code 3\)\. Press any key to close\]$/);
  const { id: next } = await open(id, program);
  await expect.poll(() => overlayState(window, id)).toMatchObject({ id: next, state: 'running', shown: true, focused: true });
  const pid = await pidOf(window, next);
  await typeCommand(launched, 'second');
  await expectTerminalText(window, next, /^got <second> *$/m);
  expect(await mindal(dataDir, ['overlay', 'close', id])).toEqual({ code: 0, stdout: '', stderr: '' });
  await expect.poll(() => overlayState(window, id)).toBeNull();
  await expect.poll(() => isAlive(pid)).toBe(false);
});

test('goes with its session, and whoever waits for it with --block is told', async () => {
  const { window, dataDir } = launched;
  const first = await readySelectedSession(launched);
  const { id } = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'covered']);
  await sessionRow(window, 'covered').click();
  await readySelectedSession(launched);
  const end = mindal(dataDir, ['overlay', 'open', id, program, '--block']);
  await expect.poll(() => focused(window, id)).toBe(true);
  const pid = await pidOf(window, (await overlayState(window, id))!.id);
  // Its × in the sidebar closes the session itself, not the overlay first.
  await sessionRow(window, 'covered').hover();
  await sessionRow(window, 'covered').locator('.close').click();
  await expect(sessionRow(window, 'covered')).toHaveCount(0);
  expect(await end).toEqual({ code: 1, stdout: '', stderr: 'mindal: The overlay was closed before its program ended\n' });
  await expect.poll(() => isAlive(pid)).toBe(false);
  await expect.poll(() => shownPanes(window)).toEqual([first]);
  expect(await overlayState(window, first)).toBeNull();
  await typeCommand(launched, 'echo still-here');
  await expectTerminalText(window, first, /^still-here *$/m);
});
