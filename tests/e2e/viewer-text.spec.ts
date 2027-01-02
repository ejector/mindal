// A text file in the viewer: Mindal's own page in the sandboxed frame. `mindal view open … --line`
// shows a source file with line numbers at the marked line, coloured in the terminal theme's
// colours (screenshots in dark and light), and a new theme or font keeps the place; another line of
// the same file goes there, the same file without a line and a rewrite keep the place; a line past
// the end, a column beyond the right edge; the page reads its own file alone and its text never
// becomes markup; a selection over more than a screen and Select All copy the text without the
// numbers; a page opened over a hidden session is at its line once it is shown, and hiding and
// resizing keep the place; a file renamed over, deleted and written again; the last line in view
// past a sideways scrollbar and past the note; a file that is empty when it is opened at a line.
// Logs: opened at their end and followed, paused by a scroll up and resumed, cut, replaced, hidden and
// shown; any other file followed from its end, also after a scroll of a few pixels; scrolls while the
// end of a large file is read; a 300 MB log: its last part, the part around a line,
// the first part of the same file under a name that is no log's, the frame's memory while it grows
// (screenshots of a following, a paused and a large one). The search: its field and keys (from the
// strip and on a Cyrillic layout too), the count, steps, a match beyond the right edge, a selection,
// a growing and a rewritten file, a file's first line, a part of a large one and another part in its
// place, opened again over a followed log, the app's shortcuts from the field.
// Wrapping: in a split whose divider moves, and a 50 MB log higher than an element may be
// (screenshots of both). A paused log of that height stays still while it grows.
// A click on a path is `terminal-links.spec.ts`'s.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, closeSync, mkdirSync, openSync, renameSync, rmSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { ansiColor, DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import {
  copied,
  expectTerminalText,
  isolatedEnv,
  launchApp,
  literal,
  mac,
  mindal,
  mindalJson,
  pressShortcut,
  readySelectedSession,
  removeTempDir,
  repoRoot,
  screenshot,
  sessionRow,
  shownPanes,
  tempDir,
  typeCommand,
  viewerFrame,
  viewerState,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

/** The app with its first session ready, and a temp folder holding `files`. */
async function start(files: Record<string, string>): Promise<{ app: ElectronApplication; window: Page; dataDir: string; id: string; dir: string }> {
  launched = await launchApp();
  const dir = tempDir('mindal-text-');
  extraDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return { ...launched, id: await readySelectedSession(launched), dir };
}

async function viewOpen(dataDir: string, session: string, target: string, ...more: string[]): Promise<void> {
  const result = await mindal(dataDir, ['view', 'open', session, target, ...more]);
  expect(result.code, result.stderr).toBe(0);
}

/** The frame of a session's viewer once it shows rows of text. */
async function textFrame(window: Page, session: string): Promise<Frame> {
  await expect(viewerFrame(window, session).locator('.row').first()).toBeAttached();
  const handle = await window.locator(`.pane[data-session="${session}"] .viewer-frame`).elementHandle();
  return (await handle!.contentFrame())!;
}

/** The numbers of the rows wholly in view, top to bottom, and of the marked one. */
async function view(window: Page, session: string): Promise<{ lines: number[]; marked: number[]; left: number }> {
  return (await textFrame(window, session)).evaluate(() => {
    const shown = [...document.querySelectorAll('.row')].filter((row) => {
      const { top, bottom } = row.getBoundingClientRect();
      return top >= 0 && bottom <= document.documentElement.clientHeight;
    });
    const numberOf = (row: Element): number => Number(row.querySelector<HTMLElement>('.number')!.dataset.number);
    return { lines: shown.map(numberOf), marked: shown.filter((row) => row.classList.contains('marked')).map(numberOf), left: Math.round(document.documentElement.scrollLeft) };
  });
}

const topLine = async (window: Page, session: string): Promise<number | undefined> => (await view(window, session)).lines[0];

/** The text of a line in view. */
function line(window: Page, session: string, number: number) {
  return viewerFrame(window, session).locator(`.row:has(.number[data-number="${number}"]) .code`);
}

/** Moves the pointer into the page and turns the wheel. */
async function wheel(window: Page, session: string, x: number, y: number): Promise<void> {
  const box = (await window.locator(`.pane[data-session="${session}"] .viewer-frame`).boundingBox())!;
  await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await window.mouse.wheel(x, y);
}

/** Clicks into the middle of the text (a click on an element there would scroll to it first). */
async function clickText(window: Page, session: string): Promise<void> {
  const box = (await window.locator(`.pane[data-session="${session}"] .viewer-frame`).boundingBox())!;
  await window.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/** `#rrggbb` as CSS's computed `rgb(r, g, b)`. */
function rgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** A TypeScript file of `count` lines, some of them comments, strings and calls. */
function source(count: number, word = 'value'): string {
  const kinds = [
    (n: number) => `// Step ${n}: what the next lines do.`,
    (n: number) => `export function ${word}${n}(input: string): number {`,
    (n: number) => `  const parts = input.split(':').map((part) => part.trim() + "${n}");`,
    (n: number) => `  return parts.length > ${n} ? parts.length : ${n};`,
    () => '}',
    () => '',
  ];
  return Array.from({ length: count }, (_, i) => kinds[i % kinds.length]!(i + 1)).join('\n') + '\n';
}

test('shows a source file at its marked line in the terminal theme’s colours; a new theme and font keep the place', async () => {
  const { window, dataDir, id, dir } = await start({ 'src/main.ts': source(400) });
  const target = join(dir, 'src', 'main.ts');
  await viewOpen(dataDir, id, target, '--line', '200:17');
  await expect.poll(() => viewerState(window, id)).toMatchObject({ shown: true, label: 'main.ts:200', sandbox: 'allow-scripts', focused: true });
  await expect(window.locator('.viewer-browser')).toBeHidden();
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.find((session) => session.id === id)!.viewer).toEqual({ kind: 'text', target, js: false, revision: 1, line: 200, column: 17 });

  // The line is in the middle, alone marked.
  await expect.poll(async () => (await view(window, id)).marked).toEqual([200]);
  const { lines } = await view(window, id);
  expect(Math.abs(lines[Math.floor(lines.length / 2)]! - 200)).toBeLessThanOrEqual(1);
  expect(await line(window, id, 200).textContent()).toBe(source(400).split('\n')[199]);
  const frame = await textFrame(window, id);
  expect(await frame.evaluate(() => [...CSS.highlights.get('column')!].map(String))).toEqual(['v']);

  const keyword = line(window, id, 200).locator('.hljs-keyword').first();
  const colour = (): Promise<string> => keyword.evaluate((element) => getComputedStyle(element).color);
  await expect(keyword).toHaveText('export');
  expect(await colour()).toBe(rgb(ansiColor(DARK_THEME, 'brightMagenta')));
  await screenshot(window, 'viewer-text-dark');

  const top = await topLine(window, id);
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).code).toBe(0);
  await expect.poll(colour).toBe(rgb(ansiColor(LIGHT_THEME, 'magenta')));
  expect(await topLine(window, id)).toBe(top);
  await screenshot(window, 'viewer-text-light');

  const size = (): Promise<string> => frame.evaluate(() => getComputedStyle(document.querySelector('.code')!).fontSize);
  expect(await size()).toBe('13px');
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.font-size', '18'])).code).toBe(0);
  await expect.poll(size).toBe('18px');
  expect(await topLine(window, id)).toBe(top);
  // The page was never loaded again.
  expect((await viewerState(window, id))!.src).not.toContain('?');
});

test('goes to another line, keeps the place without one and over a rewrite; the last line and a far column', async () => {
  const text = source(400).split('\n');
  text[299] = `${'x'.repeat(600)}TARGET${'y'.repeat(600)}`;
  const { window, dataDir, id, dir } = await start({ 'main.ts': text.join('\n') });
  const target = join(dir, 'main.ts');
  await viewOpen(dataDir, id, target);
  await expect.poll(() => topLine(window, id)).toBe(1);
  await viewOpen(dataDir, id, target, '--line', '100');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([100]);
  await viewOpen(dataDir, id, target, '--line', '150');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([150]);

  // Scrolled on by hand, opened again without a line: the same page, where it was.
  await wheel(window, id, 0, 900);
  await expect.poll(() => topLine(window, id)).toBeGreaterThan(160);
  const top = await topLine(window, id);
  const frame = await textFrame(window, id);
  await frame.evaluate(() => Object.assign(window, { sameDocument: true }));
  await viewOpen(dataDir, id, target);
  await expect.poll(async () => (await viewerState(window, id))?.label).toBe('main.ts');
  // A rewrite shows, and does not move the text either.
  const changed = text.map((row, i) => (i === top! + 1 ? 'const rewritten = true;' : row));
  writeFileSync(`${target}.tmp`, changed.join('\n'));
  renameSync(`${target}.tmp`, target);
  await expect(line(window, id, top! + 2)).toHaveText('const rewritten = true;');
  expect(await topLine(window, id)).toBe(top);
  expect(await frame.evaluate(() => 'sameDocument' in window)).toBe(true);

  // Past the end: the last line, nothing marked.
  await viewOpen(dataDir, id, target, '--line', '9999');
  await expect.poll(async () => (await view(window, id)).lines.at(-1)).toBe(400);
  expect((await view(window, id)).marked).toEqual([]);

  await viewOpen(dataDir, id, target, '--line', '300:601');
  await expect.poll(async () => (await view(window, id)).left).toBeGreaterThan(1000);
  const page = await textFrame(window, id);
  const column = await page.evaluate(() => {
    const [range] = [...CSS.highlights.get('column')!] as Range[];
    const { left, right } = range!.getBoundingClientRect();
    return { text: String(range), shown: left > 0 && right < document.documentElement.clientWidth };
  });
  expect(column).toEqual({ text: 'T', shown: true });
  // The numbers stay at the left.
  expect(await page.evaluate(() => document.querySelector('.marked .number')!.getBoundingClientRect().left)).toBe(0);
  await screenshot(window, 'viewer-text-column');
});

