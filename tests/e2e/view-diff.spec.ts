// A diff in the viewer (`mindal view diff`): Mindal's own page in the sandboxed frame, fed by the
// CLI's stdin. The files with their marks, counts and line numbers in the terminal theme's colours
// (screenshots in dark, light and two columns), HTML in a diff as text, a new theme; the files' list,
// collapsing, the steps between changes, columns and wrapping by mouse and keys, none of which reach
// the terminal, and Close Session's key; the search, also from the strip, in a collapsed file and
// for a word made of the page's own keys, closed at its match and opened again without moving; the
// command again, in the same page with the reader's place and choices, also without the reader's file
// or line and in a hidden session, also over two runs there and in a window without frames; a diff
// that the page cannot read or draw, whose message alone is selected and copied then; what is
// refused; the page's isolation; a narrow split, a session
// hidden while its diff arrives, and the last line in reach with a larger font. Selecting by
// dragging, also beyond the view's edge, by a click and Shift+click, by a double click and Select All,
// in one and two columns: the code alone is copied, also once its rows are out of view, over a
// collapsed file and after the command's next run (screenshots of both). A line by a triple click, a
// cut line with its end, wrapped lines; a click selects nothing, and a drag scrolls from inside the edges.
// A diff of over 100,000 lines, in many files and in one: the time until it shows and the page's memory,
// also while PageDown is held; the rows of one long file and of many small ones, which the page lets go
// of. A diff that is slow to come, asked for once.
import { expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { ansiColor, DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import {
  copied,
  expectTerminalText,
  knownViewer,
  launchApp,
  mac,
  mindal,
  mindalJson,
  pressShortcut,
  PROMPT,
  readySelectedSession,
  screenshot,
  sessionRow,
  shownPanes,
  typeCommand,
  viewerFrame,
  viewerState,
  type CliResult,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

async function start(): Promise<LaunchedApp & { id: string }> {
  launched = await launchApp();
  return { ...launched, id: await readySelectedSession(launched) };
}

/** A changed file's part: a hunk of 11 lines with one changed line for each number, which is the changed line's. */
function changedFile(path: string, changes: number[], word = 'value'): string {
  const hunks = changes.map((at) => {
    const around = (from: number): string => Array.from({ length: 5 }, (_, i) => ` const ${word}${from + i} = compute(${from + i}, 'text');\n`).join('');
    return `@@ -${at - 5},11 +${at - 5},11 @@ export function part${at}(input: string): number {\n${around(at - 5)}-  return old(${at}); // before\n+  return fresh(${at}); // after\n${around(at + 1)}`;
  });
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n${hunks.join('')}`;
}

const HTML = '<img src="x" onerror="document.title=\'ran\'"><script>document.title = "ran"</script>';
const NEW_FILE = `diff --git a/src/page.html b/src/page.html\nnew file mode 100644\nindex 0000000..3333333\n--- /dev/null\n+++ b/src/page.html\n@@ -0,0 +1,2 @@\n+${HTML}\n+<b>bold</b>\n`;
const DELETED = 'diff --git a/old notes.txt b/old notes.txt\ndeleted file mode 100644\nindex 4444444..0000000\n--- a/old notes.txt\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-one\n-two\n-three\n';
const RENAMED = 'diff --git a/lib/was.ts b/lib/now.ts\nsimilarity index 100%\nrename from lib/was.ts\nrename to lib/now.ts\n';
const BINARY = 'diff --git a/logo.png b/logo.png\nindex 5555555..6666666 100644\nBinary files a/logo.png and b/logo.png differ\n';
const SMALL = changedFile('src/app/main.ts', [12, 40]) + NEW_FILE + DELETED + RENAMED + BINARY;
/** Every 20th line changed. */
const every20 = (count: number): number[] => Array.from({ length: count }, (_, i) => 20 * (i + 1));
/** Three files with changes, far longer than a screen. */
const LONG = changedFile('src/one.ts', every20(10)) + changedFile('src/two.ts', every20(10), 'other') + changedFile('src/three.ts', every20(10), 'third');

function viewDiff(dataDir: string, session: string, diff: string, ...more: string[]): Promise<CliResult> {
  return mindal(dataDir, ['view', 'diff', session, ...more], {}, diff);
}

/** Shows a diff and waits until its page has drawn it. */
async function open(window: Page, dataDir: string, session: string, diff: string, ...more: string[]): Promise<Frame> {
  const result = await viewDiff(dataDir, session, diff, ...more);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  await expect(viewerFrame(window, session).locator('.file').first()).toBeVisible();
  const handle = await window.locator(`.pane[data-session="${session}"] .viewer-frame`).elementHandle();
  const frame = (await handle!.contentFrame())!;
  // The keyboard comes to the page a moment after its files: a key pressed before that can be lost.
  if (await window.locator(`.pane.focused[data-session="${session}"]`).count()) {
    await expect.poll(() => frame.evaluate(() => document.hasFocus() && document.activeElement?.id === 'diff')).toBe(true);
  }
  return frame;
}

interface View {
  /** The bar's text beside the steps. */
  at: string;
  /** The files' headers in view, a sticking one first: their paths, `▸` before a collapsed one. */
  files: string[];
  /** The text of the lines wholly in view, top to bottom. */
  lines: string[];
  twoColumns: boolean;
  wrapping: boolean;
}

function view(frame: Frame): Promise<View> {
  return frame.evaluate(() => {
    const area = document.querySelector('#diff')!.getBoundingClientRect();
    const inView = (element: Element, top = area.top): boolean => {
      const box = element.getBoundingClientRect();
      return box.top >= top - 1 && box.bottom <= area.bottom + 1;
    };
    const headers = [...document.querySelectorAll<HTMLElement>('#diff .file')].filter((file) => inView(file)).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const under = headers[0]?.getBoundingClientRect();
    const rows = [...document.querySelectorAll('diffs-container')].flatMap((file) => [...file.shadowRoot!.querySelectorAll<HTMLElement>('[data-content] [data-line]')]);
    const pressed = (button: string): boolean => document.querySelector(button)!.getAttribute('aria-pressed') === 'true';
    return {
      at: document.querySelector('.at')!.textContent!,
      files: headers.map((file) => (file.querySelector('.fold')!.textContent === '▸' ? '▸ ' : '') + file.querySelector('.path')!.textContent),
      lines: rows
        .filter((row) => inView(row, under && under.top <= area.top + 1 ? under.bottom : area.top))
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .map((row) => row.textContent!.replace(/\n$/, '')),
      twoColumns: pressed('.columns'),
      wrapping: pressed('.wrap'),
    };
  });
}

/** The header of a file near the view. */
const header = (frame: Frame, path: string) => frame.locator('#diff .file', { hasText: path });

const at = async (frame: Frame): Promise<string> => (await view(frame)).at;

/** Presses the search's key. */
const find = (window: Page): Promise<void> => pressShortcut(window, 'Meta+F', 'Control+F');

/** `#rrggbb` as CSS's computed `rgb(r, g, b)`. */
function rgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

test('shows the files of a diff with their marks, counts and line numbers, in the terminal theme’s colours', async () => {
  const { app, window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, SMALL, '--title', 'Fix src/app: the parts');
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'Fix src/app: the parts', sandbox: 'allow-scripts', focused: true });
  await expect(window.locator('.viewer-browser')).toBeHidden();
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.find((session) => session.id === id)!.viewer).toEqual({ kind: 'diff', target: 'Fix src/app: the parts', js: false, revision: 1, line: null, column: null });

  // Every file, by its name, what happened to it and its counts.
  await frame.locator('.show-files').click();
  await expect(frame.locator('#files .row')).toHaveText([/^src\/app\/main\.ts\+2−2$/, /^src\/page\.htmlNew\+2$/, /^old notes\.txtDeleted−3$/, /^lib\/was\.ts → lib\/now\.tsRenamed$/, /^logo\.pngBinary$/]);
  await expect(frame.locator('.show-files')).toHaveText(/^5 files\+4−5/);
  await window.keyboard.press('Escape');
  await expect(frame.locator('#files')).toBeHidden();
  expect(await at(frame)).toBe('4 changes');

  // The numbers beside the lines: the old file's for a removed line, the new file's for the others.
  const numbers = await frame.evaluate(() => [...document.querySelector('diffs-container')!.shadowRoot!.querySelectorAll('[data-gutter] [data-column-number]')].slice(4, 8).map((cell) => cell.textContent!.trim()));
  expect(numbers).toEqual(['11', '12', '12', '13']);

  // HTML in a diff is text.
  const html = frame.locator('[data-content] [data-line]', { hasText: 'onerror' });
  await expect(html).toHaveText(HTML);
  expect(await frame.evaluate(() => [document.title, document.querySelectorAll('img').length])).toEqual(['Fix src/app: the parts', 0]);
  await screenshot(window, 'view-diff-dark');

  await window.keyboard.press('s');
  await expect.poll(async () => (await view(frame)).twoColumns).toBe(true);
  await expect(frame.locator('[data-additions] [data-line]', { hasText: 'fresh(12)' })).toBeVisible();
  await expect(frame.locator('[data-deletions] [data-line]', { hasText: 'old(12)' })).toBeVisible();
  await screenshot(window, 'view-diff-two-columns');

  // A new theme recolours the page, which stays as it is.
  const colours = (): Promise<string[]> => frame.evaluate(() => [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector('.file .added')!).color]);
  expect(await colours()).toEqual([rgb(DARK_THEME.background!), rgb(ansiColor(DARK_THEME, 'brightGreen'))]);
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).code).toBe(0);
  await expect.poll(async () => (await colours())[0]).toBe(rgb(LIGHT_THEME.background!));
  expect((await view(frame)).twoColumns).toBe(true);
  await window.keyboard.press('s');
  await expect.poll(async () => (await view(frame)).twoColumns).toBe(false);
  await screenshot(window, 'view-diff-light');

  // Close Session's key closes the page, not the session.
  await app.evaluate(({ BrowserWindow }, onMac) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    const modifiers: Array<'meta' | 'control' | 'shift'> = onMac ? ['meta'] : ['control', 'shift'];
    for (const type of ['keyDown', 'keyUp'] as const) contents.sendInputEvent({ type, keyCode: 'W', modifiers });
  }, mac);
  await expect.poll(() => knownViewer(window, id)).toBeNull();
  await typeCommand(launched!, 'echo still-$((40 + 2))');
  await expectTerminalText(window, id, /still-42/);
});

