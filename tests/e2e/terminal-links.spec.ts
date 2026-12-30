// Links in the terminal's text: a URL and a file's path opened with Cmd+click (Ctrl+click off
// macOS), underlined only while the modifier is held (pressed and released over a still pointer,
// also over text printed under it); a path with its position opens the viewer over that session
// (`mindal session list --json` has the target, line and column; the strip's name follows the
// line), a source file readable in the dark and the light theme, a markdown file rendered; a
// missing name is no link until its file is there; a wrapped path is one link, and a wrapped URL
// follows every change of its rows, at the click also one below the viewport; a binary file and a folder are shown in the file
// manager; a drag from a link selects text, with the modifier nothing; a program that tracks the
// mouse gets every click but the one that opens a link; a row redrawn all the time keeps its link;
// a file that has gone gives the window's error message; an OSC 8 `file:` link; a click in the other
// pane of a split. The `shell` functions are replaced in main before anything is clicked.
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import type { LinkDebug } from '../../src/renderer/terminal-links';
import {
  expectTerminalText,
  launchApp,
  mac,
  mindal,
  mindalJson,
  PROMPT_AT_END_WRAPPED,
  readySelectedSession,
  removeTempDir,
  repoRoot,
  screenshot,
  selectedSession,
  tempDir,
  terminalSize,
  terminalText,
  typeCommand,
  viewerFrame,
  viewerState,
  windows,
  type LaunchedApp,
} from './helpers';

/** The key that opens links. */
const MODIFIER = mac ? 'Meta' : 'Control';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

interface ShellCall {
  call: 'openExternal' | 'openPath' | 'showItemInFolder';
  target: string;
}

/** The app with `shell` replaced (its calls recorded) and the first session in a folder with `files`. */
async function start(files: Record<string, string>): Promise<{ window: Page; dataDir: string; id: string; dir: string }> {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  await app.evaluate(({ shell }) => {
    const calls: unknown[] = [];
    (globalThis as unknown as { mindalTestShell: unknown[] }).mindalTestShell = calls;
    shell.openExternal = async (target: string) => {
      calls.push({ call: 'openExternal', target });
    };
    shell.openPath = async (target: string) => {
      calls.push({ call: 'openPath', target });
      return '';
    };
    shell.showItemInFolder = (target: string) => {
      calls.push({ call: 'showItemInFolder', target });
    };
  });
  const dir = tempDir('mindal-links-');
  extraDirs.push(dir);
  writeFiles(dir, files);
  const id = await readySelectedSession(launched);
  await typeCommand(launched, `cd '${dir}'`);
  // A folder that PowerShell reports has forward slashes.
  const slashed = (path: string): string => path.replaceAll('\\', '/');
  await expect.poll(async () => slashed((await sessionOf(dataDir, id)).cwd)).toBe(slashed(dir));
  return { window, dataDir, id, dir };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function shellCalls(): Promise<ShellCall[]> {
  return launched!.app.evaluate(() => (globalThis as unknown as { mindalTestShell: ShellCall[] }).mindalTestShell);
}

async function sessionOf(dataDir: string, id: string): Promise<Session> {
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  return sessions.find((session) => session.id === id)!;
}

/** The link under the pointer in the session's terminal, null without one. */
function link(window: Page, id: string): Promise<LinkDebug | null> {
  return window.evaluate((session) => (window as unknown as { mindalDebug: { link(id: string): LinkDebug | null } }).mindalDebug.link(session), id);
}

/** The text selected in the session's terminal, '' without a selection. */
function selection(window: Page, id: string): Promise<string> {
  return window.evaluate((session) => (window as unknown as { mindalDebug: { selection(id: string): string } }).mindalDebug.selection(session), id);
}

/** Prints lines with the shell's `echo`, each once the one before is there. */
async function print(window: Page, id: string, ...lines: string[]): Promise<void> {
  for (const line of lines) {
    await typeCommand(launched!, `echo '${line}'`);
    const { cols } = (await terminalSize(window, id))!;
    const start = line.slice(0, cols);
    await expect.poll(async () => (await terminalText(window, id)).split('\n').some((row) => row.startsWith(start))).toBe(true);
    await expectTerminalText(window, id, PROMPT_AT_END_WRAPPED);
  }
}

/** The middle of a cell of the session's terminal, in page coordinates; `row` counts from the viewport's top. */
async function cellAt(window: Page, id: string, column: number, row: number): Promise<{ x: number; y: number }> {
  const box = (await window.locator(`.pane[data-session="${id}"] .xterm-screen`).boundingBox())!;
  const size = (await terminalSize(window, id))!;
  return { x: box.x + ((column + 0.5) * box.width) / size.cols, y: box.y + ((row + 0.5) * box.height) / size.rows };
}

/** The row that starts with `text` (the output, not the typed command); a viewport row only while the scrollback is empty. */
async function rowOf(window: Page, id: string, text: string): Promise<number> {
  const row = (await terminalText(window, id)).split('\n').findIndex((line) => line.startsWith(text));
  expect(row, text).toBeGreaterThanOrEqual(0);
  return row;
}

/** Moves the pointer over the printed `text` (its character `at`); the scrollback must be empty (`rowOf`). */
async function point(window: Page, id: string, text: string, at = 1): Promise<void> {
  const { x, y } = await cellAt(window, id, at, await rowOf(window, id, text));
  await window.mouse.move(x, y);
}

/** Moves over the printed `text`, waits until `linked` is a link there and clicks it with the modifier. */
async function openLink(window: Page, id: string, text: string, linked = text): Promise<void> {
  await point(window, id, text);
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: linked, underlined: true });
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
}

