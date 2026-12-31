// The user's own commands (`commands` in settings.yaml) in the window: the Commands menu, native and
// drawn by the page, and their keys open an overlay in the session's current folder, once per press,
// also when the key is held and while a viewer's page or another overlay has the keyboard. The menu
// and the keys follow the file; without commands the menu's one item opens it. What goes wrong shows in
// the message bar. Without a selected session a command does nothing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  expectTerminalText,
  frameFocused,
  launchApp,
  mac,
  mindal,
  mindalJson,
  overlayState,
  pressShortcut,
  readySelectedSession,
  removeTempDir,
  screenshot,
  sendKey,
  tempDir,
  terminalText,
  typeCommand,
  viewerState,
  windows,
  type LaunchedApp,
} from './helpers';

/** Notes its folder in the file that it is given and says its PID, then each line that it gets; `quit` ends it. */
const PROGRAM = `require('fs').appendFileSync(process.argv[2], JSON.stringify(process.cwd()) + '\\n');
console.log('pid ' + process.pid);
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === 'quit') process.exit(0);
  console.log('got <' + line + '>');
});`;

const GIT = mac ? 'Cmd+G' : 'Ctrl+Shift+G';
const OTHER = mac ? 'Cmd+Shift+G' : 'Ctrl+Alt+G';
/** The key of `GIT` as `sendKey` takes it. */
const GIT_KEY = { keyCode: 'G', modifiers: mac ? ['meta'] : ['control', 'shift'] };
const pressGit = (window: Page): Promise<void> => pressShortcut(window, 'Meta+G', 'Control+Shift+G');

let launched: LaunchedApp | null = null;
let dataDir: string;
let dir: string;

test.beforeEach(() => {
  dataDir = tempDir('mindal-e2e-commands-');
  dir = tempDir('mindal-e2e-programs-');
  writeFileSync(join(dir, 'program.cjs'), PROGRAM);
  writeFileSync(join(dir, 'report.cjs'), `require('fs').appendFileSync(process.argv[2], '"report"\\n'); console.log('all passed');`);
});

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const folder of [dataDir, dir]) removeTempDir(folder);
});

/** The command line that runs one of the scripts, each start noted; its path in quotes would be taken apart by cmd.exe. */
const node = (script: string): string => `${windows ? 'node' : `"${process.execPath}"`} "${join(dir, script)}" "${join(dir, 'starts')}"`;
/** The starts of the programs so far, each with its folder. */
const starts = (): string[] =>
  existsSync(join(dir, 'starts')) ? readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string) : [];

interface Entry {
  name?: string;
  key?: string;
  run?: string;
  wait?: boolean;
}
/** Writes settings.yaml with these commands. */
function writeCommands(entries: Entry[]): void {
  const lines = entries.map((entry) => `  - ${JSON.stringify(entry)}\n`);
  writeFileSync(join(dataDir, 'settings.yaml'), `# mine\n${entries.length === 0 ? '' : `commands:\n${lines.join('')}`}`);
}

