// The viewer over a session's terminal (`mindal view open`): a markdown file rendered in the
// terminal theme's colours (screenshot), an HTML page with its CSS, picture and web font from its
// folder (a file outside it not loaded), its links to a page, a text file and files outside its
// folder (plain `../` links in HTML and markdown); the frame kept apart from Mindal (no `window.mindal`, no `require`, no `parent.document`)
// with a page's scripts only under `--js` (a module script that fetches a JSON file beside it); a
// URL page from a local server with its same-origin module script; in a split it covers only its
// pane (the other pane takes typed text); the strip's Close button, `view close`, a second open
// replacing the first, a closed session taking its viewer along; the terminal under it keeps its
// columns and rows; a viewer opened on a session that is not shown appears when it is shown, and
// a reloaded window shows it again. Keys and focus: the viewer takes the keyboard wherever the
// terminal would (a click on its row, Next Session), the app's shortcuts sent from main
// (`webContents.sendInputEvent`) while its frame has the focus act as from the terminal (Close
// Session closes the viewer), Tab through a page never reaches the covered terminal, the sidebar's
// arrow keys move past it, closing it gives the terminal the keyboard, and a click from one
// viewer's page straight into another's selects that pane. Links: web links and Open in Browser go
// to `shell.openExternal` (replaced in main), a page's own navigation or popup opens nothing, also
// right after a click elsewhere, a local `target="_blank"` link opens in the viewer. A rewrite or a
// rename over the file updates it; a new terminal theme redraws a linked page where it is; a URL
// nothing listens on shows Mindal's error panel; copy copies the viewer's selection. A markdown, an
// HTML and a URL page are where the reader left them after another session was selected: after a
// quick switch too, at the page's end in a split, and with the file rewritten meanwhile. A hidden
// page that asks for the focus does not get the keyboard: it stays in the terminal, the search field
// or the shown viewer that has it. A reloaded page whose picture comes late is at the reader's place,
// and moves no reader who has scrolled meanwhile.
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  barText,
  expectTerminalText,
  hiddenWindows,
  knownViewer,
  launchApp,
  mac,
  mindal,
  mindalJson,
  NEEDS_REAL_WINDOWS,
  pressShortcut,
  PROMPT_AT_END_WRAPPED,
  readySelectedSession,
  removeTempDir,
  repoRoot,
  screenshot,
  selectedSession,
  sessionRow,
  shownPanes,
  tempDir,
  terminalLook,
  terminalSize,
  terminalText,
  typeCommand,
  viewerFrame,
  viewerState,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];
let server: Server | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

/** A temp folder of the test's own, removed after it. */
function folder(): string {
  const dir = tempDir('mindal-view-');
  extraDirs.push(dir);
  return dir;
}

/** Writes files into `dir` (folders made as needed). */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** Replaces a file at once (a temp file renamed over it): a watcher never sees it half written. */
function replaceFile(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/** A PNG picture (the app's icon) at `path`. */
function picture(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(join(repoRoot, 'resources', 'icon.png'), path);
}

/** A TrueType font at `path` (`tests/fixtures/probe.ttf`: a box for every ASCII letter). */
function font(path: string): void {
  copyFileSync(join(repoRoot, 'tests', 'fixtures', 'probe.ttf'), path);
}

/** `mindal view open <session> <target> [more]`, expecting success. */
async function viewOpen(dataDir: string, session: string, target: string, more: string[] = [], cwd?: string): Promise<void> {
  const result = await mindal(dataDir, ['view', 'open', session, target, ...more], {}, undefined, cwd);
  expect(result.code, result.stderr).toBe(0);
}

/** Waits until the session's viewer is on screen with this name and a URL in its frame. */
async function expectViewerShown(window: Page, session: string, label: string): Promise<void> {
  await expect.poll(() => viewerState(window, session)).toMatchObject({ shown: true, label, src: expect.any(String) });
}

/** The frame of a session's viewer, for evaluating in the page. */
async function frameOf(window: Page, session: string): Promise<Frame> {
  const handle = await window.locator(`.pane[data-session="${session}"] .viewer-frame`).elementHandle();
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error(`no viewer frame for ${session}`);
  return frame;
}

/** What a page in a viewer's frame can reach of Mindal: `window.mindal`, `require`, the app page. */
function probe(frame: Frame): Promise<{ mindal: string; require: string; parent: string }> {
  return frame.evaluate(() => {
    let parentDocument: string;
    try {
      parentDocument = typeof window.parent.document.title;
    } catch {
      parentDocument = 'threw';
    }
    const scope = window as unknown as Record<string, unknown>;
    return { mindal: typeof scope.mindal, require: typeof scope.require, parent: parentDocument };
  });
}

/** `#rrggbb` as CSS's computed `rgb(r, g, b)`. */
function rgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** A key sent from main (`webContents.sendInputEvent`), as the OS's would come: it reaches the focused frame. */
function sendKey(app: ElectronApplication, key: { keyCode: string; modifiers: string[] }): Promise<void> {
  return app.evaluate(({ BrowserWindow }, { keyCode, mods }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    const modifiers = mods as Electron.KeyboardInputEvent['modifiers'];
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }, { keyCode: key.keyCode, mods: key.modifiers });
}

/** Close Session and Next Session as `sendInputEvent` takes them on this OS. */
const CLOSE_SESSION = mac ? { keyCode: 'W', modifiers: ['meta'] } : { keyCode: 'W', modifiers: ['control', 'shift'] };
const NEXT_SESSION = mac ? { keyCode: ']', modifiers: ['meta', 'shift'] } : { keyCode: 'Tab', modifiers: ['control'] };

/** Whether main sees a viewer frame (a frame but the app page's own) with the keyboard focus. */
function frameFocused(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }) => {
    const frame = BrowserWindow.getAllWindows()[0]!.webContents.focusedFrame;
    return frame !== null && frame.parent !== null;
  });
}

/** Replaces `shell.openExternal` in main: the URLs it is asked to open are recorded instead. */
function recordExternalOpens(app: ElectronApplication): Promise<void> {
  return app.evaluate(({ shell }) => {
    const scope = globalThis as unknown as { mindalTestOpened: string[] };
    scope.mindalTestOpened = [];
    shell.openExternal = async (url: string) => {
      scope.mindalTestOpened.push(url);
    };
  });
}

/** The URLs `shell.openExternal` was asked to open since `recordExternalOpens`. */
function externalOpens(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => [...(globalThis as unknown as { mindalTestOpened: string[] }).mindalTestOpened]);
}

/** Counts in main the window's frame navigations to `url` (`will-frame-navigate`, refused or not). */
function countNavigations(app: ElectronApplication, url: string): Promise<void> {
  return app.evaluate(({ BrowserWindow }, target) => {
    const scope = globalThis as unknown as { mindalTestNavigations: number };
    scope.mindalTestNavigations = 0;
    BrowserWindow.getAllWindows()[0]!.webContents.on('will-frame-navigate', (event) => {
      if (event.url === target) scope.mindalTestNavigations++;
    });
  }, url);
}

/** How many navigations `countNavigations` counted. */
function navigations(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as unknown as { mindalTestNavigations: number }).mindalTestNavigations);
}

/** Whether the keyboard focus is in the session's terminal (its xterm.js text area). */
function terminalFocused(window: Page, session: string): Promise<boolean> {
  return window.evaluate((id) => document.querySelector(`.terminal-view[data-session="${id}"]`)?.contains(document.activeElement) ?? false, session);
}

/** A port on 127.0.0.1 nothing listens on (just freed). */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** A session's viewer as `session list --json` gives it. */
async function listedViewer(dataDir: string, session: string): Promise<Session['viewer'] | undefined> {
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  return sessions.find((s) => s.id === session)?.viewer;
}

test('renders a markdown file opened by a relative path in the terminal theme’s colours; the terminal keeps its size', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  picture(join(dir, 'diagram.png'));
  writeFiles(dir, {
    'plan.md': [
      '# The plan',
      '',
      'Steps with a ~~struck~~ word and `inline code`.',
      '',
      '| Step | Owner |',
      '| --- | --- |',
      '| Build | agent |',
      '| Review | user |',
      '',
      '```ts',
      'const answer: number = 42;',
      '```',
      '',
      '```diff',
      '@@ -1,2 +1,2 @@',
      '-old line',
      '+new line',
      ' same line',
      '```',
      '',
      '![diagram](diagram.png)',
      '',
    ].join('\n'),
  });
  const before = await terminalSize(window, id);
  expect(before).not.toBeNull();

  await viewOpen(dataDir, id, 'plan.md', [], dir);
  await expectViewerShown(window, id, 'plan.md');
  expect((await viewerState(window, id))?.sandbox).toBe('allow-popups');
  const page = viewerFrame(window, id);
  await expect(page.locator('h1')).toHaveText('The plan');
  await expect(page.locator('table td').first()).toHaveText('Build');
  await expect(page.locator('pre code').first()).toContainText('const answer: number = 42;');
  await expect.poll(() => page.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  // Drawn in the terminal theme's colours.
  const look = await terminalLook(window, id);
  expect(await page.locator('html').evaluate((html) => getComputedStyle(html).backgroundColor)).toBe(rgb(look!.background));
  // The strip names the file; a markdown page has no Open in Browser.
  const strip = window.locator(`.pane[data-session="${id}"] .viewer-strip`);
  await expect(strip.locator('.viewer-name')).toHaveText('plan.md');
  await expect(strip.locator('.viewer-browser')).toBeHidden();
  await screenshot(window, 'viewer-markdown');
  // The terminal under the viewer keeps its columns and rows, and after it closes.
  expect(await terminalSize(window, id)).toEqual(before);
  expect(await listedViewer(dataDir, id)).toMatchObject({ kind: 'markdown', target: join(dir, 'plan.md'), js: false });
  expect((await mindal(dataDir, ['view', 'close', id])).code).toBe(0);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await expect(window.locator('.viewer')).toHaveCount(0);
  expect(await terminalSize(window, id)).toEqual(before);
  expect(await listedViewer(dataDir, id)).toBeNull();
});