test('a URL is underlined while the modifier is held and opens in the browser only with it', async () => {
  const { window, id } = await start({});
  const url = 'https://example.com/docs/(a)?q=1';
  await print(window, id, `${url}.`);
  await point(window, id, url, 10);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: false });
  const pointer = window.locator(`.pane[data-session="${id}"] .xterm-cursor-pointer`);
  await expect(pointer).toHaveCount(0);
  await window.mouse.down();
  await window.mouse.up();

  // The modifier pressed and released over a still pointer.
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: true });
  await expect(pointer).toHaveCount(1);
  await screenshot(window, 'terminal-link-underlined');
  await window.keyboard.up(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: false });
  await expect(pointer).toHaveCount(0);

  await openLink(window, id, url);
  await expect.poll(shellCalls).toEqual([{ call: 'openExternal', target: url }]);

  // The window losing the keyboard ends the underline: the key's release may go unseen.
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: true });
  await window.evaluate(() => (globalThis as unknown as EventTarget).dispatchEvent(new Event('blur')));
  expect(await link(window, id)).toEqual({ text: url, underlined: false });
  await window.keyboard.up(MODIFIER);

  // Text printed under a still pointer.
  await window.keyboard.type('echo http://localhost:5173/');
  const row = (await terminalText(window, id)).split('\n').length;
  const { x, y } = await cellAt(window, id, 3, row);
  await window.mouse.move(x, y);
  expect(await link(window, id)).toBeNull();
  await window.keyboard.press('Enter');
  await expectTerminalText(window, id, /^http:\/\/localhost:5173\/$/m);
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: 'http://localhost:5173/', underlined: true });
  await window.keyboard.up(MODIFIER);
  expect(await shellCalls()).toHaveLength(1);
});