test('goes through files and changes by mouse and keys, which never reach the terminal', async () => {
  const { window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG);
  expect(await view(frame)).toMatchObject({ at: '30 changes', twoColumns: false, wrapping: false });

  // The steps: by the keys, and by the buttons; the change comes below the file's name.
  await window.keyboard.press(']');
  await expect.poll(() => at(frame)).toBe('1 of 30');
  for (const number of [2, 3, 4]) {
    await window.keyboard.press(']');
    await expect.poll(() => at(frame)).toBe(`${number} of 30`);
  }
  await expect.poll(async () => (await view(frame)).lines.slice(2, 5)).toEqual(["const value79 = compute(79, 'text');", '  return old(80); // before', '  return fresh(80); // after']);
  expect((await view(frame)).files[0]).toBe('src/one.ts');
  await frame.locator('.step').last().click();
  await expect.poll(() => at(frame)).toBe('5 of 30');
  await frame.locator('.step').first().click();
  await window.keyboard.press('[');
  await expect.poll(() => at(frame)).toBe('3 of 30');

  // The number follows the reader's own scrolling.
  await window.keyboard.press('End');
  await expect.poll(() => at(frame)).toBe('30 of 30');
  await expect(frame.locator('.step').last()).toBeDisabled();
  await window.keyboard.press('Home');
  await expect.poll(() => at(frame)).toBe('30 changes');

  // A collapsed file: its changes are passed by and not counted.
  await header(frame, 'src/one.ts').click();
  await expect.poll(() => view(frame)).toMatchObject({ at: '20 changes', files: ['▸ src/one.ts', 'src/two.ts'] });
  await window.keyboard.press(']');
  await expect.poll(() => view(frame)).toMatchObject({ at: '1 of 20', files: ['src/two.ts'] });

  // The list, by keys: it opens at the file in view, and going to a collapsed file expands it.
  await window.keyboard.press('f');
  await expect(frame.locator('#files .row[aria-selected="true"]')).toContainText('src/two.ts');
  await screenshot(window, 'view-diff-files');
  await window.keyboard.press('ArrowUp');
  await window.keyboard.press('Enter');
  await expect(frame.locator('#files')).toBeHidden();
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/one.ts');
  expect(await at(frame)).toBe('30 changes');
  // And by the mouse.
  await frame.locator('.show-files').click();
  await frame.locator('#files .row', { hasText: 'src/three.ts' }).click();
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/three.ts');
  await expect.poll(() => at(frame)).toBe('20 of 30');
  // A click beside the open list closes it.
  await window.keyboard.press('f');
  await expect(frame.locator('#files')).toBeVisible();
  await frame.locator('#diff').click({ position: { x: 700, y: 300 } });
  await expect(frame.locator('#files')).toBeHidden();

  // Over the last screen too the list opens at the file whose name is at the top, not at a lower one.
  await window.keyboard.press('End');
  await expect.poll(() => at(frame)).toBe('30 of 30');
  // Each scroll is drawn a frame later; a wheel turned before that would call End's off.
  const lastLine = async (): Promise<string | undefined> => (await view(frame)).lines.at(-1);
  await expect.poll(lastLine).toBe("const third205 = compute(205, 'text');");
  await window.mouse.wheel(0, -40);
  await expect.poll(lastLine).not.toBe("const third205 = compute(205, 'text');");
  await window.keyboard.press('f');
  await expect(frame.locator('#files .row[aria-selected="true"]')).toContainText((await view(frame)).files[0]!);
  await window.keyboard.press('Escape');

  // A file collapsed by its sticking name: the view goes on with the next one below it.
  await window.keyboard.press('Home');
  for (const _ of [1, 2, 3]) await window.keyboard.press(']');
  await header(frame, 'src/one.ts').click();
  await expect.poll(async () => (await view(frame)).files.slice(0, 2)).toEqual(['▸ src/one.ts', 'src/two.ts']);

  // Columns and wrapping, by keys and buttons.
  await window.keyboard.press('s');
  await window.keyboard.press('w');
  await expect.poll(() => view(frame)).toMatchObject({ twoColumns: true, wrapping: true });
  await frame.locator('.columns').click();
  await frame.locator('.wrap').click();
  await expect.poll(() => view(frame)).toMatchObject({ twoColumns: false, wrapping: false });

  // The keyboard stayed in the page: the terminal has none of the keys.
  expect((await mindal(dataDir, ['view', 'close', id])).code).toBe(0);
  await expect.poll(() => knownViewer(window, id)).toBeNull();
  await typeCommand(launched!, 'echo clean-$((40 + 2))');
  await expectTerminalText(window, id, new RegExp(`${PROMPT}echo clean-\\$\\(\\(40 \\+ 2\\)\\)\\s+clean-42`));
});

test('finds text over the whole diff, also in a collapsed file and from the strip; the page’s own keys are letters in its field', async () => {
  const { window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG + changedFile('src/last.ts', [40], 'swift_fw]'));
  const field = frame.locator('.find input');
  const count = frame.locator('.find .count');
  await find(window);
  await expect(field).toBeFocused();
  await window.keyboard.type('swift_fw]4');
  await expect(field).toHaveValue('swift_fw]4');
  await expect(count).toHaveText('1 of 5');
  await expect.poll(async () => (await view(frame)).files).toContain('src/last.ts');
  expect(await view(frame)).toMatchObject({ twoColumns: false, wrapping: false });
  await expect(frame.locator('#files')).toBeHidden();
  await screenshot(window, 'view-diff-search');

  // The steps go round the ends.
  await window.keyboard.press('Shift+Enter');
  await expect(count).toHaveText('5 of 5');
  await window.keyboard.press('Enter');
  await expect(count).toHaveText('1 of 5');
  await field.fill('nowhere');
  await expect(count).toHaveText('No matches');
  await window.keyboard.press('Escape');
  await expect(field).toBeHidden();
  expect(await viewerState(window, id)).toMatchObject({ shown: true });
  // The page has the keyboard again.
  await window.keyboard.press('w');
  await expect.poll(async () => (await view(frame)).wrapping).toBe(true);

  // A match in a collapsed file expands it. The search's key pressed in the strip opens the field.
  await window.keyboard.press('Home');
  await header(frame, 'src/one.ts').click();
  await expect.poll(async () => (await view(frame)).files[0]).toBe('▸ src/one.ts');
  await window.locator('.viewer-close').focus();
  await find(window);
  await expect(field).toBeFocused();
  await field.fill('fresh(100)');
  await expect(count).toHaveText(/ of 3$/);
  for (let i = 0; i < 3 && (await count.textContent()) !== '1 of 3'; i++) await window.keyboard.press('Enter');
  await expect.poll(() => view(frame)).toMatchObject({ at: expect.stringMatching(/ of 31$/), files: ['src/one.ts'] });
  await expect.poll(async () => (await view(frame)).lines).toContain('  return fresh(100); // after');
});