/** The message bar. That nothing went wrong is asked at once: a wait would outlast the message. */
const errorBar = (window: Page) => window.locator('.error-bar');
const list = (window: Page) => window.locator('.titlebar-dropdown');
const commandsTop = (window: Page) => window.locator('.titlebar-menu-top', { hasText: /^Commands$/ });
/** Opens the page-drawn Commands menu and gives its rows: the names and the keys. */
async function openMenu(window: Page): Promise<Array<[string, string]>> {
  await commandsTop(window).click();
  await expect(list(window)).toHaveAttribute('aria-label', 'Commands', { timeout: 2000 });
  return list(window).evaluate(
    (menu) =>
      [...menu.children].map((row) => [row.querySelector('.menu-label')!.textContent!, row.querySelector('.menu-accelerator')!.textContent!] as [string, string]),
    undefined,
    { timeout: 2000 },
  );
}
/** Waits until the page draws the Commands menu with these rows (main's menu changes first), and closes it. */
async function expectMenu(window: Page, rows: Array<[string, string]>): Promise<void> {
  await expect(async () => {
    // A new menu closes the list of the old one, also while it is read. A list left open closes by a
    // click: Escape would go to the terminal if the page closed it first.
    if ((await list(window).count()) > 0) await commandsTop(window).click();
    await expect(list(window)).toHaveCount(0, { timeout: 1000 });
    expect(await openMenu(window)).toEqual(rows);
  }).toPass({ timeout: 10_000 });
  await window.keyboard.press('Escape');
  await expect(list(window)).toHaveCount(0);
}
/** The items of the installed Commands menu: id, label and key. */
const nativeItems = (app: ElectronApplication): Promise<Array<[string, string, string | null]>> =>
  app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()!.items.find((top) => top.id === 'commands')!.submenu!.items;
    return items.map((item) => [item.id, item.label, (item.accelerator as string | null | undefined) ?? null] as [string, string, string | null]);
  });

/** Waits until the program of the overlay over a session runs, and gives the overlay's ID. */
async function running(window: Page, session: string): Promise<string> {
  await expect.poll(() => overlayState(window, session)).toMatchObject({ state: 'running', shown: true, focused: true });
  const { id } = (await overlayState(window, session))!;
  await expectTerminalText(window, id, /^pid \d+ *$/m);
  return id;
}
/** Types into the overlay with the keyboard: whatever a key press asked for before has been done by the echo. */
async function echo(launch: LaunchedApp, overlay: string, word: string): Promise<void> {
  await typeCommand(launch, word);
  await expectTerminalText(launch.window, overlay, new RegExp(`^got <${word}> *$`, 'm'));
}
async function quitProgram(launch: LaunchedApp, session: string): Promise<void> {
  await typeCommand(launch, 'quit');
  await expect.poll(() => overlayState(launch.window, session)).toBeNull();
}