test('a path with its position opens the file over that session, readable in a dark and a light theme', async () => {
  const source = Array.from({ length: 60 }, (_, i) => `export const value${i + 1} = ${i + 1}; // line ${i + 1}`).join('\n');
  const { window, dataDir, id, dir } = await start({ 'src/main.ts': source, 'docs/plan.md': '# The plan\n\nSteps.\n' });
  const target = join(dir, 'src', 'main.ts');
  await print(window, id, 'src/main.ts:42:7 - error', 'docs/plan.md:5');
  await openLink(window, id, 'src/main.ts:42:7 - error', 'src/main.ts:42:7');

  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'main.ts:42', focused: true });
  await expect(viewerFrame(window, id).locator('.row.marked .code')).toHaveText('export const value42 = 42; // line 42');
  await expect(viewerFrame(window, id).locator('.row.marked')).toBeInViewport();
  expect((await sessionOf(dataDir, id)).viewer).toMatchObject({ kind: 'text', target, js: false, line: 42, column: 7 });
  await expect(window.locator('.viewer-browser')).toBeHidden();

  // The page and the frame under it follow the terminal's theme.
  const frame = window.locator('.viewer-frame');
  const look = () => frame.evaluate((element) => [getComputedStyle(element).colorScheme, getComputedStyle(element).backgroundColor]);
  const textColor = () => viewerFrame(window, id).locator('html').evaluate((element) => getComputedStyle(element).color);
  expect(await look()).toEqual(['dark', 'rgb(30, 30, 30)']);
  await expect.poll(textColor).toBe('rgb(204, 204, 204)');
  await screenshot(window, 'terminal-link-source-dark');
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).code).toBe(0);
  await expect.poll(look).toEqual(['light', 'rgb(255, 255, 255)']);
  await expect.poll(textColor).toBe('rgb(51, 51, 51)');
  await screenshot(window, 'terminal-link-source-light');

  // The same file at another line and without one: the name follows, and the page goes to the line.
  const open = (path: string, line: number | null) =>
    window.evaluate(
      (params) => (window as unknown as { mindal: { invoke(method: string, params: unknown): Promise<unknown> } }).mindal.invoke('app.openPath', params),
      { session: id, path, line, column: null },
    );
  await open('src/main.ts', 7);
  await expect.poll(async () => (await viewerState(window, id))?.label).toBe('main.ts:7');
  await expect(viewerFrame(window, id).locator('.row.marked .code')).toHaveText('export const value7 = 7; // line 7');
  await open('src/main.ts', null);
  await expect.poll(async () => (await viewerState(window, id))?.label).toBe('main.ts');
  expect((await sessionOf(dataDir, id)).viewer).toMatchObject({ target, line: null, column: null });

  // Closed, the pointer still where the link was: it is a link again.
  expect((await mindal(dataDir, ['view', 'close', id])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await openLink(window, id, 'src/main.ts:42:7 - error', 'src/main.ts:42:7');
  await expect.poll(async () => (await viewerState(window, id))?.label).toBe('main.ts:42');
  expect((await mindal(dataDir, ['view', 'close', id])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toBeNull();

  // A markdown file is rendered with a position too.
  await openLink(window, id, 'docs/plan.md:5');
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('The plan');
  expect((await sessionOf(dataDir, id)).viewer).toMatchObject({ kind: 'markdown', target: join(dir, 'docs', 'plan.md'), line: 5 });
  expect(await shellCalls()).toEqual([]);
});

test('a missing path is no link, a wrapped one is one link, a binary file and a folder are shown in the file manager', async () => {
  const { window, id, dir } = await start({ 'tool.bin': 'x\0\x01\x02', 'docs/a.txt': 'a' });
  copyFileSync(join(repoRoot, 'tests', 'fixtures', 'probe.ttf'), join(dir, 'probe.ttf'));
  await print(window, id, 'src/none.ts', 'tool.bin', 'probe.ttf', 'docs/', 'docs');
  await window.keyboard.down(MODIFIER);
  // On an existing name first: main has answered for the rows after it by the time it is a link.
  await point(window, id, 'src/none.ts');
  await point(window, id, 'tool.bin');
  await expect.poll(() => link(window, id)).toEqual({ text: 'tool.bin', underlined: true });
  await point(window, id, 'src/none.ts');
  expect(await link(window, id)).toBeNull();
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);

  await openLink(window, id, 'tool.bin');
  await openLink(window, id, 'probe.ttf');
  await openLink(window, id, 'docs/');
  await expect.poll(shellCalls).toEqual([
    { call: 'showItemInFolder', target: join(dir, 'tool.bin') },
    { call: 'showItemInFolder', target: join(dir, 'probe.ttf') },
    { call: 'showItemInFolder', target: join(dir, 'docs') },
  ]);
  expect(await viewerState(window, id)).toBeNull();

  // Wrapped: the same link from its first two rows. Folders make the path longer than any row,
  // each name short enough for the file system.
  const { cols } = (await terminalSize(window, id))!;
  const name = `${`${'n'.repeat(60)}/`.repeat(Math.ceil(cols / 61))}wrapped.txt`;
  writeFiles(dir, { [name]: 'wrapped' });
  await print(window, id, name);
  const first = (await terminalText(window, id)).split('\n').findIndex((line) => line === name.slice(0, cols));
  await window.keyboard.down(MODIFIER);
  for (const [column, row] of [[2, first], [1, first + 1]] as const) {
    const { x, y } = await cellAt(window, id, column, row);
    await window.mouse.move(x, y);
    await expect.poll(() => link(window, id)).toEqual({ text: name, underlined: true });
  }
  await screenshot(window, 'terminal-link-wrapped');
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  await expect.poll(async () => (await viewerState(window, id))?.label).toBe('wrapped.txt');
  expect(await shellCalls()).toHaveLength(3);
});

test('a wrapped link under a still pointer follows every change of the rows it lies on', async () => {
  test.skip(windows, "bash's read and printf");
  const { window, id } = await start({});
  const { cols } = (await terminalSize(window, id))!;
  const head = 'https://example.com/';
  const url = head + 'n'.repeat(cols);
  const row1 = url.slice(0, cols);
  // Each key goes on to the next step; the pointer stays on the first row.
  const steps: [string, string][] = [
    ['/more', `${url}/more`],
    // Blanked, the second row still belongs to the first; what is printed there is the link's end.
    [`\\r${' '.repeat(40)}`, row1],
    ['\\rother/path', `${row1}other/path`],
    ['\\r\\033[40X', row1],
    ['again', `${row1}again`],
    // The first row only, and a third one.
    ['\\033[A\\rhttps://example.org/', `${row1}again`.replace('.com', '.org')],
    [`\\033[B\\r${'m'.repeat(cols + 5)}`, `${row1}${'m'.repeat(cols + 5)}`.replace('.com', '.org')],
    // Erased from its start, the second row is a line of its own, also with text again.
    ['\\033[A\\r\\033[K', row1.replace('.com', '.org')],
    ['own/line', row1.replace('.com', '.org')],
  ];
  const script = steps.map(([output]) => `read -rsn1; printf '${output}'`).join('; ');
  await typeCommand(launched!, `clear; printf '${head}'; printf 'n%.0s' {1..${cols}}; ${script}; read -rsn1; echo`);
  await expectTerminalText(window, id, new RegExp(`^${'n'.repeat(head.length)}$`, 'm'));
  await point(window, id, row1, 3);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: false });
  for (const [output, text] of steps) {
    await window.keyboard.press('x');
    await expect.poll(() => link(window, id), output).toEqual({ text, underlined: false });
  }
  await expectTerminalText(window, id, /^own\/line$/m);

  const opened = row1.replace('.com', '.org');
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: opened, underlined: true });
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  await expect.poll(shellCalls).toEqual([{ call: 'openExternal', target: opened }]);
});