/** How far the files near the view are scrolled sideways, the furthest one. */
const sideways = (frame: Frame): Promise<number> =>
  frame.evaluate(() => Math.max(...[...document.querySelectorAll('diffs-container')].flatMap((file) => [...file.shadowRoot!.querySelectorAll('[data-code]')].map((code) => code.scrollLeft))));

test('leaves the view at the match when the search closes, and where it is when the search opens again', async () => {
  const { window, dataDir, id } = await start();
  const far = `${'far '.repeat(150)}away`;
  const frame = await open(window, dataDir, id, LONG.replace('old(140); // before', `old(140); // ${far}`));
  const field = frame.locator('.find input');
  const count = frame.locator('.find .count');
  const showsMatch = (line: string) => expect.poll(async () => (await view(frame)).lines).toContain(line);

  // Typed and closed at once, without Enter; and after a click in the diff.
  await find(window);
  await window.keyboard.type('third119');
  await expect(count).toHaveText('1 of 1');
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/three.ts');
  const there = (await view(frame)).lines;
  await window.keyboard.press('Escape');
  await expect(field).toBeHidden();
  await frames(frame, 30);
  expect((await view(frame)).lines).toEqual(there);
  await window.keyboard.press('Home');
  await find(window);
  await window.keyboard.type('other119');
  await showsMatch("const other119 = compute(119, 'text');");
  await frame.locator('#diff').click({ position: { x: 700, y: 300 } });
  const clicked = (await view(frame)).lines;
  await window.keyboard.press('Escape');
  await expect(field).toBeHidden();
  await frames(frame, 30);
  expect((await view(frame)).lines).toEqual(clicked);

  // Opened again: the last text is marked and the view stays, a collapsed file too, until a step.
  await window.keyboard.press('Home');
  await header(frame, 'src/one.ts').click();
  await expect.poll(async () => (await view(frame)).files[0]).toBe('▸ src/one.ts');
  await find(window);
  await expect(field).toHaveValue('other119');
  await expect(count).toHaveText('1 of 1');
  await frames(frame, 30);
  expect((await view(frame)).files[0]).toBe('▸ src/one.ts');
  await window.keyboard.press('Enter');
  await showsMatch("const other119 = compute(119, 'text');");

  // The step's key opens the field and goes to the first match from the view on.
  await field.fill('return fresh(');
  await expect(count).toHaveText(/ of 30$/);
  await window.keyboard.press('Escape');
  await window.keyboard.press('Home');
  await pressShortcut(window, 'Meta+G', 'F3');
  await expect(count).toHaveText('1 of 30');
  await window.keyboard.press('Escape');

  // A step to a change shows its lines' beginnings, also after a match far to the right.
  await find(window);
  await field.fill('away');
  await expect(count).toHaveText('1 of 1');
  await expect.poll(() => sideways(frame)).toBeGreaterThan(500);
  await window.keyboard.press('Escape');
  await window.keyboard.press('[');
  await window.keyboard.press(']');
  await expect.poll(() => sideways(frame)).toBe(0);
});

test('takes a second run’s lines into a file that the search unfolded, and folds that file again', async () => {
  const { window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG);
  const unfoldBySearch = async (): Promise<void> => {
    await window.keyboard.press('Home');
    await header(frame, 'src/one.ts').click();
    await expect.poll(() => view(frame)).toMatchObject({ at: '20 changes', files: ['▸ src/one.ts', 'src/two.ts'] });
    await find(window);
    await frame.locator('.find input').fill('fresh(20)');
    await expect(frame.locator('.find .count')).toHaveText('1 of 3');
  };
  await unfoldBySearch();
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/one.ts');
  await window.keyboard.press('Escape');
  // The same text again only marks its matches: the first step goes to the first one, in the folded file.
  await unfoldBySearch();
  expect((await view(frame)).files[0]).toBe('▸ src/one.ts');
  await window.keyboard.press('Enter');
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/one.ts');
  await expect(frame.locator('.find .count')).toHaveText('1 of 3');
  await window.keyboard.press('Escape');
  expect((await viewDiff(dataDir, id, LONG.replace('fresh(20); // after', 'newest(20); // after'))).code).toBe(0);
  await expect.poll(async () => (await view(frame)).lines).toContain('  return newest(20); // after');
});

test('stays near the reader’s place when a second run has lost their file or line, also in a hidden session', async () => {
  const { window, dataDir, id } = await start();
  const [one, two, three] = [changedFile('src/one.ts', every20(10)), changedFile('src/two.ts', every20(10), 'other'), changedFile('src/three.ts', every20(10), 'third')];
  const frame = await open(window, dataDir, id, LONG);
  for (let number = 1; number <= 15; number++) {
    await window.keyboard.press(']');
    await expect.poll(() => at(frame)).toBe(`${number} of 30`);
  }
  // The reader's file is gone: on to the next one, and `]` goes to its first change.
  expect((await viewDiff(dataDir, id, one + three)).code).toBe(0);
  await expect.poll(() => view(frame)).toMatchObject({ at: '10 of 20', files: ['src/three.ts'] });
  await window.keyboard.press(']');
  await expect.poll(() => at(frame)).toBe('11 of 20');
  await expect.poll(async () => (await view(frame)).lines).toContain('  return fresh(20); // after');
  // No file is next: on behind the one before, here the diff's end.
  expect((await viewDiff(dataDir, id, one)).code).toBe(0);
  await expect.poll(() => at(frame)).toBe('10 of 10');
  await expect.poll(async () => (await view(frame)).lines.at(-1)).toBe("const value205 = compute(205, 'text');");
  // At the top the reader stays at the top, whatever comes first.
  await window.keyboard.press('Home');
  expect((await viewDiff(dataDir, id, two + one)).code).toBe(0);
  await expect.poll(() => view(frame)).toMatchObject({ at: '20 changes', files: ['src/two.ts'] });

  // The session is hidden when its reader's line goes: the page is at the nearest one once it is shown.
  for (let number = 1; number <= 15; number++) {
    await window.keyboard.press(']');
    await expect.poll(() => at(frame)).toBe(`${number} of 20`);
  }
  await expect.poll(async () => (await view(frame)).lines).toContain('  return fresh(100); // after');
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'other-one']);
  await sessionRow(window, 'other-one').click();
  await expect(window.locator(`.pane[data-session="${id}"]`)).toBeHidden();
  const shorter = every20(40).filter((line) => line < 80 || line > 120);
  expect((await viewDiff(dataDir, id, two + changedFile('src/one.ts', shorter))).code).toBe(0);
  await expect.poll(() => frame.evaluate(() => document.querySelector('.show-files')!.textContent)).toContain('+47');
  await window.locator('.session').first().click();
  await expect.poll(async () => (await view(frame)).lines[0]).toBe("const value135 = compute(135, 'text');");
  expect((await view(frame)).files[0]).toBe('src/one.ts');
});

/** Runs the command again and waits until the page has taken the diff, also out of sight. */
async function runAgain(frame: Frame, dataDir: string, session: string, diff: string): Promise<void> {
  expect((await viewDiff(dataDir, session, diff)).code).toBe(0);
  const files = diff.split('diff --git ').length - 1;
  const added = diff.split('\n+  return').length - 1;
  await expect.poll(() => frame.evaluate(() => document.querySelector('.show-files')!.textContent)).toMatch(new RegExp(`^${files} files?\\+${added}−`));
}