test('reads its own file alone, and the file’s text is never markup', async () => {
  const text = '</script><script>window.ran = 1</script>\n<img src=x onerror="window.ran = 2">\n<b id="bold">bold</b>\n';
  const { window, dataDir, id, dir } = await start({ 'page.txt': text, 'secret.txt': 'secret' });
  await viewOpen(dataDir, id, join(dir, 'page.txt'));
  await expect(line(window, id, 3)).toHaveText('<b id="bold">bold</b>');
  const frame = await textFrame(window, id);
  const reached = await frame.evaluate(async () => {
    const tried = async (work: () => unknown): Promise<string> => {
      try {
        return String(await work());
      } catch {
        return 'threw';
      }
    };
    const scope = window as unknown as Record<string, unknown>;
    return {
      mindal: typeof scope.mindal,
      require: typeof scope.require,
      ran: typeof scope.ran,
      elements: document.querySelectorAll('img, #bold').length,
      parent: await tried(() => globalThis.parent.document.title),
      own: await tried(async () => (await fetch('?from=0&to=9')).text()),
      neighbour: await tried(async () => (await fetch('secret.txt?from=0&to=9')).status),
      web: await tried(() => fetch('https://example.com/')),
      code: await tried(() => {
        const script = document.createElement('script');
        script.textContent = 'window.ran = 3';
        document.body.append(script);
        return typeof scope.ran;
      }),
    };
  });
  expect(reached).toEqual({ mindal: 'undefined', require: 'undefined', ran: 'undefined', elements: 0, parent: 'threw', own: '</script>', neighbour: '403', web: 'threw', code: 'undefined' });
});

test('copies a selection over more than a screen and all the text, without the line numbers', async () => {
  const text = source(900);
  const rows = text.split('\n');
  const { app, window, dataDir, id, dir } = await start({ 'main.ts': text });
  await viewOpen(dataDir, id, join(dir, 'main.ts'), '--line', '100');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([100]);

  // Pressed at the start of line 100, dragged while the wheel turns, released in a line far below.
  const start100 = (await line(window, id, 100).boundingBox())!;
  await window.mouse.move(start100.x + 1, start100.y + 5);
  await window.mouse.down();
  await window.mouse.move(start100.x + 60, start100.y + 40);
  for (let i = 0; i < 6; i++) {
    const top = (await topLine(window, id))!;
    await window.mouse.wheel(0, 900);
    // The whole turn is drawn before the next step: positions read earlier would be stale.
    await expect.poll(() => topLine(window, id)).toBeGreaterThan(top + 40);
  }
  const { lines } = await view(window, id);
  const last = lines.find((n) => n > lines[3]! && rows[n - 1]!.startsWith('  const'))!;
  expect(last).toBeGreaterThan(300);
  const end = (await line(window, id, last).boundingBox())!;
  await window.mouse.move(end.x + 1, end.y + 5);
  await window.mouse.up();
  expect(await copied(app)).toBe([...rows.slice(99, last - 1), ''].join('\n'));
  await screenshot(window, 'viewer-text-selection');

  // Scrolled away from both ends, and with text appended there, the selection is the same.
  await wheel(window, id, 0, 100_000);
  await expect.poll(async () => (await view(window, id)).lines.at(-1)).toBe(900);
  writeFileSync(join(dir, 'main.ts'), text + 'appended();\n');
  await expect(line(window, id, 901)).toHaveText('appended();');
  expect(await copied(app)).toBe([...rows.slice(99, last - 1), ''].join('\n'));

  // Select All by the menu's role, and by the key off macOS (where the role has no key).
  if (mac) await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.selectAll());
  else await window.keyboard.press('Control+A');
  await expect.poll(async () => (await copied(app)).length).toBe(text.length + 'appended();'.length);
  expect(await copied(app)).toBe(`${text}appended();`);
});

test('is at its line once its hidden session is shown; hiding, showing and resizing keep the place', async () => {
  const { app, window, dataDir, id, dir } = await start({ 'main.ts': source(400) });
  const other = (await mindal(dataDir, ['session', 'new', '--name', 'other', '--workspace', (await mindalJson<Session[]>(dataDir, ['session', 'list']))[0]!.workspace])).stdout.trim();
  await sessionRow(window, 'other').click();
  await expect.poll(async () => (await viewerState(window, other)) === null).toBe(true);
  const { name } = (await mindalJson<Session[]>(dataDir, ['session', 'list'])).find((session) => session.id === id)!;

  // Its pane was shown before and is hidden now.
  await viewOpen(dataDir, id, join(dir, 'main.ts'), '--line', '200');
  await expect.poll(async () => (await viewerState(window, id))?.src).toBeTruthy();
  await sessionRow(window, name).click();
  await expect.poll(async () => (await view(window, id)).marked).toEqual([200]);
  const { lines } = await view(window, id);
  expect(Math.abs(lines[Math.floor(lines.length / 2)]! - 200)).toBeLessThanOrEqual(1);

  await wheel(window, id, 0, 1200);
  await expect.poll(() => topLine(window, id)).toBeGreaterThan(200);
  const top = await topLine(window, id);
  await sessionRow(window, 'other').click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(false);
  // Rewritten while it is hidden, and shown after the hidden page has read it.
  writeFileSync(join(dir, 'main.ts'), source(400, 'renamed'));
  await readWhileHidden(window, id);
  await sessionRow(window, name).click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(true);
  await expect(viewerFrame(window, id).locator('.code', { hasText: 'renamed' }).first()).toBeVisible();
  await expect.poll(() => topLine(window, id)).toBe(top);
  // And shown at once.
  await sessionRow(window, 'other').click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(false);
  writeFileSync(join(dir, 'main.ts'), source(400, 'changed'));
  await sessionRow(window, name).click();
  await expect(viewerFrame(window, id).locator('.code', { hasText: 'changed' }).first()).toBeVisible();
  await expect.poll(() => topLine(window, id)).toBe(top);
  // And with nothing new.
  await sessionRow(window, 'other').click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(false);
  await sessionRow(window, name).click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(true);
  await still(window, id);
  expect(await topLine(window, id)).toBe(top);

  const resize = (by: number): Promise<void> =>
    app.evaluate(({ BrowserWindow }, change) => {
      const [win] = BrowserWindow.getAllWindows();
      const [width, height] = win!.getSize();
      win!.setSize(width! + change, height! + change);
    }, by);
  const count = (await view(window, id)).lines.length;
  await resize(-150);
  await expect.poll(async () => (await view(window, id)).lines.length).toBeLessThan(count - 4);
  expect(await topLine(window, id)).toBe(top);
  await resize(150);
  await expect.poll(async () => (await view(window, id)).lines.length).toBe(count);
  expect(await topLine(window, id)).toBe(top);
});

test('keeps the text of a deleted file with a note, and shows the file once it is back; keys stay in the page', async () => {
  const { window, dataDir, id, dir } = await start({ 'notes.txt': 'first\nsecond\n' });
  const file = join(dir, 'notes.txt');
  await viewOpen(dataDir, id, file);
  await expect(line(window, id, 2)).toHaveText('second');
  const note = viewerFrame(window, id).locator('footer .says');
  await expect(note).toHaveText('');
  rmSync(file);
  await expect(note).toHaveText('File not found: this is the text last read');
  await expect(line(window, id, 2)).toHaveText('second');
  await screenshot(window, 'viewer-text-missing');
  writeFileSync(file, 'third\n');
  await expect(line(window, id, 1)).toHaveText('third');
  await expect(note).toHaveText('');

  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await window.keyboard.type('echo unseen');
  await window.locator('.viewer-close').click();
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await typeCommand(launched!, 'echo seen');
  await expectTerminalText(window, id, /^seen$/m);
  await expect(expectTerminalText(window, id, new RegExp(literal('unseen')), 300)).rejects.toThrow();
});