test("a command opens over the session in its folder, by its key and by the menu's item, once per press", async () => {
  writeCommands([
    { name: 'Git & more', key: GIT, run: node('program.cjs') },
    { name: 'Tests', key: 'F6', run: node('report.cjs'), wait: true },
    { name: 'No key', run: node('program.cjs') },
  ]);
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_PAGE_MENU: '1' } });
  const { app, window } = launched;
  const id = await readySelectedSession(launched);
  const project = join(dir, 'project');
  mkdirSync(project);
  await typeCommand(launched, `cd "${project}"`);
  // PowerShell reports its folder with slashes.
  await expect.poll(async () => (await mindalJson<Session[]>(dataDir, ['session', 'list']))[0]!.cwd.replaceAll('/', sep)).toBe(project);

  await pressGit(window);
  const first = await running(window, id);
  await screenshot(window, 'commands-overlay');
  await echo(launched, first, 'one');
  expect(starts()).toEqual([project]);
  expect(await errorBar(window).isVisible()).toBe(false);

  // While its program runs the key is no program's, and the message bar says why nothing opens.
  await pressGit(window);
  await expect(errorBar(window)).toContainText('has an overlay already: Git & more');
  await screenshot(window, 'commands-busy');
  await echo(launched, first, 'two');
  expect(await terminalText(window, first)).not.toMatch(/\^G|\x07/);
  expect(starts()).toHaveLength(1);
  await quitProgram(launched, id);
  await expect(errorBar(window)).toBeHidden({ timeout: 10_000 });

  // A held key repeats, and opens it once.
  const [modifiers, held] = mac ? [['Meta'], 'g'] : [['Control', 'Shift'], 'G'];
  for (const key of modifiers) await window.keyboard.down(key);
  for (let i = 0; i < 4; i++) await window.keyboard.down(held);
  await window.keyboard.up(held);
  for (const key of modifiers) await window.keyboard.up(key);
  await echo(launched, await running(window, id), 'held');
  expect(starts()).toHaveLength(2);
  expect(await errorBar(window).isVisible()).toBe(false);
  await quitProgram(launched, id);

  // The key as the OS sends it: the page and, off macOS, the hidden menu's accelerator could both take it.
  // From the sidebar, which had the keyboard.
  await window.locator('.workspace-name').click();
  await sendKey(app, GIT_KEY);
  await echo(launched, await running(window, id), 'sent');
  expect(starts()).toHaveLength(3);
  expect(await errorBar(window).isVisible()).toBe(false);
  await quitProgram(launched, id);

  // The menu, as the page draws it and as it is installed.
  expect(await openMenu(window)).toEqual([['Git & more', GIT], ['Tests', 'F6'], ['No key', '']]);
  await screenshot(window, 'commands-menu');
  await list(window).locator('.menu-entry', { hasText: 'No key' }).click();
  await echo(launched, await running(window, id), 'item');
  expect(starts()).toEqual([project, project, project, project]);
  await quitProgram(launched, id);
  expect(await nativeItems(app)).toEqual([
    ['commands.run:Git & more', 'Git && more', GIT],
    ['commands.run:Tests', 'Tests', 'F6'],
    ['commands.run:No key', 'No key', null],
  ]);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('commands.run:Git & more')!.click());
  await echo(launched, await running(window, id), 'native');
  expect(starts()).toHaveLength(5);
  await quitProgram(launched, id);

  // A function key; pressed over the overlay that waits for a key it opens the next one, and is not that key.
  await window.keyboard.press('F6');
  await expect.poll(() => overlayState(window, id)).toMatchObject({ state: 'exited', focused: true });
  const waiting = (await overlayState(window, id))!.id;
  await window.keyboard.press('F6');
  await expect.poll(async () => (await overlayState(window, id))?.id ?? waiting).not.toBe(waiting);
  await expect.poll(() => overlayState(window, id)).toMatchObject({ state: 'exited', focused: true });
  expect(starts()).toHaveLength(7);
  await window.keyboard.press('x');
  await expect.poll(() => overlayState(window, id)).toBeNull();
  await typeCommand(launched, 'echo back-again');
  await expectTerminalText(window, id, /^back-again *$/m);
});

test("the key works in a viewer's page, once, and the page is there again afterwards", async () => {
  writeCommands([{ name: 'Git', key: GIT, run: node('program.cjs') }]);
  launched = await launchApp({ dataDir });
  const { app, window } = launched;
  const id = await readySelectedSession(launched);
  // On macOS the menu is the native one alone.
  await expect(window.locator('.titlebar-menu-top')).toHaveCount(mac ? 0 : 6);
  writeFileSync(join(dir, 'page.md'), '# Under it\n');
  expect((await mindal(dataDir, ['view', 'open', id, join(dir, 'page.md')])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, focused: true });
  await expect.poll(() => frameFocused(app)).toBe(true);

  // A repeat of a key that was pressed elsewhere opens nothing.
  await sendKey(app, { ...GIT_KEY, modifiers: [...GIT_KEY.modifiers, 'isautorepeat'] });
  await sendKey(app, GIT_KEY);
  await echo(launched, await running(window, id), 'over-the-page');
  expect(starts()).toHaveLength(1);
  expect(await errorBar(window).isVisible()).toBe(false);
  await quitProgram(launched, id);
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, focused: true });
});