test('shows an HTML page with its CSS, picture and web font, not a file outside its folder; follows its links', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const root = folder();
  const dir = join(root, 'report');
  picture(join(dir, 'pic.png'));
  picture(join(root, 'x.png')); // outside the page's folder
  mkdirSync(dir, { recursive: true });
  font(join(dir, 'probe.ttf'));
  writeFiles(dir, {
    'report.html': [
      '<!doctype html><html><head><title>Report</title><link rel="stylesheet" href="style.css"></head><body>',
      '<h1 id="title">Report</h1>',
      '<p id="styled">Styled by its CSS.</p>',
      '<p id="font">In the web font.</p>',
      '<img id="pic" src="pic.png" alt="pic"><img id="out" src="../x.png" alt="outside">',
      '<img id="out-encoded" src="..%2Fx.png" alt="outside, encoded">',
      '<ul><li><a id="details" href="details.html">Details</a></li>',
      '<li><a id="notes" href="notes.txt">Notes</a></li>',
      '<li><a id="guide" href="guide.md">Guide</a></li>',
      '<li><a id="outside" href="../outside.html">Outside</a></li></ul>',
      '</body></html>',
    ].join('\n'),
    'style.css': '@font-face { font-family: Probe; src: url(probe.ttf); }\n#styled { color: rgb(200, 30, 40); }\n#font { font-family: Probe; }\n',
    'details.html': '<!doctype html><title>Details</title><h1>The details</h1>',
    'notes.txt': 'plain notes, line one\nline two\n',
    'guide.md': '# Guide\n\nSee [the overview](../README.md).\n',
    // Same-named files inside the folder: a `../` link must never land on them.
    'outside.html': '<!doctype html><h1>Wrong outside</h1>',
    'README.md': '# Wrong overview\n',
  });
  writeFiles(root, { 'outside.html': '<!doctype html><h1>Outside</h1>', 'README.md': '# The overview\n' });

  await viewOpen(dataDir, id, join(dir, 'report.html'));
  await expectViewerShown(window, id, 'report.html');
  const page = viewerFrame(window, id);
  await expect(page.locator('#title')).toHaveText('Report');
  expect(await page.locator('#styled').evaluate((p) => getComputedStyle(p).color)).toBe('rgb(200, 30, 40)');
  await expect.poll(() => page.locator('#pic').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  // A picture outside the page's folder, by a `../` path or an encoded separator, is not loaded.
  await expect.poll(() => page.locator('#out').evaluate((img: HTMLImageElement) => [img.complete, img.naturalWidth])).toEqual([true, 0]);
  await expect.poll(() => page.locator('#out-encoded').evaluate((img: HTMLImageElement) => [img.complete, img.naturalWidth])).toEqual([true, 0]);
  const frame = await frameOf(window, id);
  await expect
    .poll(() =>
      frame.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].find((face) => face.family.replace(/"/g, '') === 'Probe')?.status ?? 'none';
      }),
    )
    .toBe('loaded');
  // An HTML page offers Open in Browser.
  await expect(window.locator(`.pane[data-session="${id}"] .viewer-browser`)).toBeVisible();
  await screenshot(window, 'viewer-html');

  // A page beside it opens in the viewer; the strip keeps naming the opened file, whose name goes back to it.
  await page.locator('#details').click();
  await expect(page.locator('h1')).toHaveText('The details');
  await expect(window.locator(`.pane[data-session="${id}"] .viewer-name`)).toHaveText('report.html');
  await window.locator(`.pane[data-session="${id}"] .viewer-name`).click();
  await expect(page.locator('#title')).toHaveText('Report');
  // A text file shows as text.
  await page.locator('#notes').click();
  await expect(page.locator('body')).toContainText('plain notes, line one');
  await window.locator(`.pane[data-session="${id}"] .viewer-name`).click();
  await expect(page.locator('#title')).toHaveText('Report');
  // A plain `../` link to a file outside the page's folder gets the outside page (never a
  // same-named file inside it), from an HTML page and from a markdown page.
  await page.locator('#outside').click();
  await expect(page.locator('body')).toContainText("Outside the viewer's folder");
  await expect(page.locator('body')).toContainText(join(root, 'outside.html'));
  await expect(page.locator('h1', { hasText: /outside$/i })).toHaveCount(0);
  await window.locator(`.pane[data-session="${id}"] .viewer-name`).click();
  await expect(page.locator('#title')).toHaveText('Report');
  await page.locator('#guide').click();
  await expect(page.locator('h1')).toHaveText('Guide');
  await page.locator('a', { hasText: 'the overview' }).click();
  await expect(page.locator('body')).toContainText("Outside the viewer's folder");
  await expect(page.locator('body')).toContainText(join(root, 'README.md'));
  await expect(page.locator('h1', { hasText: /overview/ })).toHaveCount(0);
});

test('keeps a page apart from Mindal; a file page runs its scripts only with --js', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  writeFiles(dir, {
    'page.html': [
      '<!doctype html><title>Page</title><p id="out">waiting</p>',
      '<script>document.body.dataset.inline = "ran";</script>',
      '<script type="module" src="app.js"></script>',
    ].join('\n'),
    // Its first line runs before the page's DOMContentLoaded (a module script is deferred).
    'app.js': 'document.body.dataset.module = "ran";\nconst answer = await fetch("data.json");\ndocument.getElementById("out").textContent = (await answer.json()).word;\n',
    'data.json': '{"word": "fetched"}',
  });

  await viewOpen(dataDir, id, join(dir, 'page.html'));
  await expectViewerShown(window, id, 'page.html');
  const page = viewerFrame(window, id);
  await expect(page.locator('#out')).toHaveText('waiting');
  // Loaded whole: the inline script and the module script's first line would have run by then.
  const plain = await frameOf(window, id);
  await plain.waitForLoadState('load');
  await expect.poll(() => plain.evaluate(() => document.readyState)).toBe('complete');
  expect(
    await plain.evaluate(() => [document.getElementById('out')?.textContent, document.body.dataset.inline ?? null, document.body.dataset.module ?? null]),
  ).toEqual(['waiting', null, null]);
  expect(await probe(plain)).toEqual({ mindal: 'undefined', require: 'undefined', parent: 'threw' });

  // With --js: another viewer (a new frame) whose inline and module scripts run.
  await viewOpen(dataDir, id, join(dir, 'page.html'), ['--js']);
  await expect.poll(async () => (await viewerState(window, id))?.sandbox).toBe('allow-popups allow-scripts');
  await expect(page.locator('#out')).toHaveText('fetched');
  await expect(page.locator('body')).toHaveAttribute('data-inline', 'ran');
  await expect(page.locator('body')).toHaveAttribute('data-module', 'ran');
  expect(await probe(await frameOf(window, id))).toEqual({ mindal: 'undefined', require: 'undefined', parent: 'threw' });
  await expect(window.locator(`.pane[data-session="${id}"] .viewer`)).toHaveCount(1);
});

test('shows a URL page from a local server with its same-origin module script', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  server = createServer((request, response) => {
    if (request.url === '/app.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end('document.getElementById("out").textContent = "module ran on " + location.origin;');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Dev server</title><p id="out">waiting</p><script type="module" src="/app.js"></script>');
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await viewOpen(dataDir, id, `${origin}/`);
  await expectViewerShown(window, id, `${origin}/`);
  expect((await viewerState(window, id))?.src).toBe(`${origin}/`);
  const page = viewerFrame(window, id);
  await expect(page.locator('#out')).toHaveText(`module ran on ${origin}`);
  expect(await probe(await frameOf(window, id))).toEqual({ mindal: 'undefined', require: 'undefined', parent: 'threw' });
  await expect(window.locator(`.pane[data-session="${id}"] .viewer-browser`)).toBeVisible();
  await screenshot(window, 'viewer-url');
});

test('covers only its pane in a split: the other pane takes typed text', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const first = await readySelectedSession(launched);
  const alone = (await terminalSize(window, first))!;
  const second = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'right', '--split-of', first]);
  await expect.poll(() => shownPanes(window)).toEqual([first, second.id]);
  // The left terminal has taken its pane's width.
  await expect.poll(async () => (await terminalSize(window, first))!.cols).toBeLessThan(alone.cols);
  const dir = folder();
  writeFiles(dir, { 'notes.md': '# Notes\n\nOver the left pane only.\n' });
  const size = await terminalSize(window, first);

  await viewOpen(dataDir, first, join(dir, 'notes.md'));
  await expectViewerShown(window, first, 'notes.md');
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Notes');
  const viewerBox = (await window.locator(`.pane[data-session="${first}"] .viewer`).boundingBox())!;
  const leftBox = (await window.locator(`.pane[data-session="${first}"]`).boundingBox())!;
  const rightBox = (await window.locator(`.pane[data-session="${second.id}"]`).boundingBox())!;
  expect(viewerBox.x).toBeGreaterThanOrEqual(leftBox.x);
  expect(viewerBox.x + viewerBox.width).toBeLessThanOrEqual(leftBox.x + leftBox.width + 0.5);
  expect(viewerBox.x + viewerBox.width).toBeLessThanOrEqual(rightBox.x + 0.5);
  expect(await terminalSize(window, first)).toEqual(size);

  await window.locator(`.pane[data-session="${second.id}"] .terminal-view`).click();
  await expect.poll(() => selectedSession(window)).toBe(second.id);
  await typeCommand(launched, 'echo typed-beside-the-viewer');
  await expectTerminalText(window, second.id, /typed-beside-the-viewer *\n[^\n]*typed-beside-the-viewer/);
  expect(await viewerState(window, first)).toMatchObject({ shown: true, label: 'notes.md' });
  await screenshot(window, 'viewer-split');
});