/** Turns the wheel down until the page's end, and gives the last row, what is left to scroll and what the note covers. */
async function atEnd(window: Page, session: string): Promise<{ last: number | undefined; left: number; covered: boolean }> {
  await wheel(window, session, 0, 100_000);
  const { lines } = await view(window, session);
  const rest = await (await textFrame(window, session)).evaluate(() => {
    const { scrollHeight, clientHeight, scrollTop } = document.documentElement;
    const rows = [...document.querySelectorAll('.row')];
    const note = document.querySelector('footer')!;
    return {
      left: Math.round(scrollHeight - clientHeight - scrollTop),
      covered: rows.at(-1)!.getBoundingClientRect().bottom > note.getBoundingClientRect().top,
    };
  });
  return { last: lines.at(-1), ...rest };
}

test('has the last line wholly in view when a long line brings a scrollbar that takes room', async () => {
  const text = source(400).trimEnd().split('\n');
  text[389] = `// ${'long '.repeat(400)}`;
  const { window, dataDir, id, dir } = await start({ 'main.ts': text.join('\n'), 'short.ts': `const a = 1;\n${text[389]}\n` });
  // Such scrollbars on every OS, from the page's start.
  await window.context().addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('::-webkit-scrollbar { width: 15px; height: 15px; }');
    document.adoptedStyleSheets = [sheet];
  });
  const scrollbar = async (): Promise<number> => (await textFrame(window, id)).evaluate(() => innerHeight - document.documentElement.clientHeight);
  const target = join(dir, 'main.ts');
  await viewOpen(dataDir, id, target);
  await expect.poll(() => topLine(window, id)).toBe(1);
  expect(await scrollbar()).toBe(0);
  // The long line is drawn for the first time.
  await expect.poll(() => atEnd(window, id)).toEqual({ last: 400, left: 0, covered: false });
  expect(await scrollbar()).toBe(15);

  await viewOpen(dataDir, id, target, '--line', '9999');
  await expect.poll(async () => (await view(window, id)).lines.at(-1)).toBe(400);
  expect(await scrollbar()).toBe(15);

  // A file that fits has nothing to scroll down to.
  await viewOpen(dataDir, id, join(dir, 'short.ts'));
  await expect(line(window, id, 1)).toHaveText('const a = 1;');
  await expect.poll(scrollbar).toBe(15);
  expect(await (await textFrame(window, id)).evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
});

test('goes to its line once a file that was empty has its text, and never again', async () => {
  const { window, dataDir, id, dir } = await start({ 'main.ts': '' });
  const file = join(dir, 'main.ts');
  await viewOpen(dataDir, id, file, '--line', '142');
  const page = viewerFrame(window, id);
  await expect(page.locator('.rows')).toBeAttached();
  // The empty file is read before its text comes: the page has asked about it more than once.
  const frame = (await (await window.locator('.viewer-frame').elementHandle())!.contentFrame())!;
  await frame.evaluate(() => {
    const asked = globalThis.fetch;
    const counted = Object.assign(globalThis, { asks: 0 });
    globalThis.fetch = (...request: Parameters<typeof fetch>) => {
      counted.asks++;
      return asked(...request);
    };
  });
  await expect.poll(() => frame.evaluate(() => (globalThis as unknown as { asks: number }).asks)).toBeGreaterThan(1);
  await expect(page.locator('.row')).toHaveCount(0);
  writeFileSync(file, source(400));
  await expect.poll(async () => (await view(window, id)).marked).toEqual([142]);
  await wheel(window, id, 0, 1800);
  await expect.poll(() => topLine(window, id)).toBeGreaterThan(200);
  const top = await topLine(window, id);
  writeFileSync(file, source(400, 'renamed'));
  await expect(page.locator('.code', { hasText: 'renamed' }).first()).toBeVisible();
  expect(await topLine(window, id)).toBe(top);
});

test('scrolls the last line to above the note, also when the note came while hidden or does not fit into a narrower pane', async () => {
  const { app, window, dataDir, id, dir } = await start({ 'main.ts': source(100).trimEnd() });
  const [first] = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  // A large font, so that the note does not fit into a narrower window.
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.font-size', '28'])).code).toBe(0);
  const file = join(dir, 'main.ts');
  await viewOpen(dataDir, id, file);
  await expect.poll(() => topLine(window, id)).toBe(1);
  const frame = await textFrame(window, id);
  await expect.poll(() => frame.evaluate(() => getComputedStyle(document.body).fontSize)).toBe('28px');

  expect((await mindal(dataDir, ['session', 'new', '--name', 'other', '--workspace', first!.workspace])).code).toBe(0);
  await sessionRow(window, 'other').click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(false);
  rmSync(file);
  await expect.poll(() => bottom(window, id)).toBe('File not found: this is the text last read');
  await sessionRow(window, first!.name).click();
  await expect(viewerFrame(window, id).locator('footer .says')).toBeVisible();
  await expect.poll(() => atEnd(window, id)).toEqual({ last: 100, left: 0, covered: false });

  const height = (): Promise<number> => frame.evaluate(() => document.querySelector('footer')!.offsetHeight);
  const before = await height();
  await app.evaluate(({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows();
    const [, tall] = win!.getSize();
    win!.setSize(700, tall!);
  });
  await expect.poll(() => frame.evaluate(() => document.querySelector('.says')!.scrollWidth > document.querySelector('.says')!.clientWidth)).toBe(true);
  expect(await height()).toBe(before);
  await expect.poll(() => atEnd(window, id)).toEqual({ last: 100, left: 0, covered: false });
  await screenshot(window, 'viewer-text-note-narrow');
});

/** The lines `from` to `to` of a log. */
function logLines(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_, i) => `12:00:00 INFO  request ${from + i} handled\n`).join('');
}

/** What the page's bottom line says about the file, with its button's text in brackets; null for nothing. */
async function bottom(window: Page, session: string): Promise<string | null> {
  return (await textFrame(window, session)).evaluate(() => {
    const line = document.querySelector('footer')!;
    const button = line.querySelector('button')!;
    const says = line.querySelector('.says')!.textContent;
    return says === '' ? null : says + (button.hidden ? '' : ` [${button.textContent}]`);
  });
}

/** The last line wholly in view above the bottom line. */
async function lastLine(window: Page, session: string): Promise<number | undefined> {
  return (await textFrame(window, session)).evaluate(() => {
    const end = document.querySelector('footer')!.getBoundingClientRect().top;
    const rows = [...document.querySelectorAll('.row')].filter((row) => row.getBoundingClientRect().bottom <= end + 0.5);
    return Number(rows.at(-1)?.querySelector<HTMLElement>('.number')!.dataset.number);
  });
}

/** Waits until the hidden page has read what its file holds now: a question for the file's size follows a whole poll. */
async function readWhileHidden(window: Page, session: string): Promise<void> {
  const frame = await textFrame(window, session);
  await expect.poll(() => frame.evaluate(() => document.documentElement.getClientRects().length)).toBe(0);
  await frame.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const asked = globalThis.fetch;
        let infos = 0;
        globalThis.fetch = (...request) => {
          if (request[0] === '?info' && ++infos === 3) {
            globalThis.fetch = asked;
            resolve();
          }
          return asked(...request);
        };
      }),
  );
}

/** Waits until a key's smooth scroll has ended: one under way goes on over the next key or click. */
async function still(window: Page, session: string): Promise<void> {
  await (await textFrame(window, session)).evaluate(async () => {
    for (let same = 0, last = scrollY; same < 5; last = scrollY) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      same = scrollY === last ? same + 1 : 0;
    }
  });
}