test('a click opens the wrapped link of now, its second row changed below the viewport', async () => {
  test.skip(windows, "bash's printf");
  const { window, id, dir } = await start({});
  const { cols, rows } = (await terminalSize(window, id))!;
  const row1 = 'https://example.com/'.padEnd(cols, 'n');
  const wait = (file: string): string => `until [ -e ${file} ]; do sleep 0.05; done`;
  // The URL on the screen's first two rows; a page up leaves its first one as the viewport's last.
  const output = `printf 'line\\n%.0s' {1..${rows * 2}}; printf '\\033[H${row1}old\\033[K\\033[${rows}H'`;
  await typeCommand(launched!, `${output}; ${wait('go')}; printf '\\033[2;1Hnew/end\\033[${rows}H'; touch done; ${wait('end')}; echo`);
  await expectTerminalText(window, id, /^old$/m);
  await window.keyboard.press('Shift+PageUp');
  const { x, y } = await cellAt(window, id, 40, rows - 1);
  await window.mouse.move(x, y);
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: `${row1}old`, underlined: true });
  writeFileSync(join(dir, 'go'), '');
  await expect.poll(() => existsSync(join(dir, 'done'))).toBe(true);
  await expectTerminalText(window, id, /^new\/end$/m);
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  await expect.poll(shellCalls).toEqual([{ call: 'openExternal', target: `${row1}new/end` }]);
  writeFileSync(join(dir, 'end'), '');
});