test('closes by its Close button and view close; a second open replaces it; a closed session takes it along', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  writeFiles(dir, { 'a.md': '# A\n', 'b.md': '# B\n' });

  await viewOpen(dataDir, id, join(dir, 'a.md'));
  await expectViewerShown(window, id, 'a.md');
  await window.locator(`.pane[data-session="${id}"] .viewer-close`).click();
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await expect.poll(() => listedViewer(dataDir, id)).toBeNull();
  // Without a viewer `view close` still succeeds.
  expect((await mindal(dataDir, ['view', 'close', id])).code).toBe(0);

  await viewOpen(dataDir, id, join(dir, 'a.md'));
  await expectViewerShown(window, id, 'a.md');
  const firstSrc = (await viewerState(window, id))!.src!;
  await viewOpen(dataDir, id, join(dir, 'b.md'));
  await expectViewerShown(window, id, 'b.md');
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('B');
  const secondSrc = (await viewerState(window, id))!.src!;
  expect(new URL(secondSrc).host).not.toBe(new URL(firstSrc).host);
  await expect(window.locator(`.pane[data-session="${id}"] .viewer`)).toHaveCount(1);
  expect(await listedViewer(dataDir, id)).toMatchObject({ kind: 'markdown', target: join(dir, 'b.md') });

  // A viewer opened on a session that is not shown waits for it, and never changes the selection.
  const other = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'other']);
  await viewOpen(dataDir, other.id, join(dir, 'a.md'));
  await expect.poll(() => listedViewer(dataDir, other.id)).toMatchObject({ target: join(dir, 'a.md') });
  // The window has taken the viewer (`session.viewer`) before the selection is read.
  await expect.poll(() => knownViewer(window, other.id)).toMatchObject({ kind: 'markdown', target: join(dir, 'a.md') });
  expect(await selectedSession(window)).toBe(id);
  expect(await viewerState(window, other.id)).toBeNull();
  await sessionRow(window, 'other').click();
  await expectViewerShown(window, other.id, 'a.md');
  await expect(viewerFrame(window, other.id).locator('h1')).toHaveText('A');
  expect(await viewerState(window, id)).toMatchObject({ shown: false, label: 'b.md' });

  // Closing the session takes its viewer along.
  expect((await mindal(dataDir, ['session', 'close', other.id])).code).toBe(0);
  await expect(window.locator(`.pane[data-session="${other.id}"]`)).toHaveCount(0);
  expect(await viewerState(window, other.id)).toBeNull();
  await expectViewerShown(window, id, 'b.md');
});

test('a reloaded window shows the viewer again', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  writeFiles(dir, { 'kept.md': '# Kept over a reload\n' });

  await viewOpen(dataDir, id, join(dir, 'kept.md'));
  await expectViewerShown(window, id, 'kept.md');
  await window.reload();
  await window.waitForLoadState('domcontentloaded');
  await expectViewerShown(window, id, 'kept.md');
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Kept over a reload');
  // The reloaded window gives the keyboard to the viewer, not to the terminal under it.
  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await expect.poll(() => terminalFocused(window, id)).toBe(false);
});

test('takes the keyboard where the terminal would; the app’s shortcuts work from its frame; Close Session closes it', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const other = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'other']);
  const dir = folder();
  writeFiles(dir, { 'keys.md': '# Keys\n\nA page with [a link](keys.md) to tab to.\n' });
  const size = (await terminalSize(window, id))!;

  // Opened over the focused terminal, the viewer takes the keyboard: typing reaches no terminal.
  await viewOpen(dataDir, id, join(dir, 'keys.md'));
  await expectViewerShown(window, id, 'keys.md');
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Keys');
  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await expect.poll(() => frameFocused(app)).toBe(true);
  await window.keyboard.type('zzfirst');
  // Tab through the page several times, then type.
  for (let n = 0; n < 6; n++) await window.keyboard.press('Tab');
  await window.keyboard.type('zztabbed');

  // Next Session from inside the frame selects the next session, as from the terminal.
  await sendKey(app, NEXT_SESSION);
  await expect.poll(() => selectedSession(window)).toBe(other.id);
  await expect.poll(() => terminalFocused(window, other.id)).toBe(true);

  // Back by a click on its row: the viewer takes the keyboard, not the covered terminal.
  await sessionRow(window, 'shell').click();
  await expect.poll(() => selectedSession(window)).toBe(id);
  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await window.keyboard.type('zzclicked');
  // And by Next Session pressed in the other session's terminal.
  await sendKey(app, NEXT_SESSION);
  await expect.poll(() => selectedSession(window)).toBe(other.id);
  await window.keyboard.press(mac ? 'Meta+Shift+BracketRight' : 'Control+Tab');
  await expect.poll(() => selectedSession(window)).toBe(id);
  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await window.keyboard.type('zznext');

  // The focused sidebar's arrow keys move past it, the sidebar keeping the keyboard.
  await workspaceGroup(window, 'default').locator('.workspace-row').click();
  await expect(window.locator('.sidebar-list')).toBeFocused();
  await window.keyboard.press('ArrowDown');
  await expect.poll(() => selectedSession(window)).toBe(id);
  await window.keyboard.press('ArrowDown');
  await expect.poll(() => selectedSession(window)).toBe(other.id);
  await window.keyboard.press('ArrowUp');
  await expect.poll(() => selectedSession(window)).toBe(id);
  await expect(window.locator('.sidebar-list')).toBeFocused();

  // Close Session sent while the frame has the focus closes the viewer, not the session; the
  // terminal takes the keyboard and typed text.
  await window.keyboard.press('Escape'); // the sidebar gives the keyboard to the pane: the viewer
  await expect.poll(() => frameFocused(app)).toBe(true);
  await sendKey(app, CLOSE_SESSION);
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await expect.poll(() => terminalFocused(window, id)).toBe(true);
  expect((await mindalJson<Session[]>(dataDir, ['session', 'list'])).map((s) => s.id)).toContain(id);
  // Text typed into the terminal reaches it in order: once this echo shows, any `zz` typed above
  // while the viewer had the keyboard would show before it.
  await typeCommand(launched, 'echo typed-after-close');
  await expectTerminalText(window, id, /typed-after-close *\n[^\n]*typed-after-close/);
  expect(await terminalText(window, id)).not.toMatch(/zz/);
  expect(await terminalSize(window, id)).toEqual(size);

  // The strip's Close button gives the terminal the keyboard too.
  await viewOpen(dataDir, id, join(dir, 'keys.md'));
  await expectViewerShown(window, id, 'keys.md');
  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await window.locator(`.pane[data-session="${id}"] .viewer-close`).click();
  await expect.poll(() => viewerState(window, id)).toBeNull();
  await expect.poll(() => terminalFocused(window, id)).toBe(true);
  await typeCommand(launched, 'echo typed-after-button');
  await expectTerminalText(window, id, /typed-after-button *\n[^\n]*typed-after-button/);
});