test('opens a log at its end and follows it; a scroll up pauses, End, the button and a scroll to the end resume', async () => {
  const { window, dataDir, id, dir } = await start({ 'app.log': logLines(1, 500), 'notes.txt': logLines(1, 500) });
  const file = join(dir, 'app.log');
  await viewOpen(dataDir, id, file);
  await expect.poll(() => lastLine(window, id)).toBe(500);
  expect(await bottom(window, id)).toBe('Following');
  appendFileSync(file, logLines(501, 800));
  await expect.poll(() => lastLine(window, id)).toBe(800);
  expect(await bottom(window, id)).toBe('Following');
  await screenshot(window, 'viewer-text-log-following');

  // Up: the text stays while lines come, and they are counted.
  await wheel(window, id, 0, -400);
  await expect.poll(() => bottom(window, id)).toBe('Paused [Resume]');
  await expect.poll(() => lastLine(window, id)).toBeLessThan(790);
  const top = await topLine(window, id);
  appendFileSync(file, logLines(801, 812));
  await expect.poll(() => bottom(window, id)).toBe('Paused · 12 new lines [Resume]');
  expect(await topLine(window, id)).toBe(top);
  await screenshot(window, 'viewer-text-log-paused');
  // Opened again without a line: nothing changes.
  await viewOpen(dataDir, id, file);
  appendFileSync(file, logLines(813, 813));
  await expect.poll(() => bottom(window, id)).toBe('Paused · 13 new lines [Resume]');
  expect(await topLine(window, id)).toBe(top);

  await window.keyboard.press('End');
  await expect.poll(() => lastLine(window, id)).toBe(813);
  expect(await bottom(window, id)).toBe('Following');
  appendFileSync(file, logLines(814, 900));
  await expect.poll(() => lastLine(window, id)).toBe(900);

  await window.keyboard.press('PageUp');
  await expect.poll(() => bottom(window, id)).toBe('Paused [Resume]');
  await still(window, id);
  const page = viewerFrame(window, id);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(() => lastLine(window, id)).toBe(900);
  expect(await bottom(window, id)).toBe('Following');
  // The keys still scroll the text.
  await window.keyboard.press('Home');
  await expect.poll(() => topLine(window, id)).toBe(1);
  expect(await bottom(window, id)).toBe('Paused [Resume]');
  appendFileSync(file, logLines(901, 950));
  await expect.poll(() => bottom(window, id)).toBe('Paused · 50 new lines [Resume]');
  await expect.poll(async () => (await atEnd(window, id)).last).toBeGreaterThan(900);
  await expect.poll(() => bottom(window, id)).toBe('Following');
  await expect.poll(() => lastLine(window, id)).toBe(950);

  // Cut and written on, and replaced by a rename as a rotation does it.
  truncateSync(file);
  await expect(page.locator('.row')).toHaveCount(0);
  appendFileSync(file, `after the cut\n${logLines(2, 120)}`);
  await expect.poll(() => lastLine(window, id)).toBe(120);
  renameSync(file, `${file}.1`);
  writeFileSync(file, `after the rotation\n${logLines(2, 3)}`);
  await expect(line(window, id, 1)).toHaveText('after the rotation');
  appendFileSync(file, logLines(4, 300));
  await expect.poll(() => lastLine(window, id)).toBe(300);
  expect(await bottom(window, id)).toBe('Following');

  // At a line it starts paused.
  await viewOpen(dataDir, id, file, '--line', '100');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([100]);
  expect(await bottom(window, id)).toBe('Paused [Resume]');

  // Another text file opens at its top and is followed once it is scrolled to its end.
  const notes = join(dir, 'notes.txt');
  await viewOpen(dataDir, id, notes);
  await expect.poll(() => bottom(window, id)).toBeNull();
  expect(await topLine(window, id)).toBe(1);
  appendFileSync(notes, logLines(501, 510));
  await expect.poll(() => bottom(window, id)).toBe('10 new lines [Go to end]');
  expect(await topLine(window, id)).toBe(1);
  await wheel(window, id, 0, 100_000);
  await expect.poll(() => bottom(window, id)).toBe('Following');
  appendFileSync(notes, logLines(511, 600));
  await expect.poll(() => lastLine(window, id)).toBe(600);
});

test('a text file goes on following after a scroll of a few pixels up and back to its end', async () => {
  const { window, dataDir, id, dir } = await start({ 'notes.txt': logLines(1, 500) });
  const file = join(dir, 'notes.txt');
  await viewOpen(dataDir, id, file);
  await expect.poll(() => topLine(window, id)).toBe(1);
  await wheel(window, id, 0, 100_000);
  await expect.poll(() => bottom(window, id)).toBe('Following');
  const frame = await textFrame(window, id);
  const end = await frame.evaluate(() => scrollY);
  await wheel(window, id, 0, -5);
  await expect.poll(() => bottom(window, id)).toBeNull();
  expect(await frame.evaluate(() => scrollY)).toBe(end - 5);
  await wheel(window, id, 0, 5);
  await expect.poll(() => bottom(window, id)).toBe('Following');
  appendFileSync(file, logLines(501, 510));
  await expect.poll(() => lastLine(window, id)).toBe(510);
});

test('while the end of a large file is read, a scroll down changes nothing and a scroll up stays at the held text', async () => {
  // Over the limit of lines, not of bytes.
  const text = Array.from({ length: 600_000 }, (_, i) => `line ${i + 1}\n`).join('');
  const { window, dataDir, id, dir } = await start({ 'down.txt': text, 'up.txt': text });
  const first = 'First part of a 7 MB file [Go to end]';
  /** Opens a file, scrolls down a little and presses End; the end's bytes wait for `answer()`. */
  const goingToEnd = async (name: string): Promise<{ frame: Frame; answer(): Promise<void> }> => {
    await viewOpen(dataDir, id, join(dir, name));
    await expect(viewerFrame(window, id).locator('.row').first()).toBeAttached();
    await expect.poll(async () => (await viewerState(window, id))?.src).toContain(name);
    await expect.poll(() => bottom(window, id)).toBe(first);
    await wheel(window, id, 0, 900);
    await expect.poll(() => topLine(window, id)).toBeGreaterThan(30);
    const frame = await textFrame(window, id);
    await frame.evaluate(() => {
      const asked = globalThis.fetch;
      const state = Object.assign(globalThis, { waiting: 0, infos: 0, answer: () => {} });
      const gate = new Promise<void>((resolve) => (state.answer = resolve));
      globalThis.fetch = async (...request: Parameters<typeof fetch>) => {
        if (String(request[0]) === '?info') state.infos++;
        else {
          state.waiting++;
          await gate;
        }
        return asked(...request);
      };
    });
    await window.keyboard.press('End');
    await expect.poll(() => frame.evaluate(() => (globalThis as unknown as { waiting: number }).waiting)).toBe(1);
    expect(await bottom(window, id)).toBe('Reading the end…');
    return { frame, answer: () => frame.evaluate(() => (globalThis as unknown as { answer(): void }).answer()) };
  };

  const down = await goingToEnd('down.txt');
  let top = (await topLine(window, id))!;
  await wheel(window, id, 0, 300);
  await expect.poll(() => topLine(window, id)).toBeGreaterThan(top + 5);
  expect(await bottom(window, id)).toBe('Reading the end…');
  await down.answer();
  await expect.poll(() => lastLine(window, id)).toBe(600_000);
  expect(await bottom(window, id)).toBe('Following · Last part of a 7 MB file');

  const up = await goingToEnd('up.txt');
  await wheel(window, id, 0, -300);
  await expect.poll(() => bottom(window, id)).toBe(first);
  top = (await topLine(window, id))!;
  const infos = (): Promise<number> => up.frame.evaluate(() => (globalThis as unknown as { infos: number }).infos);
  const asked = await infos();
  await up.answer();
  // Polls go on only once the read is over.
  await expect.poll(infos).toBeGreaterThan(asked + 2);
  expect(await bottom(window, id)).toBe(first);
  expect(await topLine(window, id)).toBe(top);
});