test('a drag from a link selects its text, with the modifier it selects and opens nothing', async () => {
  const { window, id } = await start({});
  const url = 'https://example.com/drag';
  await print(window, id, `${url} and more text`);
  const row = await rowOf(window, id, url);
  // From the left edge of the link's first cell to the right edge of its last one, or beyond it.
  const from = await cellAt(window, id, -0.4, row);
  const to = await cellAt(window, id, url.length - 0.6, row);
  const beyond = await cellAt(window, id, url.length + 8, row);

  await window.mouse.move(from.x, from.y);
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: true });
  await window.mouse.down();
  await window.mouse.move(beyond.x, beyond.y, { steps: 5 });
  expect(await selection(window, id)).toBe('');
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  expect(await selection(window, id)).toBe('');

  await window.mouse.move(from.x, from.y);
  await expect.poll(() => link(window, id)).toEqual({ text: url, underlined: false });
  await window.mouse.down();
  await window.mouse.move(to.x, to.y, { steps: 5 });
  await window.mouse.up();
  await expect.poll(() => selection(window, id)).toBe(url);
  // Calls reach main in order: this click's is there, so one of the drags would be too.
  await openLink(window, id, url);
  await expect.poll(shellCalls).toEqual([{ call: 'openExternal', target: url }]);
});

test('a program that tracks the mouse gets every click but the one that opens a link', async () => {
  test.skip(windows, 'cat -v and stty');
  const { window, id } = await start({ 'notes.txt': 'the notes' });
  // Every movement and click is reported (SGR encoding); `cat -v` prints the reports.
  await typeCommand(launched!, "printf '\\nnotes.txt\\n\\033[?1003h\\033[?1006h'; stty -echo -icanon; cat -v");
  await expectTerminalText(window, id, /^notes\.txt$/m);
  const reports = async () => (await terminalText(window, id)).replace(/\n/g, '').match(/\^\[\[<\d+;\d+;\d+[Mm]/g) ?? [];
  const clicks = async () => (await reports()).filter((report) => /<(0|4|8|16);/.test(report));

  await point(window, id, 'notes.txt', 3);
  await expect.poll(() => link(window, id)).toMatchObject({ text: 'notes.txt' });
  await window.mouse.down();
  await window.mouse.up();
  await expect.poll(async () => (await clicks()).length).toBe(2);

  await openLink(window, id, 'notes.txt');
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'notes.txt' });
  expect((await mindal(launched!.dataDir, ['view', 'close', id])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  // Reports come in order: the next plain click's are there, so one of the click on the link would be too.
  await point(window, id, 'notes.txt', 20);
  await window.mouse.down();
  await window.mouse.up();
  await expect.poll(async () => (await clicks()).length).toBe(4);
  expect((await clicks()).slice(2).every((report) => report.includes(';21;'))).toBe(true);
  await window.keyboard.press('Control+c');
});

test('a row that is redrawn all the time keeps its link and its underline', async () => {
  test.skip(windows, 'a bash loop');
  const { window, id } = await start({ 'src/busy.ts': 'busy' });
  await typeCommand(launched!, "i=0; while [ $i -lt 2000 ]; do i=$((i+1)); printf '\\rsrc/busy.ts:3 tick%d' $i; sleep 0.02; done");
  await expectTerminalText(window, id, /^src\/busy\.ts:3 tick\d+$/m);
  await point(window, id, 'src/busy.ts:3');
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: 'src/busy.ts:3', underlined: true });
  // Longer than main's answers count as fresh; read in the page once per frame.
  const seen = await window.evaluate(async (session) => {
    const debug = (window as unknown as { mindalDebug: { link(id: string): { text: string; underlined: boolean } | null } }).mindalDebug;
    const states = new Set<string>();
    for (const end = performance.now() + 3000; performance.now() < end; ) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      states.add(JSON.stringify(debug.link(session)));
    }
    return [...states];
  }, id);
  expect(seen).toEqual([JSON.stringify({ text: 'src/busy.ts:3', underlined: true })]);
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'busy.ts:3' });
});