test('web links and Open in Browser go to the default browser; a local target="_blank" link opens in the viewer', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  await recordExternalOpens(app);
  const dir = folder();
  writeFiles(dir, {
    'links.md': '# Links\n\nA [web link](https://example.com/from-markdown).\n',
    'report.html': [
      '<!doctype html><title>Report</title><h1 id="title">Report</h1>',
      '<p><a id="web-blank" target="_blank" href="https://example.com/blank">A web page in a new tab</a></p>',
      '<p><a id="local-blank" target="_blank" href="details.html">Details in a new tab</a></p>',
    ].join('\n'),
    'details.html': '<!doctype html><title>Details</title><h1>The details</h1>',
  });

  // A markdown page's web link: the browser, and the viewer stays.
  await viewOpen(dataDir, id, join(dir, 'links.md'));
  await expectViewerShown(window, id, 'links.md');
  const page = viewerFrame(window, id);
  await page.locator('a', { hasText: 'web link' }).click();
  await expect.poll(() => externalOpens(app)).toEqual(['https://example.com/from-markdown']);
  await expect(page.locator('h1')).toHaveText('Links');

  // An HTML page: a `target="_blank"` web link goes to the browser; a local one opens in the viewer.
  await viewOpen(dataDir, id, join(dir, 'report.html'));
  await expectViewerShown(window, id, 'report.html');
  await expect(page.locator('#title')).toHaveText('Report');
  await page.locator('#web-blank').click();
  await expect.poll(() => externalOpens(app)).toEqual(['https://example.com/from-markdown', 'https://example.com/blank']);
  await expect(page.locator('#title')).toHaveText('Report');
  await page.locator('#local-blank').click();
  await expect(page.locator('h1')).toHaveText('The details');
  expect(await externalOpens(app)).toHaveLength(2);

  // Open in Browser: the page the viewer shows, by its own file address.
  const browser = window.locator(`.pane[data-session="${id}"] .viewer-browser`);
  await expect(browser).toBeVisible();
  await browser.click();
  await expect.poll(async () => (await externalOpens(app))[2]).toBe(pathToFileURL(join(dir, 'details.html')).href);
  await window.locator(`.pane[data-session="${id}"] .viewer-name`).click();
  await expect(page.locator('#title')).toHaveText('Report');
  await browser.click();
  await expect.poll(async () => (await externalOpens(app))[3]).toBe(pathToFileURL(join(dir, 'report.html')).href);
  await screenshot(window, 'viewer-html-strip');
});

test('a page’s own navigation or popup opens nothing, even right after a click elsewhere; one click on a web link right after the other pane’s terminal does', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const first = await readySelectedSession(launched);
  const second = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'right', '--split-of', first]);
  await expect.poll(() => shownPanes(window)).toEqual([first, second.id]);
  await expectTerminalText(window, second.id, PROMPT_AT_END_WRAPPED);
  await recordExternalOpens(app);
  const dir = folder();
  writeFiles(dir, {
    // Tries to leave for the web on its own, over and over, and to open a popup.
    'restless.html': [
      '<!doctype html><title>Restless</title><h1>Restless</h1>',
      '<script>setInterval(() => { location.href = "https://example.com/by-script"; }, 100);',
      'setInterval(() => window.open("https://example.com/popup-by-script"), 100);</script>',
    ].join('\n'),
    'calm.html': '<!doctype html><title>Calm</title><h1>Calm</h1><p><a id="web" href="https://example.com/clicked">A web link</a></p>',
    // Only navigates: a popup's opener is not known in main (see the plan's decisions).
    'wandering.html': [
      '<!doctype html><title>Wandering</title><h1>Wandering</h1>',
      '<script>setInterval(() => { location.href = "https://example.com/by-script"; }, 100);</script>',
    ].join('\n'),
    'quiet.md': '# Quiet\n\nNothing to click here.\n',
  });

  // The right pane's terminal has the keyboard (a click there never counts for a viewer).
  await window.locator(`.pane[data-session="${second.id}"] .terminal-view`).click();
  await expect.poll(() => selectedSession(window)).toBe(second.id);
  await countNavigations(app, 'https://example.com/by-script');
  await viewOpen(dataDir, first, join(dir, 'restless.html'), ['--js']);
  await expectViewerShown(window, first, 'restless.html');
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Restless');
  // The page has tried to leave several times.
  await expect.poll(() => navigations(app)).toBeGreaterThanOrEqual(3);
  // Typing into the other pane's terminal never lets the page's redirect through: the page tries
  // several more times right after the keys.
  await typeCommand(launched, 'echo typed-beside-a-restless-page');
  const typed = await navigations(app);
  await expectTerminalText(window, second.id, /typed-beside-a-restless-page *\n[^\n]*typed-beside-a-restless-page/);
  await expect.poll(() => navigations(app)).toBeGreaterThanOrEqual(typed + 3);
  expect(await externalOpens(app)).toEqual([]);
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Restless');
  expect(await selectedSession(window)).toBe(second.id);
  // Clicks elsewhere count only for where they went: the other pane's terminal, the sidebar, and
  // another viewer's page. The page tries several more times right after each (its navigations
  // counted; its popups are refused too, only not counted).
  const clicks = [
    () => window.locator(`.pane[data-session="${second.id}"] .terminal-view`).click(),
    () => sessionRow(window, 'right').click(),
  ];
  for (const click of clicks) {
    const before = await navigations(app);
    await click();
    await expect.poll(() => navigations(app)).toBeGreaterThanOrEqual(before + 3);
  }
  expect(await externalOpens(app)).toEqual([]);
  await viewOpen(dataDir, first, join(dir, 'wandering.html'), ['--js']);
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Wandering');
  await viewOpen(dataDir, second.id, join(dir, 'quiet.md'));
  await expect(viewerFrame(window, second.id).locator('h1')).toHaveText('Quiet');
  const beforeViewerClick = await navigations(app);
  await viewerFrame(window, second.id).locator('p').click();
  await expect.poll(() => navigations(app)).toBeGreaterThanOrEqual(beforeViewerClick + 3);
  expect(await externalOpens(app)).toEqual([]);
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Wandering');
  expect((await mindal(dataDir, ['view', 'close', second.id])).code).toBe(0);
  await expect.poll(() => viewerState(window, second.id)).toBeNull();

  // A calm page: the user clicks the other pane's terminal, then once on a web link in the viewer.
  await viewOpen(dataDir, first, join(dir, 'calm.html'));
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Calm');
  await window.locator(`.pane[data-session="${second.id}"] .terminal-view`).click();
  await viewerFrame(window, first).locator('#web').click();
  await expect.poll(() => externalOpens(app)).toEqual(['https://example.com/clicked']);
  // The click in the viewer selected its session, as a click in its terminal does.
  await expect.poll(() => selectedSession(window)).toBe(first);
});

test('a click from one viewer’s page into another’s in a split selects that pane; Close Session closes that viewer', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const first = await readySelectedSession(launched);
  const second = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'right', '--split-of', first]);
  await expect.poll(() => shownPanes(window)).toEqual([first, second.id]);
  await expectTerminalText(window, second.id, PROMPT_AT_END_WRAPPED);
  const dir = folder();
  writeFiles(dir, { 'left.md': '# Left\n\nThe left page.\n', 'right.md': '# Right\n\nThe right page.\n' });
  await viewOpen(dataDir, first, join(dir, 'left.md'));
  await viewOpen(dataDir, second.id, join(dir, 'right.md'));
  await expect(viewerFrame(window, first).locator('h1')).toHaveText('Left');
  await expect(viewerFrame(window, second.id).locator('h1')).toHaveText('Right');

  // Into the left page: its session is selected and its frame has the keyboard.
  await viewerFrame(window, first).locator('p').click();
  await expect.poll(() => frameFocused(app)).toBe(true);
  await expect.poll(() => selectedSession(window)).toBe(first);
  // Straight into the right page: the app's page sees no blur, yet the right pane is selected.
  await viewerFrame(window, second.id).locator('p').click();
  await expect.poll(() => selectedSession(window)).toBe(second.id);
  await expect.poll(async () => (await viewerState(window, second.id))?.focused).toBe(true);
  // Close Session from the right page closes the right viewer, not the left one.
  await sendKey(app, CLOSE_SESSION);
  await expect.poll(() => viewerState(window, second.id)).toBeNull();
  expect(await viewerState(window, first)).toMatchObject({ shown: true, label: 'left.md' });
  await expect.poll(() => terminalFocused(window, second.id)).toBe(true);
  // And back into the left page from the right pane's terminal.
  await viewerFrame(window, first).locator('p').click();
  await expect.poll(() => selectedSession(window)).toBe(first);
});

test('a new terminal theme redraws a markdown page where it is: a linked page stays, the viewer is not reloaded', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  writeFiles(dir, { 'start.md': '# Start\n\nSee [the other page](other.md).\n', 'other.md': '# Other\n' });
  await viewOpen(dataDir, id, join(dir, 'start.md'));
  await expectViewerShown(window, id, 'start.md');
  const page = viewerFrame(window, id);
  await page.locator('a', { hasText: 'the other page' }).click();
  await expect(page.locator('h1')).toHaveText('Other');
  const revision = (await knownViewer(window, id))!.revision;
  const background = () => page.locator('html').evaluate((html) => getComputedStyle(html).backgroundColor);
  const dark = await background();
  expect(dark).toBe(rgb((await terminalLook(window, id))!.background));

  expect((await mindal(dataDir, ['settings', 'set', 'terminal.theme', 'light'])).code).toBe(0);
  // Drawn in the new theme's colours.
  await expect.poll(background, { timeout: 5000 }).not.toBe(dark);
  const light = await background();
  await expect.poll(async () => rgb((await terminalLook(window, id))!.background)).toBe(light);
  // Still the linked page, and the viewer kept its revision.
  await expect(page.locator('h1')).toHaveText('Other');
  expect((await knownViewer(window, id))!.revision).toBe(revision);
});