test('a log is at its end when its session is shown, first and again; a paused one keeps its place; a resize pauses nothing', async () => {
  const { app, window, dataDir, id, dir } = await start({ 'app.log': logLines(1, 500) });
  const file = join(dir, 'app.log');
  const { name, workspace } = (await mindalJson<Session[]>(dataDir, ['session', 'list']))[0]!;
  expect((await mindal(dataDir, ['session', 'new', '--name', 'other', '--workspace', workspace])).code).toBe(0);
  const shown = async (): Promise<boolean | undefined> => (await viewerState(window, id))?.shown;
  const hide = async (): Promise<void> => {
    await sessionRow(window, 'other').click();
    await expect.poll(shown).not.toBe(true);
  };
  const show = async (): Promise<void> => {
    await sessionRow(window, name).click();
    await expect.poll(shown).toBe(true);
  };

  await hide();
  await viewOpen(dataDir, id, file);
  await expect.poll(async () => (await viewerState(window, id))?.src).toBeTruthy();
  appendFileSync(file, logLines(501, 520));
  await show();
  await expect.poll(() => lastLine(window, id)).toBe(520);
  expect(await bottom(window, id)).toBe('Following');

  await hide();
  appendFileSync(file, logLines(521, 700));
  await show();
  await expect.poll(() => lastLine(window, id)).toBe(700);
  expect(await bottom(window, id)).toBe('Following');
  // With lines that the hidden page has read before it is shown.
  await hide();
  appendFileSync(file, logLines(701, 720));
  await readWhileHidden(window, id);
  expect(await bottom(window, id)).toBe('Following');
  await show();
  await expect.poll(() => lastLine(window, id)).toBe(720);
  expect(await bottom(window, id)).toBe('Following');
  // With nothing new meanwhile, too.
  await hide();
  await show();
  await expect.poll(() => lastLine(window, id)).toBe(720);
  appendFileSync(file, logLines(721, 730));
  await expect.poll(() => lastLine(window, id)).toBe(730);

  const resize = (by: number): Promise<void> =>
    app.evaluate(({ BrowserWindow }, change) => {
      const [win] = BrowserWindow.getAllWindows();
      const [width, height] = win!.getSize();
      win!.setSize(width! + change, height! + change);
    }, by);
  const count = (await view(window, id)).lines.length;
  await resize(-150);
  await expect.poll(async () => (await view(window, id)).lines.length).toBeLessThan(count - 4);
  await expect.poll(() => lastLine(window, id)).toBe(730);
  await resize(150);
  await expect.poll(async () => (await view(window, id)).lines.length).toBe(count);
  await expect.poll(() => lastLine(window, id)).toBe(730);
  expect(await bottom(window, id)).toBe('Following');

  await wheel(window, id, 0, -2000);
  await expect.poll(() => lastLine(window, id)).toBeLessThan(700);
  const top = await topLine(window, id);
  await hide();
  appendFileSync(file, logLines(731, 820));
  await show();
  await expect.poll(() => bottom(window, id)).toBe('Paused · 90 new lines [Resume]');
  await expect.poll(() => topLine(window, id)).toBe(top);

  // Lines that come after the page is shown and before its first frame, which a busy machine draws
  // late, with the page at its top, where Chromium leaves it on some machines.
  const frame = await textFrame(window, id);
  await frame.evaluate(() => {
    const scope = globalThis as unknown as { lateFrames: (() => void)[] | null };
    const ask = globalThis.requestAnimationFrame.bind(globalThis);
    scope.lateFrames = [];
    globalThis.requestAnimationFrame = (callback) => {
      if (!scope.lateFrames) return ask(callback);
      scope.lateFrames.push(() => ask(callback));
      return 0;
    };
    addEventListener('message', (event) => {
      if (event.data === 'shown') document.documentElement.scrollTop = 0;
    });
  });
  await hide();
  await show();
  await expect.poll(() => frame.evaluate(() => scrollY)).toBe(0);
  appendFileSync(file, logLines(821, 830));
  await expect.poll(() => bottom(window, id)).toBe('Paused · 100 new lines [Resume]');
  await frame.evaluate(() => {
    const scope = globalThis as unknown as { lateFrames: (() => void)[] | null };
    const late = scope.lateFrames!;
    scope.lateFrames = null;
    for (const callback of late) callback();
  });
  await expect.poll(() => topLine(window, id)).toBe(top);
});

test('goes to its line also when its pane is shown a moment before, with the first frame still to come', async () => {
  const { window, dataDir, id, dir } = await start({ 'main.ts': source(400) });
  // As on a busy machine: the page reads its file after it is shown, and its frames come later still.
  await window.context().addInitScript(() => {
    if (location.protocol !== 'mindal-view:') return;
    const scope = globalThis as unknown as { drawLate: () => void };
    const ask = globalThis.fetch;
    const frame = globalThis.requestAnimationFrame.bind(globalThis);
    const shown = new Promise<void>((resolve) => addEventListener('message', () => resolve()));
    const drawn = new Promise<void>((resolve) => (scope.drawLate = resolve));
    globalThis.fetch = (...request) => shown.then(() => ask(...request));
    globalThis.requestAnimationFrame = (callback) => {
      void drawn.then(() => frame(callback));
      return 0;
    };
  });
  await viewOpen(dataDir, id, join(dir, 'main.ts'), '--line', '200');
  const opened = () => window.frames().find((frame) => frame.url().startsWith('mindal-view:'));
  await expect.poll(() => opened()?.evaluate(() => document.readyState)).toBe('complete');
  const page = opened()!;
  // What the window says when it shows the pane.
  await window.evaluate(() => document.querySelector<HTMLIFrameElement>('.viewer-frame')!.contentWindow!.postMessage('shown', '*'));
  await expect.poll(async () => (await view(window, id)).marked).toEqual([200]);
  await page.evaluate(() => {
    (globalThis as unknown as { drawLate: () => void }).drawLate();
    return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 100)));
  });
  expect((await view(window, id)).marked).toEqual([200]);
});

/** The memory of an app's page processes in MB, by their ids (macOS: elsewhere they are not its children). */
function pageProcesses(app: ChildProcess): Map<number, number> {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' }).split('\n');
  const found = rows.map((row) => /^ *(\d+) +(\d+) +(\d+) .*--type=renderer/.exec(row)).filter((match) => match !== null);
  return new Map(found.filter((match) => Number(match[2]) === app.pid).map((match) => [Number(match[1]), Number(match[3]) / 1024]));
}

/**
 * A file open in another Mindal that Playwright does not drive, and the memory of its frame's
 * process: Playwright's inspector keeps the answers a page got in that process, hundreds of MB more.
 */