test('stays at the reader’s place over two runs in a hidden session, the first of which lost their file', async () => {
  const { window, dataDir, id } = await start();
  const [one, two] = [changedFile('src/one.ts', every20(10)), changedFile('src/two.ts', every20(10), 'other')];
  const later = changedFile('src/zz.ts', every20(30), 'later');
  const oneEnd = "const value205 = compute(205, 'text');";
  const frame = await open(window, dataDir, id, one + two);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'other-one']);
  const run = (diff: string): Promise<void> => runAgain(frame, dataDir, id, diff);
  const runs = async (...diffs: string[]): Promise<void> => {
    await sessionRow(window, 'other-one').click();
    await expect(window.locator(`.pane[data-session="${id}"]`)).toBeHidden();
    for (const diff of diffs) await run(diff);
    await window.locator('.session').first().click();
    await expect(window.locator(`.pane[data-session="${id}"]`)).toBeVisible();
  };
  const goToEnd = async (diff: string, changes: number): Promise<void> => {
    await run(diff);
    await frame.locator('#diff').click({ position: { x: 700, y: 300 } });
    await window.keyboard.press('End');
    await expect.poll(() => at(frame)).toBe(`${changes} of ${changes}`);
  };

  // Behind the file before theirs: with another one before it, and with one after it.
  await goToEnd(one + two, 20);
  await runs(one, changedFile('src/zero.ts', every20(10), 'zero') + one);
  await expect.poll(async () => (await view(frame)).lines.at(-1)).toBe(oneEnd);
  expect(await at(frame)).toBe('20 of 20');
  await goToEnd(one + two, 20);
  await runs(one, one + later);
  await expect.poll(async () => (await view(frame)).lines.at(-1)).toBe(oneEnd);
  expect(await at(frame)).toBe('10 of 40');

  // That file is gone too: at the start of the one after it, over a third run too.
  await goToEnd(one + two, 20);
  await runs(one, one + later, changedFile('src/a.ts', every20(3), 'first') + later);
  await expect.poll(() => view(frame)).toMatchObject({ at: '3 of 33', files: ['src/zz.ts'] });

  // No file of the reader's diff is left: at the start, whatever comes first then.
  await goToEnd(one + two, 20);
  await runs(later, changedFile('src/a.ts', every20(3), 'first') + later);
  await expect.poll(() => view(frame)).toMatchObject({ at: '33 changes', files: ['src/a.ts'] });

  // Their file goes in the second run, after another one came before it: at the start of the next one.
  await run(one + two);
  await window.keyboard.press('Home');
  for (let number = 1; number <= 4; number++) {
    await window.keyboard.press(']');
    await expect.poll(() => at(frame)).toBe(`${number} of 20`);
  }
  const before = changedFile('src/a.ts', every20(10), 'first');
  await runs(before + one + two, before + two);
  await expect.poll(() => view(frame)).toMatchObject({ at: '10 of 20', files: ['src/two.ts'] });
});

test('stays at the reader’s place over two runs in a window that draws no frames', async () => {
  const { window, dataDir, id } = await start();
  const [one, two] = [changedFile('src/one.ts', every20(10)), changedFile('src/two.ts', every20(10), 'other')];
  // Each diff has another number of changes, by which it is told that the page took it.
  const [zero, last] = [changedFile('src/zero.ts', every20(11), 'zero'), changedFile('src/zz.ts', every20(12), 'later')];
  const frame = await open(window, dataDir, id, one + two);
  // A hidden, minimized or covered window has none, but under Playwright they keep coming there:
  // the page's own are held back instead. The page keeps its size, unlike in a hidden session.
  const runs = async (...diffs: string[]): Promise<void> => {
    await runAgain(frame, dataDir, id, one + two);
    await window.keyboard.press('Home');
    for (let number = 1; number <= 14; number++) {
      await window.keyboard.press(']');
      await expect.poll(() => at(frame)).toBe(`${number} of 20`);
    }
    await expect.poll(async () => (await view(frame)).lines).toContain('  return fresh(80); // after');
    await frame.evaluate(() => {
      const { requestAnimationFrame, cancelAnimationFrame } = globalThis;
      const held = new Map<number, FrameRequestCallback>();
      let count = 0;
      globalThis.requestAnimationFrame = (callback) => (held.set(--count, callback), count);
      globalThis.cancelAnimationFrame = (frameId) => void (held.delete(frameId) || cancelAnimationFrame(frameId));
      (globalThis as { drawAgain?: () => void }).drawAgain = () => {
        Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame });
        for (const callback of held.values()) requestAnimationFrame(callback);
      };
    });
    for (const diff of diffs) await runAgain(frame, dataDir, id, diff);
    await frame.evaluate(drawAgain);
    await frames(frame, 3);
  };

  // Behind the file before theirs, with another one before it.
  await runs(one, zero + one);
  await expect.poll(async () => (await view(frame)).lines.at(-1)).toBe("const value205 = compute(205, 'text');");
  expect(await at(frame)).toBe('21 of 21');
  // No file of the reader's diff is left: at the start.
  await runs(one, zero + last);
  await expect.poll(() => view(frame)).toMatchObject({ at: '23 changes', files: ['src/zero.ts'] });
  expect(await scrolled(frame)).toBe(0);
  // Their file goes after another one came before it.
  await runs(zero + one + two + last, zero + one + last);
  await expect.poll(() => view(frame)).toMatchObject({ at: '21 of 33', files: ['src/zz.ts'] });
});

/** In the page: has the library fail where it puts a view's first file into the page, until `drawAgain`. */
function failDrawing(): void {
  const { prepend } = Element.prototype;
  Element.prototype.prepend = function (this: Element, ...nodes) {
    if (nodes[0] instanceof Element && nodes[0].matches('diffs-container')) throw new Error('cannot draw');
    prepend.apply(this, nodes);
  };
  (globalThis as { drawAgain?: () => void }).drawAgain = () => (Element.prototype.prepend = prepend);
}
const drawAgain = (): void => (globalThis as { drawAgain?: () => void }).drawAgain!();

test('says on the page that a diff could not be shown, and shows the command’s next run', async () => {
  const { app, window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG);
  await selectAll(launched!);
  await expect.poll(() => highlighted(frame)).not.toBe('');
  // The next answer to `?diff` is one that the page fails on, the one after it does not come.
  await frame.evaluate(() => {
    const { fetch } = globalThis;
    const answers = [() => Promise.resolve({ ok: true, text: () => Promise.resolve(null) } as unknown as Response), () => Promise.reject(new Error('no answer'))];
    globalThis.fetch = (...request) => (request[0] === '?diff' ? answers.shift() : undefined)?.() ?? fetch(...request);
  });
  expect((await viewDiff(dataDir, id, SMALL, '--title', 'Small')).code).toBe(0);
  await expect(frame.locator('#failure')).toHaveText(/^This diff could not be shown: ./);
  await expect(frame.locator('#diff')).toBeHidden();
  await expect(frame.locator('header')).toBeHidden();
  await screenshot(window, 'view-diff-failure');
  // Nothing of the diff behind it is copied, by Select All either: that takes the message.
  expect(await copied(app)).toBe('nothing copied');
  await selectAll(launched!);
  await expect.poll(() => highlighted(frame)).not.toBe('');
  expect((await copied(app)).trim()).toBe(await frame.locator('#failure').textContent());

  // The diff before it, whose text the page had last.
  expect((await viewDiff(dataDir, id, LONG)).code).toBe(0);
  await expect(frame.locator('#failure')).toBeHidden();
  await expect(frame.locator('.show-files')).toHaveText(/^3 files/);
  await expect.poll(async () => (await view(frame)).lines.length).toBeGreaterThan(10);
  // The message is no longer selected, and the diff can be again.
  await expect.poll(() => highlighted(frame)).toBe('');
  await selectAll(launched!);
  await expect.poll(() => highlighted(frame)).not.toBe('');
  expect(await copied(app)).toBe(codeOf(LONG));
  await window.keyboard.press(']');
  await expect.poll(() => at(frame)).toBe('1 of 30');

  // One that fails while it is drawn, with the list of files open.
  for (let number = 2; number <= 15; number++) {
    await window.keyboard.press(']');
    await expect.poll(() => at(frame)).toBe(`${number} of 30`);
  }
  await window.keyboard.press('f');
  await expect(frame.locator('#files')).toBeVisible();
  await frame.evaluate(failDrawing);
  expect((await viewDiff(dataDir, id, SMALL)).code).toBe(0);
  await expect(frame.locator('#failure')).toHaveText('This diff could not be shown: cannot draw');
  // The reason can be selected by the mouse, and copied.
  const reason = await frame.locator('#failure').evaluate((failure) => {
    const words = new Range();
    words.setStart(failure.firstChild!, failure.textContent!.indexOf('cannot draw'));
    words.setEnd(failure.firstChild!, failure.textContent!.length);
    const { left, right, top, bottom } = words.getBoundingClientRect();
    return { left, right, y: (top + bottom) / 2 };
  });
  const pane = (await window.locator(`.pane[data-session="${id}"] .viewer-frame`).boundingBox())!;
  await window.mouse.move(pane.x + reason.left + 1, pane.y + reason.y);
  await window.mouse.down();
  await window.mouse.move(pane.x + reason.right + 20, pane.y + reason.y, { steps: 5 });
  await window.mouse.up();
  await expect.poll(() => highlighted(frame)).toBe('cannot draw');
  expect(await copied(app)).toBe('cannot draw');
  // The keys are not those of the page behind it.
  for (const key of ['f', 's', 'w', ']']) await window.keyboard.press(key);
  await find(window);
  await frame.evaluate(drawAgain);
  expect((await viewDiff(dataDir, id, LONG)).code).toBe(0);
  await expect(frame.locator('#failure')).toBeHidden();
  await expect(frame.locator('.show-files')).toHaveText(/^3 files/);
  await expect(frame.locator('#files')).toBeHidden();
  await expect(frame.locator('.find')).toHaveCount(0);
  expect(await view(frame)).toMatchObject({ twoColumns: false, wrapping: false });
  await expect.poll(async () => (await view(frame)).lines.length).toBeGreaterThan(10);
  await window.keyboard.press('Home');
  await window.keyboard.press(']');
  await expect.poll(() => at(frame)).toBe('1 of 30');

  // In a hidden session it is said once the session is shown, and the page rests then.
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'other-one']);
  await sessionRow(window, 'other-one').click();
  await expect(window.locator(`.pane[data-session="${id}"]`)).toBeHidden();
  await frame.evaluate(failDrawing);
  await runAgain(frame, dataDir, id, changedFile('src/four.ts', every20(4)));
  await window.locator('.session').first().click();
  await expect(frame.locator('#failure')).toBeVisible();
  const asked = await frame.evaluate(async () => {
    const { requestAnimationFrame } = globalThis;
    let count = 0;
    globalThis.requestAnimationFrame = (callback) => (count++, requestAnimationFrame(callback));
    await new Promise((done) => setTimeout(done, 300));
    globalThis.requestAnimationFrame = requestAnimationFrame;
    return count;
  });
  expect(asked).toBeLessThan(3);
  await frame.evaluate(drawAgain);
  await runAgain(frame, dataDir, id, LONG);
  await expect(frame.locator('#failure')).toBeHidden();
  await expect.poll(async () => (await view(frame)).lines.length).toBeGreaterThan(10);
});