test('follows its file: a rewrite and a rename over it update it; after a link, a change brings the opened file back', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  writeFiles(dir, { 'live.md': '# First\n\nSee [the other page](other.md).\n', 'other.md': '# Other\n' });

  await viewOpen(dataDir, id, join(dir, 'live.md'));
  await expectViewerShown(window, id, 'live.md');
  const page = viewerFrame(window, id);
  await expect(page.locator('h1')).toHaveText('First');
  // A rewrite in place.
  writeFileSync(join(dir, 'live.md'), '# Second\n\nSee [the other page](other.md).\n');
  await expect(page.locator('h1')).toHaveText('Second', { timeout: 5000 });
  // A temp file renamed over it, as editors and agents write.
  writeFileSync(join(dir, 'live.md.tmp'), '# Third\n\nSee [the other page](other.md).\n');
  renameSync(join(dir, 'live.md.tmp'), join(dir, 'live.md'));
  await expect(page.locator('h1')).toHaveText('Third', { timeout: 5000 });
  // After a link to another page, a change of the opened file brings it back.
  await page.locator('a', { hasText: 'the other page' }).click();
  await expect(page.locator('h1')).toHaveText('Other');
  const revision = (await knownViewer(window, id))!.revision;
  replaceFile(join(dir, 'other.md'), '# Other, changed\n');
  replaceFile(join(dir, 'live.md'), '# Fourth\n\nSee [the other page](other.md).\n');
  await expect(page.locator('h1')).toHaveText('Fourth', { timeout: 5000 });
  // One more change of the opened file: by the time it shows, the watchers have polled past the
  // linked page's change, which bumped no revision (each change of the opened file bumps one).
  replaceFile(join(dir, 'live.md'), '# Fifth\n\nSee [the other page](other.md).\n');
  await expect(page.locator('h1')).toHaveText('Fifth', { timeout: 5000 });
  expect((await knownViewer(window, id))!.revision).toBe(revision + 2);
  // And a click on the strip's name.
  await page.locator('a', { hasText: 'the other page' }).click();
  await expect(page.locator('h1')).toHaveText('Other, changed');
  await window.locator(`.pane[data-session="${id}"] .viewer-name`).click();
  await expect(page.locator('h1')).toHaveText('Fifth');
  await expect(window.locator(`.pane[data-session="${id}"] .viewer`)).toHaveCount(1);
});

test('a URL nothing listens on, one that refuses to be framed, or one redirected to another origin shows Mindal’s error in the viewer', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;

  await viewOpen(dataDir, id, url);
  await expect.poll(async () => (await viewerState(window, id))?.failure ?? null).toMatch(/ERR_CONNECTION_REFUSED/);
  const failure = (await viewerState(window, id))!.failure!;
  expect(failure).toContain(url);
  // The strip stays, with Open in Browser.
  await expect(window.locator(`.pane[data-session="${id}"] .viewer-name`)).toHaveText(url);
  await expect(window.locator(`.pane[data-session="${id}"] .viewer-browser`)).toBeVisible();
  await screenshot(window, 'viewer-url-failed');

  // Once a server answers, `view open` with the same URL loads it and the panel goes away.
  server = createServer((request, response) => {
    if (request.url === '/denied') {
      response.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' });
      response.end('<!doctype html><title>Denied</title><h1>Not in a frame</h1>');
      return;
    }
    // A redirect on the same origin, then one to another origin (another host name for it).
    if (request.url === '/hop' || request.url === '/moved') {
      response.writeHead(302, { location: request.url === '/hop' ? '/moved' : `http://localhost:${port}/landed` });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Up</title><h1>Up now</h1>');
  });
  await new Promise<void>((resolve) => server!.listen(port, '127.0.0.1', resolve));
  await viewOpen(dataDir, id, url);
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Up now');
  expect((await viewerState(window, id))?.failure).toBeNull();

  // A page that refuses to be framed.
  await viewOpen(dataDir, id, `${url}denied`);
  await expect.poll(async () => (await viewerState(window, id))?.failure ?? null).toMatch(/ERR_BLOCKED_BY_RESPONSE/);

  // A page redirected to another origin, which the viewer does not follow (Chromium reports no
  // failed load for it): the error names the URL that redirected and where to.
  await viewOpen(dataDir, id, `${url}hop`);
  await expect
    .poll(async () => (await viewerState(window, id))?.failure ?? null)
    .toBe(`Could not show ${url}movedRedirected to http://localhost:${port}/landed, which the viewer does not follow.`);
  await expect(window.locator(`.pane[data-session="${id}"] .viewer-browser`)).toBeVisible();
});

test('the shown session is marked seen when the window comes back to the front while its viewer has the keyboard', async () => {
  test.skip(hiddenWindows, NEEDS_REAL_WINDOWS);
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const agent = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'agent']);
  await expect(sessionRow(window, 'agent')).toBeVisible();
  await sessionRow(window, 'shell').click();
  expect(await selectedSession(window)).toBe(shell);
  const settings = await mindal(dataDir, ['settings', 'set', 'notifications.statuses', 'blocked']);
  expect(settings.code, settings.stderr).toBe(0);
  // The page's focus as the system gives it: Playwright otherwise keeps the page focused always.
  const cdp = await window.context().newCDPSession(window);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows()[0]!;
    (globalThis as unknown as { mindalTestMain: Electron.BrowserWindow }).mindalTestMain = main;
    if (process.platform === 'darwin') electronApp.focus({ steal: true });
    main.focus();
  });
  const mainFocused = () => app.evaluate(() => (globalThis as unknown as { mindalTestMain: Electron.BrowserWindow }).mindalTestMain.isFocused());
  await expect.poll(mainFocused).toBe(true);
  // The page hears of the focus after the window does (X11).
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
  const dir = folder();
  writeFiles(dir, { 'page.md': '# Page\n' });
  await viewOpen(dataDir, shell, join(dir, 'page.md'));
  await expect(viewerFrame(window, shell).locator('h1')).toHaveText('Page');
  await expect.poll(() => frameFocused(app)).toBe(true);
  const status = (name: string) => sessionRow(window, name).locator('.status');
  const notified = () =>
    app.evaluate(() => ((globalThis as { mindalTestNotifications?: Array<{ session: string }> }).mindalTestNotifications ?? []).map((n) => n.session));

  // Another window takes the focus: the shown session's blocked stays, and raises a notification.
  await app.evaluate(({ BrowserWindow }) => {
    const other = new BrowserWindow({ width: 300, height: 200, show: true });
    (globalThis as unknown as { mindalTestOther: Electron.BrowserWindow }).mindalTestOther = other;
    other.focus();
  });
  await expect.poll(mainFocused).toBe(false);
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(false);
  let result = await mindal(dataDir, ['status', 'set', shell, 'blocked']);
  expect(result.code, result.stderr).toBe(0);
  await expect.poll(notified).toEqual([shell]);
  await expect(status('shell')).toHaveAttribute('data-state', 'blocked');

  // The window comes back to the front, the viewer's frame still holding the keyboard: the user
  // sees the session, so its blocked is reset.
  await app.evaluate(() => {
    const scope = globalThis as unknown as { mindalTestOther: Electron.BrowserWindow; mindalTestMain: Electron.BrowserWindow };
    scope.mindalTestOther.destroy();
    scope.mindalTestMain.focus();
  });
  await expect.poll(mainFocused).toBe(true);
  await expect.poll(() => frameFocused(app)).toBe(true);
  await expect(status('shell')).toHaveAttribute('data-state', 'idle');
  // And main knows the user looks at it: its blocked raises nothing, another session's does.
  for (const [session, state] of [[shell, 'working'], [agent.id, 'working'], [shell, 'blocked'], [agent.id, 'blocked']] as const) {
    result = await mindal(dataDir, ['status', 'set', session, state]);
    expect(result.code, result.stderr).toBe(0);
  }
  await expect.poll(notified).toEqual([shell, agent.id]);
});

test('copies the text selected in the viewer', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = folder();
  writeFiles(dir, { 'copy.md': '# Copy\n\nSelect-this-sentence for the clipboard.\n' });
  const saved = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await app.evaluate(({ clipboard }) => clipboard.writeText('before'));
    await viewOpen(dataDir, id, join(dir, 'copy.md'));
    await expectViewerShown(window, id, 'copy.md');
    await expect(viewerFrame(window, id).locator('p')).toHaveText('Select-this-sentence for the clipboard.');
    await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
    const frame = await frameOf(window, id);
    await frame.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('p')!);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    // Copy as the menu's role does it (`webContents.copy()`: the focused frame's selection); off
    // macOS by its key, which the frame's key handling leaves to the menu.
    if (mac) await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.copy());
    else await sendKey(app, { keyCode: 'C', modifiers: ['control', 'shift'] });
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Select-this-sentence for the clipboard.');
    expect(await viewerState(window, id)).not.toBeNull();
  } finally {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  }
});

/** A long page: a heading over 200 paragraphs, as markdown or HTML. */
function longPage(kind: 'md' | 'html', title: string): string {
  const paragraphs = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} of a long report.`);
  if (kind === 'md') return [`# ${title}`, ...paragraphs].join('\n\n') + '\n';
  return `<!doctype html><title>${title}</title><h1>${title}</h1>` + paragraphs.map((p) => `<p>${p}</p>`).join('\n');
}

/** The scroll position of a session's viewer page (read by Playwright, which runs in a frame without scripts too). */
async function scrollOf(page: Page, session: string): Promise<number> {
  return (await frameOf(page, session)).evaluate(() => window.scrollY);
}