test('the menu and the keys follow the file; without commands the one item opens it', async () => {
  writeCommands([]);
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_PAGE_MENU: '1' } });
  const { app, window } = launched;
  const id = await readySelectedSession(launched);
  const settings = join(dataDir, 'settings.yaml');

  // Nothing opens for real; the second time no app takes the file.
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { opened: string[]; inFolder: string[] };
    g.opened = [];
    g.inFolder = [];
    shell.openPath = (path) => Promise.resolve(g.opened.push(path) === 1 ? '' : 'No application opens it');
    shell.showItemInFolder = (path) => void g.inFolder.push(path);
  });
  const opened = () => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened);
  expect(await openMenu(window)).toEqual([['Add Commands in settings.yaml…', '']]);
  await screenshot(window, 'commands-menu-empty');
  await window.locator('[data-id="commands.add"]').click();
  await expect.poll(opened).toEqual([settings]);
  // The answer to a later request comes after the one that would have shown an error.
  await window.evaluate(() => (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.menu'));
  expect(await errorBar(window).isVisible()).toBe(false);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('commands.add')!.click());
  await expect(errorBar(window)).toHaveText('No application opens it; the file is shown in its folder instead');
  expect(await app.evaluate(() => (globalThis as unknown as { inFolder: string[] }).inFolder)).toEqual([settings]);

  // Added while the menu is open: its list closes, and the terminal has the keyboard.
  await openMenu(window);
  writeCommands([{ name: 'Git', key: GIT, run: node('program.cjs') }]);
  await expect(list(window)).toHaveCount(0);
  await typeCommand(launched, 'echo closed-list');
  await expectTerminalText(window, id, /^closed-list *$/m);
  await expectMenu(window, [['Git', GIT]]);
  await pressGit(window);
  const overlay = await running(window, id);

  // Changed and with mistakes, each named; the overlay that is open stays.
  await window.evaluate(() => (globalThis as unknown as { mindal: { invoke(method: string): Promise<void> } }).mindal.invoke('app.openSettings'));
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);
  writeCommands([
    { name: 'Git', key: OTHER, run: node('program.cjs') },
    { name: 'Taken', key: mac ? 'Cmd+W' : 'Ctrl+Shift+W', run: 'x' },
    { name: 'Git', run: 'x' },
    { run: 'x' },
  ]);
  const problems = [
    `settings.yaml: command "Taken": ${mac ? 'Cmd+W' : 'Ctrl+Shift+W'} is a key of Mindal itself; the command has no key`,
    'settings.yaml: command "Git" (commands[3]): an earlier command has this name; it is left out',
    'settings.yaml: commands[4]: no name; it is left out',
  ];
  await expect(errorBar(window)).toHaveText(problems.join('\n'));
  await screenshot(window, 'commands-mistakes');
  await expect.poll(() => nativeItems(app)).toEqual([['commands.run:Git', 'Git', OTHER], ['commands.run:Taken', 'Taken', null]]);
  // Off macOS a new menu goes to every window: the main one's bar stays hidden, the settings window has none.
  if (!mac) expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isMenuBarVisible()))).toEqual([false, false]);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')!.close());
  await window.locator(`.pane[data-session="${id}"] .overlay .xterm-screen`).click();
  await echo(launched, overlay, 'still-there');
  await quitProgram(launched, id);
  await expectMenu(window, [['Git', OTHER], ['Taken', '']]);

  // The old key does nothing any more, the new one opens it.
  await pressGit(window);
  await typeCommand(launched, 'echo old-key');
  await expectTerminalText(window, id, /old-key *$/m);
  expect(starts()).toHaveLength(1);
  await pressShortcut(window, 'Meta+Shift+G', 'Control+Alt+G');
  await running(window, id);
  expect(starts()).toHaveLength(2);
  await quitProgram(launched, id);

  writeCommands([]);
  await expect.poll(() => nativeItems(app)).toEqual([['commands.add', 'Add Commands in settings.yaml…', null]]);
  await expectMenu(window, [['Add Commands in settings.yaml…', '']]);
  await pressShortcut(window, 'Meta+Shift+G', 'Control+Alt+G');
  await typeCommand(launched, 'echo no-key');
  await expectTerminalText(window, id, /no-key *$/m);
  expect(starts()).toHaveLength(2);
});