test('goes to an end and to a change also when another key comes before the next frame', async () => {
  const { window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG);
  /** Both keys in one task, as a busy page gets them: no frame is drawn between them. */
  const press = (...keys: string[]): Promise<void> =>
    frame.evaluate((pressed) => {
      for (const key of pressed) document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, composed: true, cancelable: true }));
    }, keys);
  await window.keyboard.press('End');
  await expect.poll(() => at(frame)).toBe('30 of 30');
  await expect.poll(() => scrolled(frame)).toBeGreaterThan(1000);
  await press('Home', 'PageDown');
  await expect.poll(() => scrolled(frame)).toBe(0);
  await press('End', 'PageUp');
  await expect.poll(() => scrolled(frame)).toBeGreaterThan(1000);
  await press('Home', 'PageDown');
  await expect.poll(() => scrolled(frame)).toBe(0);
  await press(']', 'PageDown');
  await expect.poll(() => scrolled(frame)).toBeGreaterThan(0);
});

test('shows the diff of a second run in the same page, at the same place and with the same choices', async () => {
  const { window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG, '--title', 'First');
  const loadedAt = await frame.evaluate(() => performance.timeOrigin);
  await header(frame, 'src/one.ts').click();
  await window.keyboard.press('s');
  await window.keyboard.press('w');
  for (let i = 0; i < 6; i++) await window.keyboard.press(']');
  await expect.poll(() => view(frame)).toMatchObject({ at: '6 of 20', twoColumns: true, wrapping: true });
  // At the change itself, a few lines below the top: it is in view from the step before, too.
  await expect.poll(async () => (await view(frame)).lines[0]).toBe("const other117 = compute(117, 'text');");
  const before = await view(frame);

  // More lines above the place, in the same file and in one before it, and the last file gone.
  const next = changedFile('src/zero.ts', every20(3)) + changedFile('src/one.ts', every20(12)) + changedFile('src/two.ts', every20(10), 'other').replace(/^(@@.*\n)/m, '$1+brand new\n').replace('+15,11', '+15,12');
  expect((await viewDiff(dataDir, id, next, '--title', 'Second')).code).toBe(0);
  await expect(frame.locator('.show-files')).toHaveText(/^3 files\+26−25/);
  await expect.poll(async () => (await viewerState(window, id))!.label).toBe('Second');
  await expect.poll(() => view(frame)).toMatchObject({ at: '10 of 14', twoColumns: true, wrapping: true, files: before.files, lines: before.lines });
  await window.keyboard.press('Home');
  await expect.poll(async () => (await view(frame)).files).toEqual(['src/zero.ts']);
  await window.keyboard.press('f');
  await window.keyboard.press('Escape');
  expect(await frame.evaluate(() => performance.timeOrigin)).toBe(loadedAt);

  // The reader's file is gone: the page shows what is left.
  expect((await viewDiff(dataDir, id, SMALL)).code).toBe(0);
  await expect(frame.locator('.show-files')).toHaveText(/^5 files/);
  await expect.poll(async () => (await view(frame)).files.length).toBeGreaterThan(0);

  // What is refused says why, and leaves the page alone.
  const revision = (await knownViewer(window, id))!.revision;
  for (const [input, message] of [
    ['', /the diff is empty/],
    ['On branch main\nnothing to commit\n', /not a diff/],
    ['diff --cc a.ts\nindex 1,2..3\n--- a/a.ts\n+++ b/a.ts\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n -b\n++c\n', /combined diff/],
    [SMALL + changedFile('big.ts', [10]).replace("'text'", 'x'.repeat(17 * 1024 * 1024)), /too large: 17\.\d MB/],
  ] as const) {
    const result = await viewDiff(dataDir, id, input);
    expect(result).toMatchObject({ code: 2, stdout: '' });
    expect(result.stderr).toMatch(message);
  }
  expect((await knownViewer(window, id))!.revision).toBe(revision);
});

test('opens nothing for a refused diff; the page reaches neither Mindal nor files nor the web', async () => {
  const { window, dataDir, id } = await start();
  expect((await viewDiff(dataDir, id, '')).code).toBe(2);
  expect(await knownViewer(window, id)).toBeNull();

  const frame = await open(window, dataDir, id, SMALL);
  const reached = await frame.evaluate(async () => {
    const tried = async (what: () => Promise<unknown>): Promise<string> => what().then((answer) => `got ${String(answer)}`, () => 'refused');
    const parent = (): string => {
      try {
        return `got ${globalThis.parent.document.title}`;
      } catch {
        return 'refused';
      }
    };
    return {
      mindal: typeof (window as unknown as { mindal?: unknown }).mindal,
      parent: parent(),
      own: await tried(async () => (await fetch('?info')).status),
      other: await tried(async () => (await fetch('/etc/hosts')).status),
      file: await tried(() => fetch('file:///etc/hosts')),
      web: await tried(() => fetch('https://example.com/')),
      picture: await tried(() => new Promise((resolve, reject) => Object.assign(new Image(), { onload: resolve, onerror: reject, src: 'https://example.com/x.png' }))),
    };
  });
  expect(reached).toEqual({ mindal: 'undefined', parent: 'refused', own: 'got 200', other: 'got 404', file: 'refused', web: 'refused', picture: 'refused' });
});