async function openedWithoutPlaywright(file: string): Promise<{ memory(): number; close(): Promise<void> }> {
  const dataDir = tempDir('mindal-e2e-');
  extraDirs.push(dataDir);
  const app = spawn(require('electron') as unknown as string, [repoRoot], { env: isolatedEnv(dataDir), stdio: 'ignore' });
  const exited = once(app, 'exit');
  const close = async (): Promise<void> => {
    app.kill();
    await exited;
  };
  try {
    await expect.poll(async () => (await mindal(dataDir, ['session', 'list'])).code, { timeout: 20_000 }).toBe(0);
    // The window's own page is there; the next one is the frame's.
    await expect.poll(() => pageProcesses(app).size).toBe(1);
    const [own] = pageProcesses(app).keys();
    const [session] = await mindalJson<Session[]>(dataDir, ['session', 'list']);
    await viewOpen(dataDir, session!.id, file);
    let frame: number | undefined;
    await expect.poll(() => (frame = [...pageProcesses(app).keys()].find((pid) => pid !== own))).toBeDefined();
    return { memory: () => pageProcesses(app).get(frame!)!, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test('shows a part of a 300 MB file: a log’s last one within two seconds, the one around a line, another file’s first one; its memory stays bounded', async () => {
  test.setTimeout(180_000);
  const { window, dataDir, id, dir } = await start({});
  const file = join(dir, 'large.log');
  const MB = 1024 * 1024;
  // 100 bytes a line, so the last 50 MB hold 524,288 lines: over the limit of lines too.
  const block = (first: number, count: number): string =>
    Array.from({ length: count }, (_, i) => `line ${first + i} `.padEnd(99, '.')).join('\n') + '\n';
  let lines = 0;
  const written = openSync(file, 'w');
  for (let size = 0; size < 300 * MB; lines += 20_000) size += writeSync(written, block(lines + 1, 20_000));
  closeSync(written);
  const append = (count: number): void => {
    appendFileSync(file, block(lines + 1, count));
    lines += count;
  };

  /** The file's size as the page says it. */
  const megabytes = (): number => Math.round((lines * 100) / MB);

  const page = viewerFrame(window, id);

  const asked = Date.now();
  const opened = viewOpen(dataDir, id, file);
  await expect(page.locator('.code', { hasText: `line ${lines} ` })).toBeVisible();
  expect(Date.now() - asked).toBeLessThan(2000);
  await opened;
  await expect.poll(() => lastLine(window, id)).toBe(lines);
  await expect(line(window, id, lines - 5)).toHaveText(new RegExp(`^line ${lines - 5} `));
  expect(await bottom(window, id)).toBe(`Following · Last part of a ${megabytes()} MB file`);
  await screenshot(window, 'viewer-text-large-log');

  // Grown by 80 MB: the oldest lines leave the page, in the app without Playwright too.
  const plain = mac ? await openedWithoutPlaywright(file) : null;
  try {
    for (let i = 0; i < 40; i++) {
      append(20_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (plain) expect(plain.memory()).toBeLessThan(400);
    }
    await expect.poll(() => lastLine(window, id)).toBe(lines);
    // The page there asks for changes twice a second too.
    for (let i = 0; plain && i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(plain.memory()).toBeLessThan(400);
    }
    // It holds the 50 MB: the process measured is the page's.
    if (plain) expect(plain.memory()).toBeGreaterThan(100);
  } finally {
    await plain?.close();
  }
  expect(await bottom(window, id)).toBe(`Following · Last part of a ${megabytes()} MB file`);

  // Paused at the limit it reads no further; its end resumes from the file's end.
  await wheel(window, id, 0, -3000);
  await expect.poll(() => bottom(window, id)).toBe(`Paused · Last part of a ${megabytes()} MB file [Resume]`);
  const top = await topLine(window, id);
  const held = lines;
  append(100_000);
  await expect.poll(() => bottom(window, id)).toBe(`Paused · more new lines · Part of a ${megabytes()} MB file [Resume]`);
  expect(await topLine(window, id)).toBe(top);
  await wheel(window, id, 0, 100_000);
  await expect.poll(() => lastLine(window, id)).toBe(lines);
  expect(lines).toBe(held + 100_000);
  expect(await bottom(window, id)).toBe(`Following · Last part of a ${megabytes()} MB file`);

  // A line far outside that part: the part around it. Its end is not the file's.
  await viewOpen(dataDir, id, file, '--line', '1500000');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([1_500_000]);
  await expect(line(window, id, 1_500_000)).toHaveText(/^line 1500000 /);
  expect(await bottom(window, id)).toBe(`Paused · Part of a ${megabytes()} MB file [Go to end]`);
  await screenshot(window, 'viewer-text-large-part');
  await wheel(window, id, 0, 100_000_000);
  // At the end the rounded heights may be a pixel less than the scroll position (seen on Windows).
  await expect
    .poll(async () => (await textFrame(window, id)).evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight - scrollY))
    .toBeLessThan(1);
  const partEnd = (await lastLine(window, id))!;
  expect(partEnd).toBeLessThan(1_800_000);
  append(1000);
  await expect.poll(async () => (await textFrame(window, id)).evaluate(async () => ((await (await fetch('?info')).json()) as { size: number }).size)).toBe(lines * 100);
  expect(await lastLine(window, id)).toBe(partEnd);
  expect(await bottom(window, id)).toBe(`Paused · Part of a ${megabytes()} MB file [Go to end]`);
  await window.keyboard.press('End');
  await expect.poll(() => lastLine(window, id)).toBe(lines);
  expect(await bottom(window, id)).toBe(`Following · Last part of a ${megabytes()} MB file`);

  // The same file as any other text: its first part, and its end by the button.
  const text = join(dir, 'large.txt');
  renameSync(file, text);
  await viewOpen(dataDir, id, text);
  await expect.poll(() => bottom(window, id)).toBe(`First part of a ${megabytes()} MB file [Go to end]`);
  expect(await topLine(window, id)).toBe(1);
  await screenshot(window, 'viewer-text-large-first');
  await page.getByRole('button', { name: 'Go to end' }).click();
  await expect.poll(() => lastLine(window, id)).toBe(lines);
  appendFileSync(text, 'the last line\n');
  await expect(page.locator('.code', { hasText: 'the last line' })).toBeVisible();
  expect(await bottom(window, id)).toBe(`Following · Last part of a ${megabytes()} MB file`);

  // Cut to a small file: all of it.
  writeFileSync(text, 'all new\n');
  await expect(line(window, id, 1)).toHaveText('all new');
  expect(await bottom(window, id)).toBe('Following');
});

/** What the search shows: the field's text (null while it is closed), the count, the marked and the current matches. */
interface Search {
  query: string | null;
  count: string;
  marks: number;
  current: string;
  /** Whether the current match is wholly in view, past the numbers and clear of the field and the bottom line. */
  inView: boolean;
}

async function search(window: Page, session: string): Promise<Search> {
  return (await textFrame(window, session)).evaluate(() => {
    const bar = document.querySelector<HTMLElement>('.find')!;
    let current = '';
    let inView = false;
    for (const part of CSS.highlights.get('current') ?? []) {
      const range = document.createRange();
      range.setStart(part.startContainer, part.startOffset);
      range.setEnd(part.endContainer, part.endOffset);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      const number = document.querySelector('.number')!.getBoundingClientRect();
      const footer = document.querySelector('footer')!.getBoundingClientRect();
      current += String(range);
      inView = left >= number.right && right <= document.documentElement.clientWidth && top >= bar.offsetHeight && bottom <= footer.top;
    }
    return {
      query: bar.hidden ? null : bar.querySelector('input')!.value,
      count: bar.querySelector('.count')!.textContent!,
      marks: CSS.highlights.get('match')?.size ?? 0,
      current,
      inView,
    };
  });
}

/** The number of the row that holds the current match. */
async function matchLine(window: Page, session: string): Promise<number> {
  return (await textFrame(window, session)).evaluate(() => {
    const [part] = [...(CSS.highlights.get('current') ?? [])];
    return Number(part?.startContainer.parentElement!.closest('.row')!.querySelector<HTMLElement>('.number')!.dataset.number);
  });
}

const pressFind = (window: Page): Promise<void> => pressShortcut(window, 'Meta+F', 'Control+F');

/** A key sent from main (`webContents.sendInputEvent`), as the OS's would come: it reaches the focused frame. */
function sendKey(app: ElectronApplication, keyCode: string, modifiers: string[]): Promise<void> {
  return app.evaluate(({ BrowserWindow }, key) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    const mods = key.modifiers as Electron.KeyboardInputEvent['modifiers'];
    contents.sendInputEvent({ type: 'keyDown', keyCode: key.keyCode, modifiers: mods });
    contents.sendInputEvent({ type: 'keyUp', keyCode: key.keyCode, modifiers: mods });
  }, { keyCode, modifiers });
}

/** A log of which every tenth line is an error, also written in other cases. */
function errorLog(from: number, to: number): string {
  const words = ['ERROR', 'error', 'Error'];
  return Array.from({ length: to - from + 1 }, (_, i) => from + i)
    .map((n) => `12:00:00 ${n % 10 === 0 ? `${words[(n / 10) % 3]} request ${n} failed` : `INFO  request ${n} handled`}\n`)
    .join('');
}

test('finds text in a log: the last match first, steps round the ends, a growing file; Esc closes the field alone', async () => {
  const { window, dataDir, id, dir } = await start({ 'app.log': errorLog(1, 500) });
  const file = join(dir, 'app.log');
  await viewOpen(dataDir, id, file);
  await expect.poll(() => lastLine(window, id)).toBe(500);
  await pressFind(window);
  expect(await search(window, id)).toMatchObject({ query: '', count: '', marks: 0 });
  // Opening the field moves nothing and pauses nothing; nor does text of which not even the first letter is there.
  expect(await bottom(window, id)).toBe('Following');
  await window.keyboard.type('zebra');
  await expect.poll(() => search(window, id)).toMatchObject({ query: 'zebra', count: 'No matches', marks: 0, current: '' });
  expect(await bottom(window, id)).toBe('Following');
  expect(await lastLine(window, id)).toBe(500);

  await pressFind(window);
  await window.keyboard.type('error');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '50 of 50', current: 'Error', inView: true });
  expect(await matchLine(window, id)).toBe(500);
  expect((await search(window, id)).marks).toBeGreaterThan(2);
  expect(await bottom(window, id)).toBe('Paused [Resume]');
  await screenshot(window, 'viewer-text-search-dark');

  await window.keyboard.press('Shift+Enter');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '49 of 50', current: 'error', inView: true });
  expect(await matchLine(window, id)).toBe(490);
  await pressShortcut(window, 'Meta+Shift+G', 'Shift+F3');
  await expect.poll(async () => (await search(window, id)).count).toBe('48 of 50');
  await pressShortcut(window, 'Meta+G', 'F3');
  await window.keyboard.press('Enter');
  await window.keyboard.press('Enter');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 50', inView: true });
  expect(await matchLine(window, id)).toBe(10);
  const page = viewerFrame(window, id);
  await page.getByRole('button', { name: 'Previous match' }).click();
  await expect.poll(() => search(window, id)).toMatchObject({ count: '50 of 50', inView: true });
  await page.getByRole('button', { name: 'Next match' }).click();
  await expect.poll(async () => (await search(window, id)).count).toBe('1 of 50');
  // The keys are still the field's.
  await window.keyboard.type('s');
  await expect.poll(() => search(window, id)).toMatchObject({ query: 'errors', count: 'No matches' });
  await window.keyboard.press('Backspace');
  await expect.poll(async () => (await search(window, id)).count).toBe('1 of 50');

  // The count follows the file; the text and the current match stay.
  const top = await topLine(window, id);
  appendFileSync(file, errorLog(501, 600));
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 60', current: 'error', inView: true });
  expect(await topLine(window, id)).toBe(top);

  // Rewritten, with an error more above the match and the match's own line gone.
  writeFileSync(file, `an error at the top\n${errorLog(2, 600).replace('error request 10 failed', 'fine')}`);
  await expect(line(window, id, 1)).toHaveText('an error at the top');
  await expect.poll(() => search(window, id)).toMatchObject({ query: 'error', count: '2 of 60', current: 'Error' });
  expect(await topLine(window, id)).toBe(top);

  await window.keyboard.press('Escape');
  await expect.poll(async () => (await search(window, id)).query).toBeNull();
  expect((await search(window, id)).marks).toBe(0);
  expect((await viewerState(window, id))!.shown).toBe(true);
  // The keyboard is the text's again: End follows, and nothing went to the terminal underneath.
  await window.keyboard.press('End');
  await expect.poll(() => bottom(window, id)).toBe('Following');
  await expect.poll(() => lastLine(window, id)).toBe(600);
  // Opened again it marks the matches and stays there, though the match of before is still selected.
  await pressFind(window);
  await expect.poll(() => search(window, id)).toMatchObject({ query: 'error', count: '60 matches', current: '' });
  expect(await bottom(window, id)).toBe('Following');
  expect(await lastLine(window, id)).toBe(600);
  // With the field closed the keys for the next and the previous match open it and step.
  await window.keyboard.press('Escape');
  await expect.poll(async () => (await search(window, id)).query).toBeNull();
  await pressShortcut(window, 'Meta+Shift+G', 'Shift+F3');
  await expect.poll(() => search(window, id)).toMatchObject({ query: 'error', count: '60 of 60', inView: true });
  await window.keyboard.press('Escape');
  await expect.poll(async () => (await search(window, id)).query).toBeNull();
  await pressShortcut(window, 'Meta+Shift+G', 'Shift+F3');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '59 of 60', inView: true });
  await window.keyboard.press('Escape');
  await window.locator('.viewer-close').click();
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await typeCommand(launched!, 'echo seen');
  await expectTerminalText(window, id, /^seen$/m);
  await expect(expectTerminalText(window, id, /zebra|error/, 300)).rejects.toThrow();
});