test('a name becomes a link once its file is there, and a file that has gone gives an error message', async () => {
  const { window, id, dir } = await start({ 'gone.txt': 'x' });
  await print(window, id, 'later.txt', 'gone.txt');
  await point(window, id, 'gone.txt');
  await expect.poll(() => link(window, id)).toMatchObject({ text: 'gone.txt' });
  await point(window, id, 'later.txt');
  expect(await link(window, id)).toBeNull();
  // Main's answer gets old while the pointer rests there.
  await window.waitForTimeout(2200);
  writeFiles(dir, { 'later.txt': 'now' });
  await point(window, id, 'gone.txt');
  await point(window, id, 'later.txt');
  await expect.poll(() => link(window, id)).toEqual({ text: 'later.txt', underlined: false });

  await point(window, id, 'gone.txt');
  await window.keyboard.down(MODIFIER);
  await expect.poll(() => link(window, id)).toEqual({ text: 'gone.txt', underlined: true });
  rmSync(join(dir, 'gone.txt'));
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  await expect(window.locator('.error-bar')).toContainText('gone.txt');
  expect(await viewerState(window, id)).toBeNull();
});

test('an OSC 8 link with a file: URL opens as its path does', async () => {
  test.skip(windows, 'printf');
  const { window, id, dir } = await start({ 'read me.txt': 'linked' });
  const url = pathToFileURL(join(dir, 'read me.txt')).href;
  await typeCommand(launched!, `printf '\\033]8;;%s\\033\\\\LINKED\\033]8;;\\033\\\\\\n' '${url}'`);
  await expectTerminalText(window, id, /^LINKED$/m);
  await point(window, id, 'LINKED');
  await expect.poll(() => link(window, id)).toMatchObject({ text: url });
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.down(MODIFIER);
  await window.mouse.down();
  await window.mouse.up();
  await window.keyboard.up(MODIFIER);
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'read me.txt' });
  expect((await sessionOf(launched!.dataDir, id)).viewer).toMatchObject({ target: join(dir, 'read me.txt'), revision: 1 });
  expect(await shellCalls()).toEqual([]);
});

test('a click on a link in the other pane of a split opens the file there and focuses that pane', async () => {
  const { window, dataDir, id } = await start({ 'a.txt': 'left' });
  await print(window, id, 'a.txt');
  const { id: right } = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--split-of', id, '--name', 'right']);
  await expectTerminalText(window, right, PROMPT_AT_END_WRAPPED, 20_000);
  expect((await mindal(dataDir, ['session', 'select', right])).code).toBe(0);
  await expect.poll(() => selectedSession(window)).toBe(right);
  await openLink(window, id, 'a.txt');
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'a.txt', focused: true });
  expect(await selectedSession(window)).toBe(id);
  expect(await viewerState(window, right)).toBeNull();
});