test('fits a narrow split, shows a diff that came while its session was hidden, and reaches the last line in a larger font', async () => {
  const { window, dataDir, id } = await start();
  const { id: narrow } = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'narrow', '--split-of', id]);
  await expect.poll(() => shownPanes(window)).toEqual([id, narrow]);
  const frame = await open(window, dataDir, narrow, SMALL + LONG);
  // Nothing of the bar lies outside it or over another part of it.
  const bar = (): Promise<{ inside: boolean; apart: boolean }> =>
    frame.evaluate(() => {
      const parts = [...document.querySelectorAll('header button, header .at, header input, header .count')].map((part) => part.getBoundingClientRect()).filter(({ width }) => width > 0).sort((a, b) => a.left - b.left);
      return { inside: parts.every(({ left, right }) => left >= 0 && right <= document.documentElement.clientWidth), apart: parts.every((part, i) => i === 0 || part.left >= parts[i - 1]!.right - 1) };
    });
  expect(await bar()).toEqual({ inside: true, apart: true });
  await frame.locator('.step').last().click();
  await screenshot(window, 'view-diff-narrow');
  await find(window);
  await window.keyboard.type('fresh');
  await expect(frame.locator('.find .count')).toHaveText('1 of 32');
  expect(await bar()).toEqual({ inside: true, apart: true });
  await screenshot(window, 'view-diff-narrow-search');

  // A renamed file among three panes: a folder is there with an ellipsis or not at all, never as a few letters.
  const { id: third } = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'third', '--split-of', narrow]);
  await expect.poll(() => shownPanes(window)).toEqual([id, narrow, third]);
  const renamed = (from: string, to: string): string => `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;
  const names = await open(window, dataDir, third, renamed('a.ts', 'b.ts') + renamed('src/activity.ts', 'src/line.ts') + renamed('src/activity.ts', 'src/activity-line.ts') + renamed('src/activity.ts', 'src/renderer/activity-line-of-a-row-in-the-sidebar.ts'));
  await names.locator('.show-files').click();
  const seen = await names.evaluate(() =>
    [...document.querySelectorAll('#files .row, #diff .file')].map((file) => {
      const box = file.querySelector('.path')!.getBoundingClientRect();
      const parts = [...file.querySelectorAll<HTMLElement>('.folder, .arrow, .name')].filter((part) => part.textContent !== '' && part.getBoundingClientRect().top < box.bottom - 1);
      return parts.map((part) => (part.scrollWidth > part.clientWidth + 1 ? (part.clientWidth < 40 ? 'letters' : `${part.className}…`) : part.textContent)).join('');
    }),
  );
  await screenshot(window, 'view-diff-narrow-renamed');
  expect(seen.every((name) => name.includes('→ ') && !name.includes('letters')), seen.join('\n')).toBe(true);
  expect(seen[0]).toBe('a.ts → b.ts');
  expect(seen[2]).toMatch(/→ (src\/)?activity-line\.ts$/);

  // A session that is not shown gets its diff: it is there, from its start, once the session is shown.
  const hidden = (await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'hidden-one'])).id;
  expect((await viewDiff(dataDir, hidden, LONG)).code).toBe(0);
  await sessionRow(window, 'hidden-one').click();
  const shown = await (async () => {
    await expect(viewerFrame(window, hidden).locator('.file').first()).toBeVisible();
    return (await (await window.locator(`.pane[data-session="${hidden}"] .viewer-frame`).elementHandle())!.contentFrame())!;
  })();
  await expect.poll(async () => (await view(shown)).lines.length).toBeGreaterThan(10);
  expect(await view(shown)).toMatchObject({ at: '30 changes', files: ['src/one.ts'] });

  expect((await mindal(dataDir, ['settings', 'set', 'terminal.font-size', '22'])).code).toBe(0);
  await expect.poll(() => shown.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('22px');
  await shown.locator('#diff').click({ position: { x: 300, y: 200 } });
  await window.keyboard.press('End');
  await expect.poll(async () => (await view(shown)).lines.at(-1)).toBe("const third205 = compute(205, 'text');");
  await screenshot(window, 'view-diff-large-font');
});

/** The code of a diff's lines as they show in one column, or of one side: no marks; each further file under its path. */
function codeOf(diff: string, without: '+' | '-' | '' = ''): string {
  const files = diff.split(/^(?=diff --git )/m).map((file) => {
    const lines = file.trimEnd().split('\n').filter((line) => !/^(diff --git|index|---|\+\+\+|@@) /.test(line) && (without === '' || !line.startsWith(without)));
    return { path: /^\+\+\+ b\/(.*)$/m.exec(file)![1]!, code: lines.map((line) => line.slice(1)).join('\n') };
  });
  return files.map(({ path, code }, i) => (i === 0 ? '' : `${path}\n`) + code).join('\n\n');
}

/** The part of a text from where one string begins to where another one does. */
const between = (text: string, from: string, to: string): string => text.slice(text.indexOf(from), text.indexOf(to));

/** Where a line of the diff begins in the window: the point just left of its first character. */
async function lineStart(frame: Frame, text: string, side = ''): Promise<{ x: number; y: number }> {
  const box = (await frame.locator(`${side} [data-content] > [data-line]`, { hasText: text }).first().boundingBox())!;
  return { x: box.x + 5, y: box.y + box.height / 2 };
}

/** What the browser shows as selected, which is only the drawn part. */
const highlighted = (frame: Frame): Promise<string> => frame.evaluate(() => document.getSelection()!.toString());

async function selectAll(launched: LaunchedApp): Promise<void> {
  // Off macOS the menu has no such role, and the key is the page's.
  if (mac) await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.selectAll());
  else await launched.window.keyboard.press('Control+A');
}

test('copies the code alone of any selection: dragged over screens, by Shift+click, over a collapsed file, all of it', async () => {
  const { app, window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG);
  const code = codeOf(LONG);
  const { mouse } = window;

  // Dragged while the wheel turns, and released at a line's start. The mouse is the frame's own
  // meanwhile, so that a drag beyond the frame's edge goes on.
  await window.locator('.viewer-close').focus();
  const from = await lineStart(frame, 'value18 =');
  await mouse.move(from.x, from.y);
  await mouse.down();
  await mouse.move(from.x + 60, from.y + 40);
  expect(await frame.evaluate(() => document.querySelector('#diff')!.hasPointerCapture(1))).toBe(true);
  for (let i = 0; i < 12 && (await view(frame)).files[0] !== 'src/two.ts'; i++) {
    const { lines } = await view(frame);
    await mouse.wheel(0, 500);
    await expect.poll(async () => (await view(frame)).lines[0]).not.toBe(lines[0]);
  }
  const target = (await view(frame)).lines.filter((line) => line.startsWith('const other'))[3]!;
  const to = await lineStart(frame, target);
  await mouse.move(to.x, to.y);
  await mouse.up();
  expect(await copied(app)).toBe(between(code, 'const value18 =', target));
  expect(await highlighted(frame)).toContain(' = compute(');
  await screenshot(window, 'view-diff-selection');
  // The press gave the page the keyboard, which the viewer's strip had.
  await window.keyboard.press('w');
  await expect.poll(async () => (await view(frame)).wrapping).toBe(true);
  await window.keyboard.press('w');
  await expect.poll(async () => (await view(frame)).wrapping).toBe(false);

  // Neither end nor any selected line is drawn: the selection is the same, and is shown again on the way back.
  await window.keyboard.press('End');
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/three.ts');
  await expect.poll(() => highlighted(frame)).toBe('');
  expect(await copied(app)).toBe(between(code, 'const value18 =', target));
  await window.keyboard.press('Home');
  await expect.poll(() => highlighted(frame)).toMatch(/^const value18 = /);

  // Dragged up to the page's bar and held there, beyond the text's edge: the view goes on to the diff's start.
  await window.keyboard.press('End');
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/three.ts');
  const bottom = await lineStart(frame, 'third199 =');
  await mouse.move(bottom.x, bottom.y);
  await mouse.down();
  await mouse.move(bottom.x, bottom.y - 60);
  await mouse.move(bottom.x, (await frame.locator('header').boundingBox())!.y + 4);
  // Another window takes the focus meanwhile.
  await frame.evaluate(() => globalThis.dispatchEvent(new Event('blur')));
  await expect.poll(() => frame.evaluate(() => document.querySelector('#diff')!.scrollTop), { timeout: 30_000 }).toBe(0);
  await mouse.up();
  expect(await copied(app)).toBe(between(code, 'const value15 =', 'const third199 ='));

  // A click and, a folded file further, Shift+click. The folded file's lines are a part of it.
  const first = await lineStart(frame, 'value16 =');
  await mouse.click(first.x, first.y);
  await expect.poll(() => highlighted(frame)).toBe('');
  await window.keyboard.press('f');
  await window.keyboard.press('ArrowDown');
  await window.keyboard.press('Enter');
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/two.ts');
  await header(frame, 'src/two.ts').click();
  await expect.poll(async () => (await view(frame)).files).toContain('▸ src/two.ts');
  const last = await lineStart(frame, 'third37 =');
  await window.keyboard.down('Shift');
  await mouse.click(last.x, last.y);
  await window.keyboard.up('Shift');
  const over = between(code, 'const value16 =', 'const third37 =');
  expect(over).toContain('\n\nsrc/two.ts\nconst other15 = ');
  expect(await copied(app)).toBe(over);
  await screenshot(window, 'view-diff-selection-files');

  // Another run: the selection stays where its text is the same, also with another file before it, and goes with a changed text.
  const more = changedFile('src/zero.ts', [30], 'zero') + LONG;
  expect((await viewDiff(dataDir, id, more)).code).toBe(0);
  await expect(frame.locator('.show-files')).toHaveText(/^4 files/);
  expect(await copied(app)).toBe(over);
  expect((await viewDiff(dataDir, id, more.replace('other101', 'other_')))).toMatchObject({ code: 0 });
  await expect.poll(() => highlighted(frame)).toBe('');
  expect(await copied(app)).toBe('nothing copied');

  // Select All, of the folded file too.
  await selectAll(launched!);
  await expect.poll(() => highlighted(frame)).not.toBe('');
  expect(await copied(app)).toBe(codeOf(more.replace('other101', 'other_')));

  // A double click takes a word, with which the search begins; its field has the keyboard then, and a selection of its own.
  await window.keyboard.press('Home');
  const word = await lineStart(frame, 'zero26 =');
  await mouse.dblclick(word.x + 70, word.y);
  expect(await copied(app)).toBe('zero26');
  await find(window);
  await expect(frame.locator('.find input')).toHaveValue('zero26');
  await expect(frame.locator('.find .count')).toHaveText('1 of 1');
  await selectAll(launched!);
  expect(await copied(app)).toBe('zero26');
});

test('keeps a selection in two columns on the side it began on', async () => {
  const { app, window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, LONG);
  const { mouse } = window;
  await window.keyboard.press('s');
  await expect.poll(async () => (await view(frame)).twoColumns).toBe(true);

  // Dragged over the other side, and released there at the height of a line.
  const from = await lineStart(frame, 'value16 =', '[data-additions]');
  const beside = await lineStart(frame, 'value38 =', '[data-deletions]');
  await mouse.move(from.x, from.y);
  await mouse.down();
  await mouse.move(from.x + 60, from.y + 40);
  await mouse.move(beside.x, beside.y);
  await mouse.up();
  const added = codeOf(LONG, '-');
  expect(await copied(app)).toBe(between(added, 'const value16 =', 'const value38 ='));
  await expect.poll(() => highlighted(frame)).toMatch(/fresh\(20\)/);
  await screenshot(window, 'view-diff-selection-two-columns');

  // The old side, by a click and Shift+click two files further.
  const old = await lineStart(frame, 'old(20)', '[data-deletions]');
  await mouse.click(old.x, old.y);
  await window.keyboard.press('End');
  await expect.poll(async () => (await view(frame)).files[0]).toBe('src/three.ts');
  const end = await lineStart(frame, 'third204 =', '[data-deletions]');
  await window.keyboard.down('Shift');
  await mouse.click(end.x, end.y);
  await window.keyboard.up('Shift');
  const removed = codeOf(LONG, '+');
  expect(await copied(app)).toBe(between(removed, '  return old(20)', 'const third204 ='));

  await selectAll(launched!);
  await expect.poll(async () => (await copied(app)).length).toBe(codeOf(LONG).length);
  expect(await copied(app)).toBe(codeOf(LONG));
  // Other columns show other lines: nothing is selected then.
  await window.keyboard.press('s');
  await expect.poll(async () => (await view(frame)).twoColumns).toBe(false);
  await expect.poll(() => highlighted(frame)).toBe('');
});

/** A line that is cut on the page, with a word every few characters. */
const CUT_LINE = `const long = ${Array.from({ length: 200 }, (_, i) => `name${i}`).join(' + ')};`;
const WITH_CUT_LINE = `diff --git a/src/long.ts b/src/long.ts
index 1111111..2222222 100644
--- a/src/long.ts
+++ b/src/long.ts
@@ -1,4 +1,4 @@
 const before = 1;