test('without a selected session the key and the item do nothing, and work again once there is one', async () => {
  writeCommands([{ name: 'Git', key: GIT, run: node('program.cjs') }]);
  launched = await launchApp({ dataDir });
  const { app, window } = launched;
  const only = await readySelectedSession(launched);
  expect((await mindal(dataDir, ['session', 'close', only])).code).toBe(0);
  await expect(window.locator('.terminal-empty')).toBeVisible();
  await pressGit(window);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('commands.run:Git')!.click());
  // Whatever they would have asked for has been answered before this is, also with an error.
  await window.evaluate(() => (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.menu'));
  expect(await errorBar(window).isVisible()).toBe(false);

  expect((await mindal(dataDir, ['session', 'new', '--workspace', 'default'])).code).toBe(0);
  const id = await readySelectedSession(launched);
  expect(await overlayState(window, id)).toBeNull();
  expect(starts()).toEqual([]);
  await pressGit(window);
  await running(window, id);
  expect(starts()).toHaveLength(1);
  await quitProgram(launched, id);
});

test('in a list that scrolls the keys and the wheel move on under a pointer that rests on it', async () => {
  const names = Array.from({ length: 60 }, (_, index) => `Command ${index}`);
  writeCommands(names.map((name) => ({ name, run: node('program.cjs') })));
  launched = await launchApp({ dataDir, env: { MINDAL_TEST_PAGE_MENU: '1' } });
  const { window } = launched;
  const id = await readySelectedSession(launched);
  expect(await openMenu(window)).toEqual(names.map((name) => [name, '']));
  const active = () => list(window).locator('.menu-entry.active .menu-label').allTextContents();
  const scrolled = () => list(window).evaluate((menu) => menu.scrollTop);
  /** Two frames: a list that scrolled tells the row that came under the pointer in the next one. */
  const frames = () => window.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const row = (await list(window).locator('.menu-entry').nth(2).boundingBox())!;
  const pointer = { x: row.x + row.width / 2, y: row.y + row.height / 2 };
  await window.mouse.move(pointer.x, pointer.y, { steps: 3 });
  // Within the row too: where it comes to rest counts, not where it came in.
  await window.mouse.move(pointer.x + 5, pointer.y);
  await window.mouse.move(pointer.x, pointer.y + 1);
  expect(await active()).toEqual(['Command 2']);

  for (let index = 3; index < names.length; index++) {
    await window.keyboard.press('ArrowDown');
    await frames();
    expect(await active()).toEqual([`Command ${index}`]);
  }
  expect(await scrolled()).toBeGreaterThan(0);
  await screenshot(window, 'commands-menu-scrolled');
  // Moved within the row that has come under it, the pointer takes that row.
  await window.mouse.move(pointer.x + 1, pointer.y);
  /** The row under the pointer. */
  const under = () =>
    window.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.menu-entry')?.querySelector('.menu-label')?.textContent, pointer);
  const pointed = (await under())!;
  expect(pointed).not.toBe('Command 59');
  expect(await active()).toEqual([pointed]);

  // The wheel moves other rows under the pointer: the one there is the active one, after a key too.
  await window.keyboard.press('ArrowDown');
  expect(await active()).not.toEqual([pointed]);
  const before = await scrolled();
  await window.mouse.wheel(0, -200);
  await expect.poll(scrolled).toBeLessThan(before);
  await expect.poll(async () => (await active())[0] === (await under())).toBe(true);
  expect(await active()).not.toEqual([pointed]);

  // Up past the first command to the last one, which Enter runs.
  await window.keyboard.press('ArrowLeft');
  await window.keyboard.press('ArrowRight');
  await expect(list(window)).toHaveAttribute('aria-label', 'Commands');
  await window.keyboard.press('ArrowUp');
  await frames();
  expect(await active()).toEqual(['Command 59']);
  await window.keyboard.press('Enter');
  await running(window, id);
  await expect(errorBar(window)).toBeHidden();
  expect((await mindalJson<Session[]>(dataDir, ['session', 'list']))[0]!.overlay).toMatchObject({ name: 'Command 59' });
  await quitProgram(launched, id);
});