test('the search takes the selected text, shows a match beyond the right edge, opens from the strip and on a Cyrillic layout; the app’s shortcuts work in its field', async () => {
  const text = source(400).split('\n');
  text[299] = `${'x'.repeat(600)}TARGET${'y'.repeat(600)}`;
  const { app, window, dataDir, id, dir } = await start({ 'main.ts': text.join('\n') });
  const [first] = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect((await mindal(dataDir, ['session', 'new', '--name', 'other', '--workspace', first!.workspace])).code).toBe(0);
  await viewOpen(dataDir, id, join(dir, 'main.ts'), '--line', '100');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([100]);

  // From the view on, not from the file's start; a line opened at stays marked.
  await pressFind(window);
  await window.keyboard.type('EXPORT function');
  await expect.poll(() => search(window, id)).toMatchObject({ current: 'export function', inView: true });
  expect(await matchLine(window, id)).toBeGreaterThan(75);
  expect((await view(window, id)).marked).toEqual([100]);
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).code).toBe(0);
  const frame = await textFrame(window, id);
  await expect.poll(() => frame.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
  await screenshot(window, 'viewer-text-search-light');

  await pressFind(window);
  await window.keyboard.type('target');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 1', current: 'TARGET', inView: true });
  expect((await view(window, id)).left).toBeGreaterThan(1000);
  // The first line shows below the field, and the text is at its left again.
  await pressFind(window);
  await window.keyboard.type('Step 1:');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 1', current: 'Step 1:', inView: true });
  expect((await view(window, id)).left).toBe(0);
  await window.keyboard.press('Escape');

  // The match is the selected text now; a word selected by hand starts another search, at that word.
  expect(await copied(app)).toBe('Step 1:');
  const word = line(window, id, 14).locator('.hljs-title').first();
  await word.dblclick();
  await pressFind(window);
  await expect.poll(() => search(window, id)).toMatchObject({ query: 'value14', count: '1 of 3', current: 'value14' });
  await window.keyboard.press('Escape');

  // The strip has the keyboard: the key goes on to the page.
  await window.locator('.viewer-name').focus();
  await pressFind(window);
  await expect.poll(async () => (await search(window, id)).query).toBe('value14');
  await window.keyboard.type('const parts');
  await expect.poll(async () => (await search(window, id)).query).toBe('const parts');
  await window.keyboard.press('Escape');
  await expect.poll(async () => (await search(window, id)).query).toBeNull();

  // A Cyrillic layout gives another letter on the same key.
  const cyrillic = (key: string, code: string, held: boolean): Promise<void> =>
    frame.evaluate((pressed) => {
      const modifiers = { metaKey: pressed.held && pressed.mac, ctrlKey: pressed.held && !pressed.mac };
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: pressed.key, code: pressed.code, ...modifiers, bubbles: true, cancelable: true }));
    }, { key, code, held, mac });
  const wrapped = (): Promise<boolean> => frame.evaluate(() => document.documentElement.classList.contains('wrapped'));
  await cyrillic('\u0446', 'KeyW', false);
  expect(await wrapped()).toBe(true);
  await cyrillic('\u0446', 'KeyW', false);
  expect(await wrapped()).toBe(false);
  await cyrillic('\u0430', 'KeyF', true);
  await expect.poll(async () => (await search(window, id)).query).toBe('const parts');

  // The app's shortcuts, as the OS sends them: another session and back, then the viewer closed.
  await window.keyboard.type('w');
  expect(await wrapped()).toBe(false);
  await sendKey(app, mac ? ']' : 'Tab', mac ? ['meta', 'shift'] : ['control']);
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(false);
  await sessionRow(window, first!.name).click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(true);
  expect((await search(window, id)).query).toBe('w');
  await pressFind(window);
  await sendKey(app, 'W', mac ? ['meta'] : ['control', 'shift']);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  expect(await mindalJson<Session[]>(dataDir, ['session', 'list'])).toHaveLength(2);
});

test('a search opened at a file’s top begins at its first line', async () => {
  const { window, dataDir, id, dir } = await start({ 'main.ts': `import a from 'a';\nimport b from 'b';\nimport c from 'c';\n${source(400)}` });
  await viewOpen(dataDir, id, join(dir, 'main.ts'));
  await expect.poll(() => topLine(window, id)).toBe(1);
  await pressFind(window);
  await window.keyboard.type('import');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 3', current: 'import', inView: true });
  expect(await matchLine(window, id)).toBe(1);
});

test('the search of a file shown in part says so, and forgets its match when another part comes', async () => {
  // Over the limit of lines, not of bytes.
  const { window, dataDir, id, dir } = await start({});
  const text = Array.from({ length: 600_000 }, (_, i) => `line ${i + 1}\n`).join('');
  for (const name of ['lines.log', 'lines.txt']) writeFileSync(join(dir, name), text);
  await viewOpen(dataDir, id, join(dir, 'lines.log'));
  await expect.poll(() => lastLine(window, id)).toBe(600_000);
  await pressFind(window);
  await window.keyboard.type('line');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '500,000 of 500,000 in this part', inView: true });
  expect(await matchLine(window, id)).toBe(600_000);
  await window.keyboard.press('Enter');
  await expect.poll(() => matchLine(window, id)).toBe(100_001);
  await window.keyboard.type(' 7777');
  await expect.poll(() => search(window, id)).toMatchObject({ count: 'No matches in this part' });

  // From the first part to the last one with the search open: the next step starts at the end.
  await viewOpen(dataDir, id, join(dir, 'lines.txt'));
  await expect.poll(() => topLine(window, id)).toBe(1);
  await pressFind(window);
  await window.keyboard.type('line');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 500,000 in this part' });
  await viewerFrame(window, id).getByRole('button', { name: 'Go to end' }).click();
  await expect.poll(() => lastLine(window, id)).toBe(600_000);
  await expect.poll(() => search(window, id)).toMatchObject({ count: '500,000 matches in this part', current: '' });
  expect(await bottom(window, id)).toMatch(/^Following/);
  await pressShortcut(window, 'Meta+Shift+G', 'Shift+F3');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '500,000 of 500,000 in this part', inView: true });
  expect(await matchLine(window, id)).toBe(600_000);
});

/** The rows in view: each one's number ('' for a line's further rows) and text, and whether all fit the page's width. */
async function wrappedRows(window: Page, session: string): Promise<{ rows: [number: string, text: string][]; fit: boolean }> {
  return (await textFrame(window, session)).evaluate(() => {
    const footer = document.querySelector('footer')!.getBoundingClientRect();
    const shown = [...document.querySelectorAll('.row')].filter((row) => row.getBoundingClientRect().top >= 0 && row.getBoundingClientRect().bottom <= footer.top + 0.5);
    return {
      rows: shown.map((row) => [row.querySelector<HTMLElement>('.number')!.dataset.number!, row.querySelector('.code')!.textContent!]),
      fit: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    };
  });
}