-const short = 2;
+${CUT_LINE}
 const after = 3;
 const last = 4;
${LONG}`;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where the characters of a drawn line are in the window, those that its row shows. */
async function characters(frame: Frame, text: string, side = ''): Promise<Box[]> {
  const at = (await frame.locator('#diff').boundingBox())!;
  const boxes = await frame.locator(`${side} [data-content] > [data-line]`, { hasText: text }).first().evaluate((element) => {
    const { x: left, y: top } = document.querySelector('#diff')!.getBoundingClientRect();
    const all: Box[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement!.closest('button')) continue;
      for (let i = 0; i < node.textContent!.length; i++) {
        const range = new Range();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const { x, y, width, height } = range.getBoundingClientRect();
        all.push({ x: x - left, y: y - top, width, height });
      }
    }
    return all;
  });
  return boxes.map((box) => ({ ...box, x: at.x + box.x, y: at.y + box.y }));
}

/** Which characters begin a further row of a wrapped line. */
const rowStarts = (boxes: Box[]): number[] => boxes.flatMap((box, i) => (i > 0 && box.y > boxes[i - 1]!.y + box.height / 2 ? [i] : []));

/** Runs the page for some frames, in which the library, or a held mouse, would scroll it. */
const frames = (frame: Frame, count: number): Promise<void> =>
  frame.evaluate(async (left) => {
    for (; left > 0; left--) await new Promise((resolve) => requestAnimationFrame(resolve));
  }, count);

const scrolled = (frame: Frame): Promise<number> => frame.evaluate(() => document.querySelector('#diff')!.scrollTop);

test('selects words, whole lines and a cut line’s hidden end, also where lines wrap', async () => {
  const { app, window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, WITH_CUT_LINE);
  const { mouse } = window;

  const line = await lineStart(frame, 'const before');
  await mouse.click(line.x + 40, line.y, { clickCount: 3 });
  expect(await copied(app)).toBe('const before = 1;');

  await window.keyboard.press('w');
  await expect.poll(async () => (await view(frame)).wrapping).toBe(true);
  const button = frame.locator('[data-content] > [data-line] button');
  await expect(button).toBeVisible();
  // The first character of each further row of the wrapped line, which breaks at spaces: at its left half too it is that row's word.
  await expect.poll(async () => rowStarts(await characters(frame, 'const long')).length).toBeGreaterThan(3);
  const wrapped = await characters(frame, 'const long');
  for (const index of rowStarts(wrapped).slice(0, 3)) {
    const box = wrapped[index]!;
    await mouse.dblclick(box.x + box.width * 0.2, box.y + box.height / 2);
    expect(await copied(app)).toBe(/^(\w+|\W+)/.exec(CUT_LINE.slice(index))![0].trim());
  }

  // A drag to the right of the cut line's button takes what the button hides as well.
  const more = (await button.boundingBox())!;
  await mouse.move(line.x, line.y);
  await mouse.down();
  await mouse.move(line.x + 60, line.y + 10);
  await mouse.move(more.x + more.width + 10, more.y + more.height - 3);
  await mouse.up();
  expect(await copied(app)).toBe(`const before = 1;\nconst short = 2;\n${CUT_LINE}`);

  // Two wrapped columns: from a wrapped row's start in the new one, over the old one, and back.
  await window.keyboard.press('s');
  await expect.poll(async () => (await view(frame)).twoColumns).toBe(true);
  await expect(frame.locator('[data-deletions] [data-content] > [data-line]', { hasText: 'const short' })).toBeVisible();
  const narrow = await characters(frame, 'const long', '[data-additions]');
  const second = rowStarts(narrow)[0]!;
  const from = narrow[second]!;
  await mouse.move(from.x + 1, from.y + from.height / 2);
  await mouse.down();
  await mouse.move(from.x + 60, from.y + from.height * 2);
  const old = await lineStart(frame, 'const after', '[data-deletions]');
  await mouse.move(old.x, old.y);
  // In a low window the line is near the edge, where the drag scrolls the view: follow it until it stays.
  await expect(async () => {
    const end = await lineStart(frame, 'const last', '[data-additions]');
    await mouse.move(end.x, end.y);
    await window.waitForTimeout(50);
    expect(await lineStart(frame, 'const last', '[data-additions]')).toEqual(end);
  }).toPass({ intervals: [0], timeout: 10_000 });
  await mouse.up();
  expect(await copied(app)).toBe(`${CUT_LINE.slice(second)}\nconst after = 3;\n`);
  await screenshot(window, 'view-diff-selection-wrapped');
});

test('scrolls a drag from a little inside the edges on, and selects nothing by a click', async () => {
  const { app, window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, WITH_CUT_LINE);
  const { mouse } = window;
  const area = (await frame.locator('#diff').boundingBox())!;

  // Clicks between whole pixels, over lines and between them.
  const line = await lineStart(frame, 'value16 =');
  for (let i = 0; i < 30; i++) {
    await mouse.click(line.x + 30 + i * 3.5, line.y + i * 2.5);
    expect(await frame.evaluate(() => document.getSelection()!.isCollapsed), `click ${i}`).toBe(true);
  }

  // Along the last line: the mouse is within the bottom edge, but has not gone towards it.
  const y = area.y + area.height - 4;
  await mouse.move(line.x + 30, y);
  await mouse.down();
  await frames(frame, 10);
  await mouse.move(line.x + 90, y);
  await frames(frame, 20);
  expect(await scrolled(frame)).toBe(0);
  await mouse.up();
  await expect.poll(() => highlighted(frame)).not.toBe('');

  // Down to the page's last pixels and held there.
  await mouse.move(line.x, line.y);
  await mouse.down();
  await mouse.move(line.x + 40, area.y + area.height - 2);
  await expect.poll(async () => (await view(frame)).files[0], { timeout: 30_000 }).toBe('src/two.ts');
  await mouse.up();
  expect(await copied(app)).toContain(between(codeOf(LONG), 'const value16 =', 'const other15 ='));

  // Along a long line to the right edge, and back to the left one.
  await window.keyboard.press('Home');
  await expect.poll(() => scrolled(frame)).toBe(0);
  const across = (): Promise<number> => frame.locator('[data-code]').first().evaluate((code) => code.scrollLeft);
  const long = await lineStart(frame, 'const long');
  await mouse.move(long.x, long.y);
  await mouse.down();
  await mouse.move(area.x + area.width - 2, long.y);
  await expect.poll(across, { timeout: 30_000 }).toBeGreaterThan(area.width);
  await mouse.move(long.x, long.y);
  await expect.poll(across, { timeout: 30_000 }).toBe(0);
  await mouse.move(long.x + 60, long.y);
  await mouse.up();
  expect(CUT_LINE.startsWith(await copied(app))).toBe(true);

  // Below the diff's last line there is nothing to select: a click there clears the selection.
  expect((await viewDiff(dataDir, id, SMALL)).code).toBe(0);
  await expect(header(frame, 'logo.png')).toBeVisible();
  const word = await lineStart(frame, 'value7 =');
  await mouse.dblclick(word.x + 70, word.y);
  expect(await copied(app)).toBe('value7');
  await mouse.click(area.x + area.width / 2, area.y + area.height - 10);
  await expect.poll(() => highlighted(frame)).toBe('');
  expect(await copied(app)).toBe('nothing copied');
});

/** The resident memory of the diff page's process, in MB. */
function pageMemory(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ app: electronApp, webContents }) => {
    const frames = webContents.getAllWebContents().flatMap((contents) => contents.mainFrame.framesInSubtree);
    const page = frames.find((frame) => frame.url.startsWith('mindal-view:'))!;
    return electronApp.getAppMetrics().find(({ pid }) => pid === page.osProcessId)!.memory.workingSetSize / 1024;
  });
}

for (const [where, files, changes] of [['800 files', 800, 11], ['one file', 1, 8800]] as const) {
  test(`shows a diff of over 100,000 lines in ${where} within 2 seconds${mac ? ', in under 500 MB' : ''}`, async () => {
    const { app, window, dataDir, id } = await start();
    const diff = Array.from({ length: files }, (_, i) => changedFile(`src/part${i}.ts`, every20(changes))).join('');
    expect(diff.split('\n').length).toBeGreaterThan(100_000);
    const started = Date.now();
    expect((await viewDiff(dataDir, id, diff)).code).toBe(0);
    await expect(viewerFrame(window, id).locator('[data-content] [data-line]').first()).toBeVisible();
    expect(Date.now() - started).toBeLessThan(2000);
    const handle = await window.locator('.viewer-frame').elementHandle();
    const frame = (await handle!.contentFrame())!;
    await expect.poll(() => at(frame)).toBe('8,800 changes');

    // Also after some scrolling, and at the diff's end.
    const area = (await window.locator('.viewer-frame').boundingBox())!;
    await window.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
    for (let i = 0; i < 60; i++) await window.mouse.wheel(0, 200);
    await expect.poll(() => at(frame)).toMatch(/^\d+ of 8,800$/);
    await window.keyboard.press('End');
    await expect.poll(() => at(frame)).toBe('8,800 of 8,800');
    await expect.poll(async () => (await view(frame)).lines.at(-1)).toMatch(/^ ?const value/);
    // What was scrolled away counts until the browser has collected it. Only on macOS, as for the large log.
    if (mac) await expect.poll(() => pageMemory(app), { timeout: 30_000 }).toBeLessThan(500);
    if (!mac || files > 1) return;

    // Also with PageDown held for 12 seconds, when the browser collects less than is scrolled away: from
    // a level that the steps before have no part in.
    await expect.poll(() => pageMemory(app), { timeout: 30_000 }).toBeLessThan(350);
    await window.keyboard.press('Home');
    await expect.poll(() => at(frame)).toBe('8,800 changes');
    let most = 0;
    let holding = true;
    const watching = (async () => {
      while (holding) {
        most = Math.max(most, await pageMemory(app));
        await window.waitForTimeout(100);
      }
    })();
    const holdPageDown = async (): Promise<void> => {
      try {
        const pressed = Date.now();
        while (Date.now() - pressed < 12_000) {
          await window.keyboard.down('PageDown');
          await window.waitForTimeout(33);
        }
        await window.keyboard.up('PageDown');
      } finally {
        holding = false;
      }
    };
    await Promise.all([holdPageDown(), watching]);
    await expect.poll(() => at(frame)).toMatch(/^[\d,]+ of 8,800$/);
    // About 320 MB; with the rows of all lines made at once, the library's own way, 517 MB.
    expect(most).toBeLessThan(420);
  });
}

/** What the page's script holds, in MB. */
async function heldMemory(window: Page, frame: Frame): Promise<number> {
  const cdp = await window.context().newCDPSession(frame);
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  await cdp.detach();
  return usedSize / 1024 / 1024;
}

interface Pass {
  /** The rows drawn on the way. */
  rows: number;
  /** Changes inside a row's cells, which would take the selection and the marks from it: in the files there at the start. */
  written: number;
  /** Rows that were in the page both before and after a step, and those of them with another element after it. */
  stayed: number;
  replaced: number;
}

/** Scrolls on by less than a screen in each frame, so that some rows stay in view, until so many rows were drawn or the diff ends. */
function pass(frame: Frame, rows: number): Promise<Pass> {
  return frame.evaluate(
    (enough) =>
      new Promise<Pass>((resolve) => {
        const area = document.querySelector('#diff')!;
        const passed: Pass = { rows: 0, written: 0, stayed: 0, replaced: 0 };
        // Rows come and go in the columns themselves.
        const changes = new MutationObserver((records) => {
          passed.written += records.filter(({ target }) => !(target as Element).matches('[data-content], [data-gutter]')).length;
        });
        for (const file of document.querySelectorAll('diffs-container')) changes.observe(file.shadowRoot!, { childList: true, subtree: true });
        const seen = new Set<string>();
        let before = new Map<string, Element>();
        const step = (): void => {
          const now = new Map<string, Element>();
          for (const file of document.querySelectorAll('diffs-container')) {
            const path = file.querySelector('.path')!.textContent;
            for (const row of file.shadowRoot!.querySelectorAll('[data-content] > [data-line]')) now.set(`${path} ${row.getAttribute('data-line-index')}`, row);
          }
          for (const [key, row] of now) {
            seen.add(key);
            const old = before.get(key);
            if (old) passed.stayed++;
            if (old && old !== row) passed.replaced++;
          }
          before = now;
          passed.rows = seen.size;
          const from = area.scrollTop;
          if (seen.size < enough) area.scrollTop += area.clientHeight * 0.8;
          if (area.scrollTop === from) resolve(passed);
          else requestAnimationFrame(step);
        };
        step();
      }),
    rows,
  );
}

test('lets go of the rows of a long file once the view has moved on, and leaves those in view as they are', async () => {
  const { window, dataDir, id } = await start();
  const frame = await open(window, dataDir, id, changedFile('src/long.ts', every20(8800)));
  const before = await heldMemory(window, frame);
  const passed = await pass(frame, 20_000);
  expect(passed.stayed).toBeGreaterThan(20_000);
  expect(passed).toMatchObject({ written: 0, replaced: 0 });
  // By 3 to 4 MB; with every row kept, the library's own way, by 20 MB.
  expect((await heldMemory(window, frame)) - before).toBeLessThan(10);
});

test('lets go of the rows of each file that has left the view', async () => {
  const { window, dataDir, id } = await start();
  // Small files, all of whose rows are drawn at once: what a file drew last is the whole of it.
  const files = Array.from({ length: 900 }, (_, i) => changedFile(`src/part${i}.ts`, every20(2)));
  const frame = await open(window, dataDir, id, files.join(''));
  const before = await heldMemory(window, frame);
  const passed = await pass(frame, Infinity);
  expect(passed.rows).toBeGreaterThan(20_000);
  expect((await view(frame)).files.at(-1)).toBe('src/part899.ts');
  // By 3 to 4 MB; with what each file drew last kept, by 34 MB.
  expect((await heldMemory(window, frame)) - before).toBeLessThan(10);
});

test('asks once for a diff that is slow to come', async () => {
  const { window, dataDir, id } = await start();
  // The page's first question for the diff waits for longer than three of its polls.
  await window.context().addInitScript(() => {
    const asked = globalThis.fetch;
    const state = Object.assign(globalThis, { diffs: 0, infos: 0 });
    globalThis.fetch = async (...request: Parameters<typeof fetch>) => {
      if (request[0] === '?info') state.infos++;
      if (request[0] === '?diff' && state.diffs++ === 0) await new Promise((resolve) => setTimeout(resolve, 1700));
      return asked(...request);
    };
  });
  const frame = await open(window, dataDir, id, SMALL);
  const count = (what: 'diffs' | 'infos'): Promise<number> => frame.evaluate((name) => (globalThis as unknown as Record<typeof name, number>)[name], what);
  expect(await count('diffs')).toBe(1);
  // Nor by the polls after it.
  const before = await count('infos');
  await expect.poll(() => count('infos')).toBeGreaterThan(before + 2);
  expect(await count('diffs')).toBe(1);
});