test('keeps the scroll position when its file changes: markdown rewritten, HTML renamed over, with and without --js', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const id = await readySelectedSession(launched);
  const dir = join(folder(), 'my notes ü');
  mkdirSync(dir, { recursive: true });
  const cases = [
    { name: 'long report ü.md', kind: 'md' as const, js: [] as string[], rename: false },
    { name: 'long page é ü.html', kind: 'html' as const, js: [] as string[], rename: true },
    { name: 'long page é ü.html', kind: 'html' as const, js: ['--js'], rename: true },
  ];
  for (const { name, kind, js, rename } of cases) {
    writeFiles(dir, { [name]: longPage(kind, 'First') });
    await viewOpen(dataDir, id, join(dir, name), js);
    await expectViewerShown(window, id, name);
    await expect.poll(async () => (await viewerState(window, id))?.sandbox).toBe(js.length > 0 ? 'allow-popups allow-scripts' : 'allow-popups');
    const page = viewerFrame(window, id);
    await expect(page.locator('h1')).toHaveText('First');
    // Scrolled down by the wheel, as the user scrolls.
    const box = (await window.locator(`.pane[data-session="${id}"] .viewer-frame`).boundingBox())!;
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await window.mouse.wheel(0, 1500);
    await expect.poll(() => scrollOf(window, id)).toBeGreaterThan(1000);
    const before = await scrollOf(window, id);
    const src = (await viewerState(window, id))!.src!;
    // The agent rewrites the file, in place or by a temp file renamed over it.
    if (rename) {
      writeFileSync(join(dir, `${name}.tmp`), longPage(kind, 'Second'));
      renameSync(join(dir, `${name}.tmp`), join(dir, name));
    } else {
      writeFileSync(join(dir, name), longPage(kind, 'Second'));
    }
    await expect(page.locator('h1')).toHaveText('Second', { timeout: 5000 });
    // Main reloaded the frame (the window never set a new `src`), and the page is back where it was.
    await expect.poll(() => scrollOf(window, id)).toBeGreaterThan(before - 5);
    expect(await scrollOf(window, id)).toBeLessThan(before + 5);
    expect((await viewerState(window, id))?.src).toBe(src);
    expect(src).not.toContain('?r=');
  }
  await screenshot(window, 'viewer-scroll-kept');
});

test('a viewer opened while another window has the focus has the keyboard once the window comes back', async () => {
  test.skip(hiddenWindows, NEEDS_REAL_WINDOWS);
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  // The page's focus as the system gives it: Playwright otherwise keeps the page focused always.
  const cdp = await window.context().newCDPSession(window);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const scope = globalThis as unknown as { mindalTestOther: Electron.BrowserWindow; mindalTestMain: Electron.BrowserWindow };
    scope.mindalTestMain = BrowserWindow.getAllWindows()[0]!;
    if (process.platform === 'darwin') electronApp.focus({ steal: true });
    scope.mindalTestOther = new BrowserWindow({ width: 300, height: 200, show: true });
    scope.mindalTestOther.focus();
  });
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(false);
  const dir = folder();
  writeFiles(dir, { 'page.md': '# Page\n' });
  await viewOpen(dataDir, shell, join(dir, 'page.md'));
  await expect(viewerFrame(window, shell).locator('h1')).toHaveText('Page');
  await app.evaluate(() => {
    const scope = globalThis as unknown as { mindalTestOther: Electron.BrowserWindow; mindalTestMain: Electron.BrowserWindow };
    scope.mindalTestOther.destroy();
    scope.mindalTestMain.focus();
  });
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
  await expect
    .poll(() =>
      app.evaluate(() => {
        const frame = (globalThis as unknown as { mindalTestMain: Electron.BrowserWindow }).mindalTestMain.webContents.focusedFrame;
        return frame !== null && frame.parent !== null;
      }),
    )
    .toBe(true);
});

test('a viewer keeps the keyboard when the window gets the focus while its page loads', async () => {
  test.skip(hiddenWindows, NEEDS_REAL_WINDOWS);
  launched = await launchApp();
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);
  const cdp = await window.context().newCDPSession(window);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const dir = folder();
  writeFiles(dir, { 'page.md': '# Page\n' });
  type Scope = { mindalTestOther: Electron.BrowserWindow; mindalTestMain: Electron.BrowserWindow };
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const scope = globalThis as unknown as Scope;
    scope.mindalTestMain = BrowserWindow.getAllWindows()[0]!;
    if (process.platform === 'darwin') electronApp.focus({ steal: true });
    scope.mindalTestOther = new BrowserWindow({ width: 300, height: 200, show: true });
  });
  // The moment that loses the keyboard is a few ms wide, around the page's arrival in its frame:
  // the window is brought to the front at different times after it.
  const lost: number[] = [];
  for (const delay of [1, 2, 3, 4, 6, 8, 12]) {
    await app.evaluate(({ app: electronApp }, ms) => {
      const { mindalTestMain: main, mindalTestOther: other } = globalThis as unknown as Scope;
      // Another app may have come to the front meanwhile (macOS): its windows keep the focus then.
      if (process.platform === 'darwin') electronApp.focus({ steal: true });
      other.focus();
      const arrived = (_event: unknown, url: string) => {
        if (!url.startsWith('mindal-view:')) return;
        main.webContents.off('did-frame-navigate', arrived);
        setTimeout(() => main.focus(), ms);
      };
      main.webContents.on('did-frame-navigate', arrived);
    }, delay);
    await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(false);
    await viewOpen(launched.dataDir, shell, join(dir, 'page.md'));
    await expect(viewerFrame(window, shell).locator('h1')).toHaveText('Page');
    await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
    // Settled: the checks take 0.75 s after the load or the window's focus.
    await window.waitForTimeout(900);
    const held = await app.evaluate(() => {
      const frame = (globalThis as unknown as Scope).mindalTestMain.webContents.focusedFrame;
      return frame !== null && frame.parent !== null;
    });
    if (!held) lost.push(delay);
    expect((await mindal(launched.dataDir, ['view', 'close', shell])).code).toBe(0);
    await expect.poll(() => viewerState(window, shell)).toBeNull();
  }
  expect(lost).toEqual([]);
});

/**
 * The app with scrollbars that take room, as they always do on Linux and Windows: over them
 * Chromium does not bring back the position of a page that was taken out of layout, as it does
 * with macOS's overlay scrollbars.
 */
function launchWithScrollbars(): Promise<LaunchedApp> {
  return launchApp({ args: mac ? ['-AppleShowScrollBars', 'Always'] : [] });
}

/**
 * A shown viewer page's scroll position once the window has drawn ten more frames: a page that jumps
 * late has jumped. The app page counts them: a page without scripts runs no frame callbacks.
 */
