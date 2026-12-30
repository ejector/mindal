// A text file in the viewer: Mindal's own page in the sandboxed frame. `mindal view open … --line`
// shows a source file with line numbers at the marked line, coloured in the terminal theme's
// colours (screenshots in dark and light), and a new theme or font keeps the place; another line of
// the same file goes there, the same file without a line and a rewrite keep the place; a line past
// the end, a column beyond the right edge; the page reads its own file alone and its text never
// becomes markup; a selection over more than a screen and Select All copy the text without the
// numbers; a page opened over a hidden session is at its line once it is shown, and hiding and
// resizing keep the place; a file renamed over, deleted and written again; the last line in view
// past a sideways scrollbar and past the note; a file that is empty when it is opened at a line. A
// click on a path is `terminal-links.spec.ts`'s.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { ansiColor, DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import {
  expectTerminalText,
  launchApp,
  literal,
  mac,
  mindal,
  mindalJson,
  readySelectedSession,
  removeTempDir,
  screenshot,
  sessionRow,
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

/** The text Copy gives (`webContents.copy()`, as the menu's role does it), the user's clipboard put back. */
async function copied(app: ElectronApplication): Promise<string> {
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

  // Scrolled away from both ends, and with the file rewritten below it, the selection is the same.
  await wheel(window, id, 0, 100_000);
  await expect.poll(async () => (await view(window, id)).lines.at(-1)).toBe(900);
  writeFileSync(join(dir, 'main.ts'), text + 'appended();\n');
  await expect.poll(async () => (await view(window, id)).lines.length > 0 && (await textFrame(window, id)).evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY)).toBeGreaterThan(10);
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
  // Rewritten while it is hidden.
  writeFileSync(join(dir, 'main.ts'), source(400, 'renamed'));
  await sessionRow(window, name).click();
  await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(true);
  await expect(viewerFrame(window, id).locator('.code', { hasText: 'renamed' }).first()).toBeVisible();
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
  const note = viewerFrame(window, id).locator('footer');
  await expect(note).toBeHidden();
  rmSync(file);
  await expect(note).toBeVisible();
  await expect(note).toHaveText('File not found: this is the text last read');
  await expect(line(window, id, 2)).toHaveText('second');
  await screenshot(window, 'viewer-text-missing');
  writeFileSync(file, 'third\n');
  await expect(line(window, id, 1)).toHaveText('third');
  await expect(note).toBeHidden();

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
      covered: !note.hidden && rows.at(-1)!.getBoundingClientRect().bottom > note.getBoundingClientRect().top,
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

test('scrolls the last line to above the note, also when the note came while hidden or grows with a narrower pane', async () => {
  const { app, window, dataDir, id, dir } = await start({ 'main.ts': source(100).trimEnd() });
  const [first] = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  // A large font, so that the note takes two lines in a narrower window.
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
  await expect.poll(() => frame.evaluate(() => document.querySelector('footer')!.hidden)).toBe(false);
  await sessionRow(window, first!.name).click();
  await expect(viewerFrame(window, id).locator('footer')).toBeVisible();
  await expect.poll(() => atEnd(window, id)).toEqual({ last: 100, left: 0, covered: false });

  const height = (): Promise<number> => frame.evaluate(() => document.querySelector('footer')!.offsetHeight);
  const before = await height();
  await app.evaluate(({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows();
    const [, tall] = win!.getSize();
    win!.setSize(700, tall!);
  });
  await expect.poll(height).toBeGreaterThan(before + 10);
  await expect.poll(() => atEnd(window, id)).toEqual({ last: 100, left: 0, covered: false });
  await screenshot(window, 'viewer-text-note-narrow');
});