test('wraps long lines at the pane’s width in a split, also while its divider moves; the place, the end and copied lines stay', async () => {
  const long = (n: number): string => `12:00:00 INFO  request ${n} handled\tby the server \u2014 запрос обработан, 日本語 ${'and its long tail goes on '.repeat(6)}${n}`;
  const lines = (from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, i) => `${(from + i) % 3 === 0 ? long(from + i) : `line ${from + i}`}\n`).join('');
  const { app, window, dataDir, id, dir } = await start({ 'app.log': lines(1, 300) });
  const file = join(dir, 'app.log');
  const beside = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'beside', '--split-of', id]);
  await expect.poll(() => shownPanes(window)).toEqual([id, beside.id]);
  await viewOpen(dataDir, id, file);
  await expect.poll(() => lastLine(window, id)).toBe(300);
  expect((await wrappedRows(window, id)).fit).toBe(false);
  const page = viewerFrame(window, id);
  await clickText(window, id);
  await window.keyboard.press('w');
  await expect.poll(async () => (await wrappedRows(window, id)).fit).toBe(true);
  // At its end still, and following: one number for a line, its rows joined give it back.
  const { rows } = await wrappedRows(window, id);
  const at = rows.findIndex(([number]) => number === '297');
  const end = rows.findIndex(([number]) => number === '298');
  expect(end - at).toBeGreaterThan(2);
  expect(rows.slice(at + 1, end).map(([number]) => number)).toEqual(Array.from({ length: end - at - 1 }, () => ''));
  expect(rows.slice(at, end).map(([, text]) => text).join('')).toBe(long(297));
  expect(rows.at(-1)![1]).toMatch(/300$/);
  expect(await bottom(window, id)).toBe('Following');
  await screenshot(window, 'viewer-text-wrapped-split');

  // Paused at a line; the divider moves in steps to a wider pane, then the window gets narrower and
  // back. (The divider goes to the right: Playwright's mouse is lost to it over the viewer's frame.)
  await wheel(window, id, 0, -2000);
  await expect.poll(() => bottom(window, id)).toBe('Paused [Resume]');
  const sash = (await window.locator('.split-sash').boundingBox())!;
  const [x, y] = [sash.x + sash.width / 2, sash.y + sash.height / 2];
  const width = async (): Promise<number> => (await textFrame(window, id)).evaluate(() => document.documentElement.clientWidth);
  const narrow = await width();
  await window.mouse.move(x, y);
  await window.mouse.down();
  await window.mouse.move(x + 90, y, { steps: 12 });
  await window.mouse.up();
  await expect.poll(width).toBe(narrow + 90);
  await expect.poll(async () => Math.max(...(await wrappedRows(window, id)).rows.map(([, text]) => text.length))).toBeGreaterThan(Math.max(...rows.map(([, text]) => text.length)) + 5);
  expect((await wrappedRows(window, id)).fit).toBe(true);
  const first = (await wrappedRows(window, id)).rows[0]!;
  const resize = (by: number): Promise<void> =>
    app.evaluate(({ BrowserWindow }, change) => {
      const [win] = BrowserWindow.getAllWindows();
      const [wide, tall] = win!.getSize();
      win!.setSize(wide! + change, tall!);
    }, by);
  for (let i = 0; i < 6; i++) await resize(-30);
  await expect.poll(width).toBeLessThan(narrow);
  await expect.poll(async () => (await wrappedRows(window, id)).fit).toBe(true);
  await resize(180);
  await expect.poll(width).toBe(narrow + 90);
  await expect.poll(async () => (await wrappedRows(window, id)).rows[0]).toEqual(first);
  appendFileSync(file, lines(301, 310));
  await expect.poll(() => bottom(window, id)).toBe('Paused · 10 new lines [Resume]');
  expect((await wrappedRows(window, id)).rows[0]).toEqual(first);

  // A match across two rows of a line is one.
  await pressFind(window);
  await window.keyboard.type(long(150));
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 1', current: long(150) });
  await screenshot(window, 'viewer-text-search-split');
  await window.keyboard.press('Escape');
  expect(await copied(app)).toBe(long(150));

  // The button takes it back, with the line at the top kept.
  await still(window, id);
  const top = (await wrappedRows(window, id)).rows.find(([number]) => number !== '')![0];
  await page.getByRole('button', { name: 'Wrap' }).click();
  await expect.poll(async () => (await wrappedRows(window, id)).fit).toBe(false);
  expect(Math.abs((await topLine(window, id))! - Number(top))).toBeLessThanOrEqual(1);
  await expect(page.getByRole('button', { name: 'Wrap' })).toHaveAttribute('aria-pressed', 'false');

  // A tab at a wrapped row's end has no width, also in rows drawn before the wrapping, and has it back after.
  const tabs = join(dir, 'tabs.txt');
  writeFileSync(tabs, Array.from({ length: 16 }, (_, i) => `${'x'.repeat(20 + i)}\t\n`).join(''));
  await viewOpen(dataDir, id, tabs);
  await expect(line(window, id, 16)).toHaveText(`${'x'.repeat(35)}\t`);
  const narrowTabs = async (): Promise<number[]> =>
    (await textFrame(window, id)).evaluate(() => [...document.querySelectorAll('.code .tab')].map((tab) => tab.getBoundingClientRect().width));
  expect(await narrowTabs()).toEqual([]);
  await clickText(window, id);
  await window.keyboard.press('w');
  await expect.poll(narrowTabs).toEqual(Array.from({ length: 16 }, () => 0));
  await window.keyboard.press('w');
  await expect.poll(narrowTabs).toEqual([]);
});

test('a wrapped 50 MB log, higher than an element may be, shows both its ends and skips no line by Page Down', async () => {
  test.setTimeout(120_000);
  const { app, window, dataDir, id, dir } = await start({});
  const file = join(dir, 'large.log');
  const count = 340_000;
  const written = openSync(file, 'w');
  for (let n = 1; n <= count; n += 20_000) writeSync(written, Array.from({ length: 20_000 }, (_, i) => `line ${n + i} `.padEnd(149, 'word ')).join('\n') + '\n');
  closeSync(written);
  await viewOpen(dataDir, id, file);
  await expect.poll(() => lastLine(window, id)).toBe(count);
  await app.evaluate(({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows();
    win!.setSize(800, win!.getSize()[1]!);
  });
  await clickText(window, id);
  await window.keyboard.press('w');
  await expect.poll(async () => (await wrappedRows(window, id)).fit).toBe(true);
  const { scrollHeight, rows } = await (await textFrame(window, id)).evaluate(() => ({ scrollHeight: document.documentElement.scrollHeight, rows: document.querySelector('.row')!.clientHeight }));
  expect(scrollHeight).toBeLessThan(16_100_000);
  const parts = (await wrappedRows(window, id)).rows;
  const perLine = parts.findIndex(([number]) => number === String(count)) - parts.findIndex(([number]) => number === String(count - 1));
  expect(count * perLine * rows).toBeGreaterThan(17_000_000);
  expect(await bottom(window, id)).toBe('Following');
  await screenshot(window, 'viewer-text-wrapped-large');

  const numbers = async (): Promise<number[]> => (await wrappedRows(window, id)).rows.map(([number]) => Number(number)).filter((n) => n > 0);
  await window.keyboard.press('Home');
  await expect.poll(async () => (await numbers())[0]).toBe(1);
  for (let i = 0; i < 4; i++) {
    const seen = (await numbers()).at(-1)!;
    await window.keyboard.press('PageDown');
    await expect.poll(async () => (await numbers())[0]).toBeGreaterThan(1);
    await expect.poll(async () => (await numbers()).at(-1)).toBeGreaterThan(seen);
    expect((await numbers())[0]).toBeLessThanOrEqual(seen + 1);
  }
  await pressFind(window);
  await window.keyboard.type('line 200000 ');
  await expect.poll(() => search(window, id)).toMatchObject({ count: '1 of 1', inView: true });
  await window.keyboard.press('Escape');
  await window.keyboard.press('End');
  await expect.poll(async () => (await numbers()).at(-1)).toBe(count);
  await window.keyboard.press('w');
  await expect.poll(() => lastLine(window, id)).toBe(count);
});

test('the text of a paused log higher than an element may be stays still while the log grows', async () => {
  const count = 400_000;
  const { window, dataDir, id, dir } = await start({ 'high.log': Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join('') });
  expect((await mindal(dataDir, ['settings', 'set', 'terminal.font-size', '48'])).code).toBe(0);
  const file = join(dir, 'high.log');
  // Near the start one more row moves the scaled scroll position by less than a pixel.
  await viewOpen(dataDir, id, file, '--line', '4000');
  await expect.poll(async () => (await view(window, id)).marked).toEqual([4000]);
  const frame = await textFrame(window, id);
  const place = (): Promise<{ top: number; row: number; height: number }> =>
    frame.evaluate(() => {
      const row = document.querySelector('.row.marked')!;
      return { top: row.getBoundingClientRect().top, row: row.clientHeight, height: document.documentElement.scrollHeight };
    });
  await expect.poll(async () => (await place()).row).toBe(68);
  const { top, row, height } = await place();
  expect(height).toBeLessThan(16_100_000);
  expect(count * row).toBeGreaterThan(17_000_000);
  for (let n = 1; n <= 12; n++) {
    appendFileSync(file, `more ${n}\n`);
    await expect.poll(() => bottom(window, id)).toMatch(new RegExp(`${n} new line`));
    expect(Math.abs((await place()).top - top)).toBeLessThan(1);
  }
});