async function scrollAfterFrames(window: Page, session: string): Promise<number> {
  const frame = await frameOf(window, session);
  await expect.poll(() => frame.evaluate(() => document.documentElement.getClientRects().length)).toBeGreaterThan(0);
  await window.evaluate(async () => {
    for (let left = 10; left > 0; left--) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  return scrollOf(window, session);
}

/** Turns the wheel over a session's viewer; the position once the page has come to rest (Linux and Windows glide there). */
async function wheelDown(window: Page, session: string, by: number): Promise<number> {
  const box = (await window.locator(`.pane[data-session="${session}"] .viewer-frame`).boundingBox())!;
  await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  let last = await scrollOf(window, session);
  await window.mouse.wheel(0, by);
  await expect.poll(() => scrollOf(window, session)).not.toBe(last);
  await expect
    .poll(async () => {
      const before = last;
      last = await scrollAfterFrames(window, session);
      return last === before;
    })
    .toBe(true);
  return last;
}

/** Selects the session called `name` by a click on its row, and waits until `session`'s viewer is shown or hidden by it. */
async function switchTo(window: Page, name: string, session: string, shown: boolean): Promise<void> {
  await sessionRow(window, name).click();
  await expect.poll(async () => (await viewerState(window, session))?.shown).toBe(shown);
}

/** The selected session, renamed `reader`, and a second one `other` in its workspace. */
async function readerAndOther(app: LaunchedApp): Promise<{ id: string; workspace: string }> {
  const id = await readySelectedSession(app);
  const { workspace } = (await mindalJson<Session[]>(app.dataDir, ['session', 'list'])).find((s) => s.id === id)!;
  expect((await mindal(app.dataDir, ['session', 'rename', id, 'reader'])).code).toBe(0);
  expect((await mindal(app.dataDir, ['session', 'new', '--name', 'other', '--workspace', workspace])).code).toBe(0);
  await expect(sessionRow(app.window, 'reader')).toBeVisible();
  await expect(sessionRow(app.window, 'other')).toBeVisible();
  return { id, workspace };
}

test('a page is where the reader left it after another session was selected: markdown, HTML with and without --js, a URL', async () => {
  launched = await launchWithScrollbars();
  const { window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  writeFiles(dir, { 'long.md': longPage('md', 'Markdown'), 'long.html': longPage('html', 'HTML') });
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(longPage('html', 'Served'));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const cases = [
    { page: 'markdown', open: [join(dir, 'long.md')], title: 'Markdown' },
    { page: 'HTML', open: [join(dir, 'long.html')], title: 'HTML' },
    { page: 'HTML --js', open: [join(dir, 'long.html'), '--js'], title: 'HTML' },
    { page: 'URL', open: [`http://127.0.0.1:${(server.address() as AddressInfo).port}/`], title: 'Served' },
  ];
  const left: Record<string, number> = {};
  const found: Record<string, number> = {};
  for (const { page, open, title } of cases) {
    const [target, ...more] = open;
    await viewOpen(dataDir, id, target!, more);
    await expect.poll(async () => (await viewerState(window, id))?.sandbox.includes('allow-scripts')).toBe(page === 'HTML --js' || page === 'URL');
    await expect(viewerFrame(window, id).locator('h1')).toHaveText(title);

    left[page] = await wheelDown(window, id, 1500);
    expect(left[page]).toBeGreaterThan(1000);
    await switchTo(window, 'other', id, false);
    await switchTo(window, 'reader', id, true);
    found[page] = await scrollAfterFrames(window, id);
    if (page === 'markdown') await screenshot(window, 'viewer-place-kept');

    // There and back at once, from a place of its own.
    const quick = `${page}, quick switch`;
    left[quick] = await wheelDown(window, id, 700);
    await sessionRow(window, 'other').click();
    await switchTo(window, 'reader', id, true);
    found[quick] = await scrollAfterFrames(window, id);

    expect((await mindal(dataDir, ['view', 'close', id])).code).toBe(0);
    await expect.poll(() => viewerState(window, id)).toBeNull();
  }
  // All the pages together: a failure names every one that has moved.
  expect(found).toEqual(left);
});

test('a page at its very end in a pane of a split is at its end after another session was selected', async () => {
  launched = await launchWithScrollbars();
  const { window, dataDir } = launched;
  const { id, workspace } = await readerAndOther(launched);
  // On the right: the pane on the left is hidden before it, which would widen it.
  const right = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', workspace, '--name', 'right', '--split-of', id]);
  await expect.poll(() => shownPanes(window)).toEqual([id, right.id]);
  // The bar's row is there only while the pane is shown, and the paragraphs wrap at the pane's
  // width: a hidden page of another height or width would end elsewhere.
  expect((await mindal(dataDir, ['bar', 'set', right.id, '--items', JSON.stringify([{ type: 'text', text: 'a bar' }])])).code).toBe(0);
  await expect.poll(() => barText(window, right.id)).toBe('a bar');
  const dir = folder();
  const paragraph = 'A paragraph long enough to take several lines in a pane that has half of the window. '.repeat(4);
  writeFiles(dir, { 'report.md': ['# Report', ...Array.from({ length: 60 }, (_, i) => `${i}. ${paragraph}`)].join('\n\n') });
  await viewOpen(dataDir, right.id, join(dir, 'report.md'));
  await expect(viewerFrame(window, right.id).locator('h1')).toHaveText('Report');

  const atEnd = await wheelDown(window, right.id, 100_000);
  const below = async (): Promise<number> =>
    (await frameOf(window, right.id)).evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY);
  expect(Math.abs(await below())).toBeLessThanOrEqual(1);
  await switchTo(window, 'other', right.id, false);
  await switchTo(window, 'right', right.id, true);
  await expect.poll(() => shownPanes(window)).toEqual([id, right.id]);
  expect(await scrollAfterFrames(window, right.id)).toBe(atEnd);
  expect(Math.abs(await below())).toBeLessThanOrEqual(1);
});

test('a markdown file rewritten while its session is hidden shows its new text at the reader’s place', async () => {
  launched = await launchWithScrollbars();
  const { window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  const file = join(dir, 'report.md');
  writeFileSync(file, longPage('md', 'First'));
  await viewOpen(dataDir, id, file);
  const heading = viewerFrame(window, id).locator('h1');
  await expect(heading).toHaveText('First');
  const left = await wheelDown(window, id, 1500);
  expect(left).toBeGreaterThan(1000);

  await switchTo(window, 'other', id, false);
  replaceFile(file, longPage('md', 'Second'));
  await expect(heading).toHaveText('Second');
  await switchTo(window, 'reader', id, true);
  await expect(heading).toHaveText('Second');
  // The place is set after the reload: it may come a moment after the text.
  await expect.poll(() => scrollAfterFrames(window, id)).toBe(left);
});

test('a text file opened over a hidden page is out of layout until its session is shown', async () => {
  launched = await launchWithScrollbars();
  const { window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  writeFiles(dir, { 'long.md': longPage('md', 'Long'), 'main.ts': 'const first = 1;\n' });
  await viewOpen(dataDir, id, join(dir, 'long.md'));
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Long');
  const laidOut = async (): Promise<boolean> => (await frameOf(window, id)).evaluate(() => document.documentElement.getClientRects().length > 0);
  await switchTo(window, 'other', id, false);
  expect(await laidOut()).toBe(true);

  await viewOpen(dataDir, id, join(dir, 'main.ts'));
  await expect.poll(async () => (await viewerState(window, id))?.label).toBe('main.ts');
  await expect.poll(laidOut).toBe(false);
  const pane = (await window.locator('#terminal-area').boundingBox())!;
  await switchTo(window, 'reader', id, true);
  await expect(viewerFrame(window, id).locator('.row .code')).toHaveText('const first = 1;');
  expect((await window.locator(`.pane[data-session="${id}"] .viewer`).boundingBox())!.width).toBe(pane.width);
});

test('a click into a page leaves the keyboard to the session selected after it', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  writeFiles(dir, { 'long.md': longPage('md', 'Long') });
  await viewOpen(dataDir, id, join(dir, 'long.md'));
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Long');
  const switches = {
    row: () => sessionRow(window, 'other').click(),
    key: () => sendKey(app, NEXT_SESSION),
  };
  for (const [by, switchAway] of Object.entries(switches)) {
    await viewerFrame(window, id).locator('p').first().click();
    await expect.poll(() => frameFocused(app)).toBe(true);
    await switchAway();
    await expect.poll(async () => (await viewerState(window, id))?.shown).toBe(false);
    await expect.poll(() => frameFocused(app)).toBe(false);
    const other = (await selectedSession(window))!;
    await typeCommand(launched, `echo typed-after-${by}`);
    await expectTerminalText(window, other, new RegExp(`\\ntyped-after-${by}`));
    await switchTo(window, 'reader', id, true);
  }
});

/** A page with a field that it focuses when it has loaded, and again whenever a test sets `ask`; `lost` counts the times the page lost the keyboard, `keys` holds the keys it got. */
function askingPage(title: string): string {
  return `<!doctype html><title>${title}</title><h1>${title}</h1><input id="field"><script>
    var ask = false, lost = 0, keys = '';
    const field = document.getElementById('field');
    addEventListener('blur', () => lost++);
    addEventListener('keydown', (event) => (keys += event.key));
    addEventListener('load', () => field.focus());
    setInterval(() => { if (ask) { ask = false; field.focus(); } }, 20);
  </script>`;
}

test('a hidden page that asks for the focus leaves the keyboard where the user types', async () => {
  launched = await launchApp();
  const { app, window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  const file = join(dir, 'asking.html');
  writeFileSync(file, askingPage('First'));
  await viewOpen(dataDir, id, file, ['--js']);
  const page = viewerFrame(window, id);
  await expect(page.locator('h1')).toHaveText('First');
  await switchTo(window, 'other', id, false);
  const other = (await selectedSession(window))!;
  const hidden = (): Promise<Frame> => frameOf(window, id);
  const lost = async (): Promise<number> => (await hidden()).evaluate(() => (globalThis as unknown as { lost: number }).lost);
  /** The hidden page asks for the focus by its timer; done when it has had the keyboard and lost it. */
  const ask = async (): Promise<void> => {
    const before = await lost();
    await (await hidden()).evaluate(() => ((globalThis as unknown as { ask: boolean }).ask = true));
    await expect.poll(lost).toBeGreaterThan(before);
  };
  /** Shows the page and hides it again: once it has taken the keyboard it is out of layout and cannot ask. */
  const hideAgain = async (): Promise<void> => {
    await switchTo(window, 'reader', id, true);
    await switchTo(window, 'other', id, false);
    await expect.poll(async () => (await hidden()).evaluate(() => document.hasFocus())).toBe(false);
    await expect.poll(() => terminalFocused(window, other)).toBe(true);
  };
  const stolen = (): Promise<string> => page.locator('#field').inputValue();

  // From the terminal, by the page's timer and at its load after its file was rewritten.
  await expect.poll(() => terminalFocused(window, other)).toBe(true);
  await ask();
  await expect.poll(() => terminalFocused(window, other)).toBe(true);
  await typeCommand(launched, 'echo typed-over-a-timer');
  await expectTerminalText(window, other, /\ntyped-over-a-timer/);
  await hideAgain();
  replaceFile(file, askingPage('Second'));
  await expect(page.locator('h1')).toHaveText('Second');
  await expect.poll(lost).toBeGreaterThan(0);
  await expect.poll(() => terminalFocused(window, other)).toBe(true);
  await typeCommand(launched, 'echo typed-over-a-load');
  await expectTerminalText(window, other, /\ntyped-over-a-load/);
  expect(await selectedSession(window)).toBe(other);

  // From a text field of the window: the search.
  await hideAgain();
  await pressShortcut(window, 'Meta+Shift+F', 'Control+Shift+F');
  await window.keyboard.type('find ');
  await ask();
  await window.keyboard.type('me');
  await expect(window.locator('input:focus')).toHaveValue('find me');
  await window.keyboard.press('Escape');

  await hideAgain();
  // From a shown viewer's page, which the window hears nothing of: the next key shows it.
  writeFileSync(join(dir, 'form.html'), askingPage('Form'));
  await viewOpen(dataDir, other, join(dir, 'form.html'), ['--js']);
  // No click: main watches the focus closely for a second after a press, and here none came.
  await expect.poll(() => viewerFrame(window, other).locator('#field').evaluate((field) => document.hasFocus() && document.activeElement === field)).toBe(true);
  await window.keyboard.type('one ');
  await expect(viewerFrame(window, other).locator('#field')).toHaveValue('one ');
  const before = await lost();
  await (await hidden()).evaluate(() => ((globalThis as unknown as { ask: boolean }).ask = true));
  await expect.poll(async () => (await hidden()).evaluate(() => document.hasFocus())).toBe(true);
  await sendKey(app, { keyCode: 'Shift', modifiers: [] });
  await expect.poll(lost).toBeGreaterThan(before);
  // The page has the keys again; the caret in its field went with the focus (Chromium's own rule).
  await expect.poll(() => viewerFrame(window, other).locator('html').evaluate(() => document.hasFocus())).toBe(true);
  await window.keyboard.type('two');
  await expect.poll(async () => (await frameOf(window, other)).evaluate(() => (globalThis as unknown as { keys: string }).keys)).toBe('one two');
  expect(await selectedSession(window)).toBe(other);
  expect(await stolen()).toBe('');
});

test('a hidden page that asks for the focus again whenever it loses it has the keyboard once at most', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  const script = `var lost = 0;
    const field = document.getElementById('field');
    addEventListener('blur', () => { lost++; setTimeout(() => field.focus(), 0); });`;
  writeFiles(dir, { 'stubborn.html': `<!doctype html><title>Stubborn</title><h1>Stubborn</h1><input id="field"><script>${script}</script>` });
  await viewOpen(dataDir, id, join(dir, 'stubborn.html'), ['--js']);
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Stubborn');
  await expect.poll(async () => (await viewerState(window, id))?.focused).toBe(true);
  await viewerFrame(window, id).locator('#field').click();
  await switchTo(window, 'other', id, false);
  const other = (await selectedSession(window))!;
  const frame = await frameOf(window, id);
  const lost = (): Promise<number> => frame.evaluate(() => (globalThis as unknown as { lost: number }).lost);
  // By the switch, then by the window, which takes the keyboard back.
  await expect.poll(lost).toBe(2);
  await expect.poll(() => terminalFocused(window, other)).toBe(true);
  const text = 'every-key-of-this-long-line-arrives-in-the-terminal';
  await window.keyboard.type(`echo ${text}`, { delay: 20 });
  await window.keyboard.press('Enter');
  await expectTerminalText(window, other, new RegExp(`\\n${text}`));
  expect(await lost()).toBe(2);
  expect(await viewerFrame(window, id).locator('#field').inputValue()).toBe('');
});

test('a hidden page larger than the window by now does not scroll the window', async () => {
  launched = await launchWithScrollbars();
  const { app, window, dataDir } = launched;
  const { id } = await readerAndOther(launched);
  const dir = folder();
  writeFiles(dir, { 'long.html': longPage('html', 'Long') });
  await viewOpen(dataDir, id, join(dir, 'long.html'), ['--js']);
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Long');
  await switchTo(window, 'other', id, false);
  const other = (await selectedSession(window))!;
  const height = await window.evaluate(() => innerHeight);
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows()[0]!;
    main.setSize(main.getSize()[0]!, 450);
  });
  await expect.poll(() => window.evaluate(() => innerHeight)).toBeLessThan(height - 200);
  const places = async (): Promise<unknown> => [await window.locator('#titlebar').boundingBox(), await window.locator(`.pane[data-session="${other}"] .terminal-view`).boundingBox()];
  await scrollAfterFrames(window, id);
  const before = await places();
  await (await frameOf(window, id)).evaluate(() => document.querySelector('p:last-of-type')!.scrollIntoView());
  await expect.poll(() => scrollOf(window, id)).toBeGreaterThan(1000);
  // The app's page hears of the page's scroll from another process: frames later, it has.
  await scrollAfterFrames(window, id);
  expect(await places()).toEqual(before);
});

/** Serves a picture that it holds back after `hold`; `releaseFirst` sends the one held longest, `release` all, and holds no more. */
async function pictureServer(): Promise<{ url: string; hold(): void; releaseFirst(): void; release(): void; held(): number }> {
  const bytes = readFileSync(join(repoRoot, 'resources', 'icon.png'));
  let waiting: (() => void)[] | null = null;
  server = createServer((_request, response) => {
    const send = (): void => void response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(bytes);
    if (waiting) waiting.push(send);
    else send();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hold: () => (waiting = []),
    releaseFirst: () => waiting?.shift()?.(),
    release: () => {
      const held = waiting ?? [];
      waiting = null;
      for (const send of held) send();
    },
    held: () => waiting?.length ?? 0,
  };
}

/** The first paragraph in view of a session's viewer page and where its top is. */
async function topParagraph(window: Page, session: string): Promise<{ text: string; top: number }> {
  return (await frameOf(window, session)).evaluate(() => {
    const first = [...document.querySelectorAll('p')].find((p) => p.getBoundingClientRect().bottom > 0)!;
    return { text: first.textContent!, top: Math.round(first.getBoundingClientRect().top) };
  });
}

/** A long markdown page with two pictures under its heading. */
function pageWithPictures(title: string, url: string): string {
  return longPage('md', title).replace('\n\n', `\n\n![picture](${url}/${title}-1.png)\n\n![picture](${url}/${title}-2.png)\n\n`);
}

/** Whether a session's viewer page has loaded, with its pictures. */
async function pageLoaded(window: Page, session: string): Promise<boolean> {
  return (await frameOf(window, session)).evaluate(() => document.readyState === 'complete');
}

/** A page with pictures, scrolled to below them, then hidden; the reader's place in it. */
async function hiddenBelowPictures(app: LaunchedApp, url: string): Promise<{ id: string; file: string; left: number; paragraph: { text: string; top: number } }> {
  const { id } = await readerAndOther(app);
  const file = join(folder(), 'report.md');
  writeFileSync(file, pageWithPictures('First', url));
  await viewOpen(app.dataDir, id, file);
  await expect(viewerFrame(app.window, id).locator('h1')).toHaveText('First');
  await expect.poll(() => pageLoaded(app.window, id)).toBe(true);
  const left = await wheelDown(app.window, id, 3000);
  const paragraph = await topParagraph(app.window, id);
  expect(paragraph.text).toMatch(/^Paragraph \d+/);
  await switchTo(app.window, 'other', id, false);
  return { id, file, left, paragraph };
}

test('a reader who scrolls on in a reloaded page is not moved when its slow pictures come', async () => {
  const pictures = await pictureServer();
  launched = await launchWithScrollbars();
  const { window } = launched;
  const { id, file, left } = await hiddenBelowPictures(launched, pictures.url);
  pictures.hold();
  replaceFile(file, pageWithPictures('Second', pictures.url));
  await expect(viewerFrame(window, id).locator('h1')).toHaveText('Second');
  await expect.poll(() => pictures.held()).toBe(2);
  await switchTo(window, 'reader', id, true);
  await expect.poll(() => scrollAfterFrames(window, id)).toBe(left);

  await wheelDown(window, id, 600);
  const paragraph = await topParagraph(window, id);
  expect(await pageLoaded(window, id)).toBe(false);
  pictures.release();
  await expect.poll(() => pageLoaded(window, id)).toBe(true);
  await scrollAfterFrames(window, id);
  expect(await topParagraph(window, id)).toEqual(paragraph);
});

test('a reader who does nothing is at their place once the slow pictures above it have come, also when the file changes meanwhile', async () => {
  const pictures = await pictureServer();
  launched = await launchWithScrollbars();
  const { window } = launched;
  const { id, file, left, paragraph } = await hiddenBelowPictures(launched, pictures.url);
  // Each rewrite but the first comes while the page still waits for a picture, and the one that has
  // come has moved the page.
  for (const title of ['Second', 'Third', 'Fourth']) {
    pictures.hold();
    replaceFile(file, pageWithPictures(title, pictures.url));
    await expect(viewerFrame(window, id).locator('h1')).toHaveText(title);
    await expect.poll(() => scrollOf(window, id)).toBe(left);
    await expect.poll(() => pictures.held()).toBe(2);
    if (title === 'Fourth') break;
    pictures.releaseFirst();
    await expect.poll(() => scrollOf(window, id)).toBeGreaterThan(left + 100);
  }
  await switchTo(window, 'reader', id, true);
  expect(await scrollAfterFrames(window, id)).toBe(left);
  expect(await pageLoaded(window, id)).toBe(false);
  // A modifier key alone is no input: it may begin a shortcut of the app's.
  await viewerFrame(window, id).locator('html').press('Shift');
  // Without the pictures the place is at another paragraph.
  expect((await topParagraph(window, id)).text).not.toBe(paragraph.text);
  pictures.release();
  await expect.poll(() => pageLoaded(window, id)).toBe(true);
  await expect.poll(() => scrollAfterFrames(window, id)).toBe(left);
  expect(await topParagraph(window, id)).toEqual(paragraph);
});
