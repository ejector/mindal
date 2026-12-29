// Splits in the window: `mindal session new --split-of` on the session the user looks at shows a
// second pane beside it (the selection and the keyboard stay), on a session not shown it changes
// nothing; each pane has its terminal, its bar and its sidebar status; selecting any pane shows the
// whole split; typing goes to the focused pane, a click in a pane's terminal focuses and selects
// it, a file dropped on a pane goes to its session (and focuses it); a divider drag changes the
// widths and column counts, kept over a relaunch, and a press without horizontal movement changes
// nothing; closing a pane gives its width to the others; `session unsplit` shows the selected
// session alone or drops an unselected pane from the shown split; a blocked unfocused pane stays
// blocked until it is focused; a sidebar drag refits every shown pane while it goes on. The user's
// split commands: Cmd+\ (Ctrl+Shift+5) opens a focused pane in the session's folder, the pane keys
// move the focus (wrapping), Alt+Right reaches the program when no split is shown, and the
// sidebar's context menu splits a session and moves one out of its split, and its Split With
// submenu joins an open session (the picked one joins the row's split, or a lone row session joins
// the picked one's split), selecting and focusing the row's session; `session join` from the CLI
// changes the view only for the shown split, and a joined split survives a relaunch. An agent's
// `--split-of` lands in the sidebar where Cmd+\ on the same session lands: unlocked on a
// top-level session, owned by the parent and locked on a child. The sidebar marks each split's
// sessions with the split's number and highlights the shown split's rows; the focused pane of a
// shown split is outlined.
import { realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  barText,
  expectTerminalText,
  launchApp,
  literal,
  mindal,
  mindalJson,
  paneWidths,
  PROMPT_AT_END_WRAPPED,
  readySelectedSession,
  removeTempDir,
  screenshot,
  selectedSession,
  sessionBar,
  sessionRow,
  shownPanes,
  tempDir,
  terminalText,
  typeCommand,
  type LaunchedApp,
  windows,
} from './helpers';

const mac = process.platform === 'darwin';
/** Split Session, Focus Next Pane and Focus Previous Pane as Playwright presses them. */
const SPLIT_KEY = mac ? 'Meta+Backslash' : 'Control+Shift+Digit5';
const NEXT_PANE = mac ? 'Alt+Meta+ArrowRight' : 'Alt+ArrowRight';
const PREVIOUS_PANE = mac ? 'Alt+Meta+ArrowLeft' : 'Alt+ArrowLeft';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

/** `mindal session new` in the default workspace, with more arguments (e.g. `--split-of`). */
function newSession(dataDir: string, name: string, ...args: string[]): Promise<Session> {
  return mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name, ...args]);
}

/** The session whose pane holds the keyboard focus, or null. */
function focusedPane(window: Page): Promise<string | null> {
  return window.evaluate(() => {
    const pane = document.activeElement?.closest<HTMLElement>('.pane');
    return pane?.dataset.session ?? null;
  });
}

/** A session's terminal column count in the window. */
function cols(window: Page, session: string): Promise<number | null> {
  return window.evaluate((id) => (window as unknown as { mindalDebug: { cols(s: string): number | null } }).mindalDebug.cols(id), session);
}

/** The pane of a session in the window. */
function pane(window: Page, session: string) {
  return window.locator(`.pane[data-session="${session}"]`);
}

/** A session's sidebar row, by ID (split-off sessions share the default name). */
function rowOf(window: Page, session: string) {
  return window.locator(`.session[data-id="${session}"]`);
}

/** The sessions of the default workspace in sidebar order. */
async function sessions(dataDir: string): Promise<Session[]> {
  return mindalJson<Session[]>(dataDir, ['session', 'list']);
}

/** The page-drawn context menu (`MINDAL_TEST_PAGE_MENU=1`). */
function contextMenu(window: Page) {
  return window.locator('.context-menu');
}

/** Right-clicks a session's row and picks an item of its context menu by label. */
async function pickFromRowMenu(window: Page, session: string, label: string, labels?: string[]): Promise<void> {
  await rowOf(window, session).locator('.session-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
  if (labels) expect(await contextMenu(window).locator('.menu-label').allTextContents()).toEqual(labels);
  await contextMenu(window).locator('.context-menu-entry', { hasText: new RegExp(`^${label}$`) }).click();
  await expect(contextMenu(window)).toHaveCount(0);
}

/** Drags the divider right of pane `index` (0-based) by `dx` CSS px. */
async function dragDivider(window: Page, index: number, dx: number): Promise<void> {
  const box = (await window.locator('.split-sash').nth(index).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await window.mouse.move(x, y);
  await window.mouse.down();
  await window.mouse.move(x + dx / 2, y, { steps: 3 });
  await window.mouse.move(x + dx, y, { steps: 3 });
  await window.mouse.up();
}

test('--split-of on the shown session shows its split side by side; each pane has its own terminal, bar and status', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  expect(await shownPanes(window)).toEqual([shell]);
  await expect(window.locator('.split-sash')).toHaveCount(0);

  // An agent splits the session the user looks at: the new pane shows at its right at once, the
  // selection and the keyboard stay where they were.
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  expect(a.split).toMatch(/^sp_/);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  expect(await selectedSession(window)).toBe(shell);
  expect(await focusedPane(window)).toBe(shell);
  await expect(pane(window, shell)).toHaveClass(/focused/);
  await expect(pane(window, a.id)).not.toHaveClass(/focused/);
  await expectTerminalText(window, a.id, PROMPT_AT_END_WRAPPED);
  await expect(window.locator('.split-sash')).toHaveCount(1);
  // Side by side, sharing the width equally.
  const [left, right] = await paneWidths(window);
  expect(Math.abs(left! - right!)).toBeLessThanOrEqual(2);
  const leftBox = (await pane(window, shell).boundingBox())!;
  const rightBox = (await pane(window, a.id).boundingBox())!;
  expect(rightBox.x).toBeGreaterThanOrEqual(leftBox.x + leftBox.width);
  expect(rightBox.y).toBe(leftBox.y);

  // On a session not shown it changes nothing in the window.
  const x = await newSession(dataDir, 'x');
  const y = await newSession(dataDir, 'y', '--split-of', x.id);
  expect(y.split).toMatch(/^sp_/);
  await expect(sessionRow(window, 'y')).toBeVisible();
  expect(await shownPanes(window)).toEqual([shell, a.id]);
  expect(await selectedSession(window)).toBe(shell);

  // Each pane: its own bar under its terminal, its own status in the sidebar.
  const items = (text: string) => JSON.stringify([{ type: 'text', text }]);
  expect((await mindal(dataDir, ['bar', 'set', shell, '--items', items('left bar')])).code).toBe(0);
  expect((await mindal(dataDir, ['bar', 'set', a.id, '--items', items('right bar')])).code).toBe(0);
  await expect.poll(() => barText(window, shell)).toBe('left bar');
  await expect.poll(() => barText(window, a.id)).toBe('right bar');
  await expect.poll(() => barText(window)).toBe('left bar');
  await expect(sessionBar(window, shell)).toBeVisible();
  await expect(sessionBar(window, a.id)).toBeVisible();
  const barBox = (await sessionBar(window, a.id).boundingBox())!;
  expect(barBox.x).toBeGreaterThanOrEqual(rightBox.x);
  expect(barBox.y + barBox.height).toBeCloseTo(rightBox.y + rightBox.height, 0);
  await mindal(dataDir, ['status', 'set', a.id, 'working']);
  await mindal(dataDir, ['status', 'set', shell, 'error']);
  await expect(sessionRow(window, 'a').locator('.status')).toHaveAttribute('data-state', 'working');
  await expect(sessionRow(window, 'shell').locator('.status')).toHaveAttribute('data-state', 'error');

  // Typing goes to the focused pane only.
  await typeCommand(launched, 'echo left-$((40+2))');
  await expectTerminalText(window, shell, /^left-42$/m);
  expect(await terminalText(window, a.id)).not.toContain('left-');
  await screenshot(window, 'split-two-panes');

  // A click in the other pane's terminal focuses and selects it; typing goes there.
  await pane(window, a.id).locator('.xterm-screen').click();
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  expect(await focusedPane(window)).toBe(a.id);
  expect(await shownPanes(window)).toEqual([shell, a.id]);
  await expect(window.locator('.session.selected .session-name')).toHaveText('a');
  await typeCommand(launched, 'echo right-$((40+3))');
  await expectTerminalText(window, a.id, /^right-43$/m);
  expect(await terminalText(window, shell)).not.toContain('right-');
  await expect.poll(() => barText(window)).toBe('right bar');

  // Selecting any pane in the sidebar shows its whole split, that pane focused.
  await sessionRow(window, 'y').click();
  await expect.poll(() => shownPanes(window)).toEqual([x.id, y.id]);
  expect(await selectedSession(window)).toBe(y.id);
  await expect.poll(() => focusedPane(window)).toBe(y.id);
  await sessionRow(window, 'shell').click();
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  await expect.poll(() => focusedPane(window)).toBe(shell);

  // A press on the other pane's bar while the sidebar has the keyboard selects that pane, which
  // takes the keyboard (the bar itself never takes the focus).
  await window.locator('.sidebar-list').focus();
  expect(await focusedPane(window)).toBeNull();
  await sessionBar(window, a.id).click();
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  await expect.poll(() => focusedPane(window)).toBe(a.id);
  await sessionRow(window, 'shell').click();
  await expect.poll(() => focusedPane(window)).toBe(shell);

  // A file dropped on the unfocused pane types its path into that pane's session.
  const dir = tempDir('mindal-e2e-split-drop-');
  extraDirs.push(dir);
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
    const target = document.querySelector(`.pane[data-session="${session}"] .xterm-screen`)!;
    target.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, a.id);
  // ConPTY may pad the row with spaces after the path.
  await expect.poll(async () => (await terminalText(window, a.id)).replace(/\n/g, '')).toMatch(new RegExp(`${literal(file)}'? *$`));
  expect(await terminalText(window, shell)).not.toContain('dropped.txt');
  // The drop focused that pane: its session is selected.
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  await expect.poll(() => focusedPane(window)).toBe(a.id);
  await screenshot(window, 'split-drop');
});

test('a divider drag changes the widths and column counts, kept over a relaunch; a closed pane gives its width to the others', async () => {
  const dataDir = tempDir('mindal-e2e-split-');
  extraDirs.push(dataDir);
  launched = await launchApp({ dataDir });
  const { window } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  const b = await newSession(dataDir, 'b', '--split-of', a.id);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id, b.id]);
  await expect(window.locator('.split-sash')).toHaveCount(2);
  await expectTerminalText(window, b.id, PROMPT_AT_END_WRAPPED);
  const before = await paneWidths(window);
  // Equal panes, once each terminal has refitted to its third.
  const allCols = async () => [await cols(window, shell), await cols(window, a.id), await cols(window, b.id)];
  await expect.poll(async () => new Set(await allCols()).size).toBe(1);
  const colsBefore = await allCols();

  // The first divider 150 px to the right: the left pane grows, its neighbour shrinks, the third
  // keeps its width; the column counts follow (also in main: `session list`'s size).
  await dragDivider(window, 0, 150);
  await expect.poll(async () => (await paneWidths(window))[0]! - before[0]!).toBeGreaterThan(140);
  const after = await paneWidths(window);
  expect(after[1]! - before[1]!).toBeLessThan(-140);
  expect(Math.abs(after[2]! - before[2]!)).toBeLessThanOrEqual(1);
  await expect.poll(() => cols(window, shell)).toBeGreaterThan(colsBefore[0]!);
  await expect.poll(() => cols(window, a.id)).toBeLessThan(colsBefore[1]!);
  expect(await cols(window, b.id)).toBe(colsBefore[2]);
  // The keyboard stayed in the focused pane.
  expect(await focusedPane(window)).toBe(shell);
  // The Model has the new widths.
  await expect
    .poll(async () => {
      const workspaces = await mindalJson<Array<{ splits: Array<{ sizes: number[] }> }>>(dataDir, ['workspace', 'list']);
      return workspaces[0]?.splits[0]?.sizes[0] ?? 0;
    })
    .toBeGreaterThan(0.4);
  await screenshot(window, 'split-dragged');

  // A press on a divider that moves only up and down changes nothing: the Model keeps the sizes.
  const splitSizes = async () => (await mindalJson<Array<{ splits: Array<{ sizes: number[] }> }>>(dataDir, ['workspace', 'list']))[0]?.splits[0]?.sizes;
  const sizesBefore = await splitSizes();
  const sash = (await window.locator('.split-sash').nth(0).boundingBox())!;
  await window.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
  await window.mouse.down();
  await window.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2 + 30, { steps: 3 });
  await window.mouse.up();
  await window.locator('.split-sash').nth(1).click();
  expect(await splitSizes()).toEqual(sizesBefore);
  expect((await paneWidths(window)).map((w, i) => Math.abs(w - after[i]!) <= 1)).toEqual([true, true, true]);

  // A relaunch shows the split with the same widths.
  await launched.close(); // the data folder stays: it was given to launchApp
  launched = await launchApp({ dataDir });
  await readySelectedSession(launched);
  await expect.poll(() => shownPanes(launched!.window)).toEqual([shell, a.id, b.id]);
  await expect
    .poll(async () => (await paneWidths(launched!.window)).map((w, i) => Math.abs(w - after[i]!) <= 2))
    .toEqual([true, true, true]);

  // Closing the middle pane: the others take its width, in proportion.
  const widths = await paneWidths(launched.window);
  expect((await mindal(dataDir, ['session', 'close', a.id])).code).toBe(0);
  await expect.poll(() => shownPanes(launched!.window)).toEqual([shell, b.id]);
  const left = await paneWidths(launched.window);
  const total = widths[0]! + widths[1]! + widths[2]!;
  expect(left[0]! + left[1]!).toBeCloseTo(total, -1);
  expect(left[0]! / left[1]!).toBeCloseTo(widths[0]! / widths[2]!, 1);
  await expect(launched.window.locator('.split-sash')).toHaveCount(1);
  await screenshot(launched.window, 'split-pane-closed');
});

test('session unsplit: the selected session shows alone and the rest stays a split; an unselected pane leaves the shown split', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  const b = await newSession(dataDir, 'b', '--split-of', a.id);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id, b.id]);

  // The selected session leaves: it shows alone, focused.
  await sessionRow(window, 'a').click();
  await expect.poll(() => focusedPane(window)).toBe(a.id);
  expect((await mindal(dataDir, ['session', 'unsplit', a.id])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([a.id]);
  expect(await selectedSession(window)).toBe(a.id);
  await expect(window.locator('.split-sash')).toHaveCount(0);
  await screenshot(window, 'split-unsplit-selected');
  // The others stay a split.
  await sessionRow(window, 'b').click();
  await expect.poll(() => shownPanes(window)).toEqual([shell, b.id]);

  // An unselected pane leaves: the shown split loses it, the selection and focus stay.
  const c = await newSession(dataDir, 'c', '--split-of', b.id);
  await expect.poll(() => shownPanes(window)).toEqual([shell, b.id, c.id]);
  expect((await mindal(dataDir, ['session', 'unsplit', shell])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([b.id, c.id]);
  expect(await selectedSession(window)).toBe(b.id);
  expect(await focusedPane(window)).toBe(b.id);
  await screenshot(window, 'split-unsplit-other');
});

test('blocked on an unfocused pane stays until that pane is focused', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  await expectTerminalText(window, a.id, PROMPT_AT_END_WRAPPED);
  await window.bringToFront();

  expect((await mindal(dataDir, ['status', 'set', a.id, 'blocked'])).code).toBe(0);
  const status = sessionRow(window, 'a').locator('.status');
  await expect(status).toHaveAttribute('data-state', 'blocked');
  // Shown, but not focused: it stays blocked. The focused pane's own `done` comes later and is
  // seen at once (back to idle), so the window has handled `a`'s status by then.
  expect((await mindal(dataDir, ['status', 'set', shell, 'done'])).code).toBe(0);
  await expect.poll(async () => (await mindalJson<Session[]>(dataDir, ['session', 'list'])).find((s) => s.id === shell)?.status.state).toBe('idle');
  await expect(status).toHaveAttribute('data-state', 'blocked');
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.find((s) => s.id === a.id)?.status.state).toBe('blocked');
  await screenshot(window, 'split-blocked-unfocused');

  // Focused (a click in its pane): seen, back to idle.
  await pane(window, a.id).locator('.xterm-screen').click();
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  await expect(status).toHaveAttribute('data-state', 'idle');
});

test('a sidebar drag refits every shown pane while it goes on', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  await expectTerminalText(window, a.id, PROMPT_AT_END_WRAPPED);
  const both = async () => [await cols(window, shell), await cols(window, a.id)];
  await expect.poll(async () => new Set(await both()).size).toBe(1);
  const before = await both();

  // Held at 160 px right of the sidebar's border: both panes narrow before the release.
  const at = await window.evaluate(() => {
    const box = document.querySelector('#sidebar')!.getBoundingClientRect();
    return { x: box.right - 0.5, y: box.top + box.height / 2 };
  });
  await window.mouse.move(at.x, at.y);
  await window.mouse.down();
  await window.mouse.move(at.x + 80, at.y, { steps: 5 });
  await window.mouse.move(at.x + 160, at.y, { steps: 5 });
  await expect.poll(async () => (await both()).map((c, i) => c! < before[i]!)).toEqual([true, true]);
  await screenshot(window, 'split-sidebar-drag');
  await window.mouse.up();
  await expect.poll(async () => new Set(await both()).size).toBe(1);
});

test('Cmd+\\ (Ctrl+Shift+5) opens a focused pane in the folder of the selected session; the pane keys move the focus, wrapping', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);

  // The session's current folder (OSC 7), not the workspace's.
  const dir = realpathSync(tempDir('mindal-e2e-split-cwd-'));
  extraDirs.push(dir);
  await typeCommand(launched, `cd '${dir}'`);
  await expect.poll(async () => (await sessions(dataDir)).find((s) => s.id === shell)?.cwd ?? '').toContain(basename(dir));
  const folder = (await sessions(dataDir)).find((s) => s.id === shell)!.cwd;

  await window.keyboard.press(SPLIT_KEY);
  await expect.poll(async () => (await shownPanes(window)).length).toBe(2);
  const first = (await shownPanes(window))[1]!;
  expect((await shownPanes(window))[0]).toBe(shell);
  await expect.poll(() => selectedSession(window)).toBe(first);
  await expect.poll(() => focusedPane(window)).toBe(first);
  await expect(pane(window, first)).toHaveClass(/focused/);
  const created = (await sessions(dataDir)).find((s) => s.id === first)!;
  expect(created).toMatchObject({ cwd: folder, parent: null, mode: 'shell', splitPlace: 2 });
  expect(created.split).toMatch(/^sp_/);
  // Typing goes to the new pane, which runs in that folder.
  await expectTerminalText(window, first, PROMPT_AT_END_WRAPPED, windows ? 20_000 : 10_000);
  await typeCommand(launched, 'pwd');
  // The narrow pane wraps the long path.
  await expect.poll(async () => (await terminalText(window, first)).replace(/\n/g, '')).toContain(basename(dir));
  await screenshot(window, 'split-shortcut');

  // Next / previous pane, wrapping around.
  await window.keyboard.press(NEXT_PANE);
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  expect(await shownPanes(window)).toEqual([shell, first]);
  await window.keyboard.press(NEXT_PANE);
  await expect.poll(() => focusedPane(window)).toBe(first);
  await window.keyboard.press(PREVIOUS_PANE);
  await expect.poll(() => focusedPane(window)).toBe(shell);

  // A split of the left pane opens right of it: in the split and in the sidebar.
  await window.keyboard.press(SPLIT_KEY);
  await expect.poll(async () => (await shownPanes(window)).length).toBe(3);
  const second = (await shownPanes(window))[1]!;
  expect(await shownPanes(window)).toEqual([shell, second, first]);
  await expect.poll(() => focusedPane(window)).toBe(second);
  expect((await sessions(dataDir)).map((s) => s.id)).toEqual([shell, second, first]);
  await window.keyboard.press(PREVIOUS_PANE);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  await window.keyboard.press(PREVIOUS_PANE);
  await expect.poll(() => focusedPane(window)).toBe(first);
  expect(await selectedSession(window)).toBe(first);
  await expect(window.locator('.session.selected')).toHaveAttribute('data-id', first);
});

test('Alt+Right reaches the program when no split is shown', async () => {
  test.skip(windows, 'cat -v is a POSIX tool');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await typeCommand(launched, "printf 'rea''dy\\n'; cat -v");
  await expectTerminalText(window, shell, /^ready$/m);
  // xterm.js sends ESC [ 1 ; 3 C (ESC f on macOS); `cat -v` prints the ESC as ^[.
  await window.keyboard.press('Alt+ArrowRight');
  await window.keyboard.type('x');
  await window.keyboard.press('Enter');
  await expectTerminalText(window, shell, /^\^\[(\[1;3C|f)x$/m);
  expect(await shownPanes(window)).toEqual([shell]);
  expect(await selectedSession(window)).toBe(shell);

  // With a split shown, Alt+Right is the app's off macOS (the next pane); on macOS still the program's.
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  const escapes = async () => (await terminalText(window, shell)).match(/\^\[/g)?.length ?? 0;
  const before = await escapes();
  await window.keyboard.press('Alt+ArrowRight');
  if (mac) {
    await window.keyboard.type('y');
    await window.keyboard.press('Enter');
    await expectTerminalText(window, shell, /^\^\[(\[1;3C|f)y$/m);
    expect(await selectedSession(window)).toBe(shell);
  } else {
    await expect.poll(() => focusedPane(window)).toBe(a.id);
    expect(await selectedSession(window)).toBe(a.id);
  }
  await pane(window, shell).locator('.xterm-screen').click();
  await expect.poll(() => focusedPane(window)).toBe(shell);
  if (!mac) {
    // The program got nothing: a marker line typed after it shows no escape before it.
    await window.keyboard.type('z');
    await window.keyboard.press('Enter');
    await expectTerminalText(window, shell, /^z$/m);
    expect(await escapes()).toBe(before);
  }
  await window.keyboard.press('Control+C');
});

test("the sidebar's context menu splits a session and moves one out of its split", async () => {
  launched = await launchApp({ env: { MINDAL_TEST_PAGE_MENU: '1' } });
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);

  // Split Session: a focused pane right of it.
  await pickFromRowMenu(window, shell, 'Split Session', ['Rename…', 'Split Session', 'Split With', 'Close Session', 'Claude Sessions']);
  await expect.poll(async () => (await shownPanes(window)).length).toBe(2);
  const split = (await shownPanes(window))[1]!;
  await expect.poll(() => selectedSession(window)).toBe(split);
  await expect.poll(() => focusedPane(window)).toBe(split);
  const b = await newSession(dataDir, 'b', '--split-of', split);
  await expect.poll(() => shownPanes(window)).toEqual([shell, split, b.id]);

  // Move Out of Split on the selected session: it shows alone, focused; the rest stays a split.
  await pickFromRowMenu(window, split, 'Move Out of Split', ['Rename…', 'Split Session', 'Split With', 'Move Out of Split', 'Close Session', 'Claude Sessions']);
  await expect.poll(() => shownPanes(window)).toEqual([split]);
  expect(await selectedSession(window)).toBe(split);
  await expect.poll(() => focusedPane(window)).toBe(split);
  expect((await sessions(dataDir)).find((s) => s.id === split)).toMatchObject({ split: null, splitPlace: null, state: 'running' });
  await screenshot(window, 'split-move-out');
  await rowOf(window, shell).click();
  await expect.poll(() => shownPanes(window)).toEqual([shell, b.id]);

  // On an unselected pane: the shown split loses it (a split of one ends), the selection stays.
  await pickFromRowMenu(window, b.id, 'Move Out of Split');
  await expect.poll(() => shownPanes(window)).toEqual([shell]);
  expect(await selectedSession(window)).toBe(shell);
  await expect(window.locator('.split-sash')).toHaveCount(0);
});

/** The Split With submenu's labels on a session's row (the menu is left open). */
async function splitWithLabels(window: Page, session: string): Promise<string[]> {
  await rowOf(window, session).locator('.session-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
  await contextMenu(window).locator('.menu-entry.menu-submenu', { hasText: 'Split With' }).click();
  await expect(window.locator('#context-submenu-list')).toBeVisible();
  return window.locator('#context-submenu-list .menu-label').allTextContents();
}

/** Right-click on a session's row → Split With → the session `pick`. */
async function splitWith(window: Page, session: string, pick: string, screenshotName?: string): Promise<void> {
  await splitWithLabels(window, session);
  const item = window.locator(`#context-submenu-list .menu-entry[data-id="splitWith:${pick}"]`);
  await item.hover();
  if (screenshotName) await screenshot(window, screenshotName);
  await item.click();
  await expect(contextMenu(window)).toHaveCount(0);
}

/** The sidebar's session rows (IDs) in order. */
function rowIds(window: Page): Promise<string[]> {
  return window.locator('.session').evaluateAll((list) => list.map((row) => (row as HTMLElement).dataset.id ?? ''));
}

/** Whether the panes' widths are equal (within 2 CSS px). */
async function equalWidths(window: Page): Promise<boolean> {
  const widths = await paneWidths(window);
  return widths.length > 1 && widths.every((w) => Math.abs(w - widths[0]!) <= 2);
}

test("Split With in the sidebar's context menu shows an open session beside the row's session, which is selected and focused", async () => {
  launched = await launchApp({ env: { MINDAL_TEST_PAGE_MENU: '1' } });
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a');
  const b = await newSession(dataDir, 'b');
  const c = await newSession(dataDir, 'c');
  await expect.poll(() => rowIds(window)).toEqual([shell, a.id, b.id, c.id]);
  const order = await rowIds(window);
  const mark = (id: string) => rowOf(window, id).locator('.split-mark');

  // A → Split With → B: the other sessions of the workspace in sidebar order; B joins A's split.
  expect(await splitWithLabels(window, a.id)).toEqual(['shell', 'b', 'c']);
  await window.keyboard.press('Escape');
  await window.keyboard.press('Escape');
  await expect(contextMenu(window)).toHaveCount(0);
  await splitWith(window, a.id, b.id, 'split-with-menu');
  await expect.poll(() => shownPanes(window)).toEqual([a.id, b.id]);
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  await expect.poll(() => focusedPane(window)).toBe(a.id);
  await expect.poll(() => equalWidths(window)).toBe(true);
  const listed = await sessions(dataDir);
  const split = listed.find((s) => s.id === a.id)!.split;
  expect(split).toMatch(/^sp_/);
  expect(listed.find((s) => s.id === a.id)).toMatchObject({ split, splitPlace: 1 });
  expect(listed.find((s) => s.id === b.id)).toMatchObject({ split, splitPlace: 2 });
  // The rows keep their order; the sidebar marks both as one split.
  expect(await rowIds(window)).toEqual(order);
  for (const id of [a.id, b.id]) {
    await expect(mark(id)).toHaveText('1');
    await expect(rowOf(window, id)).toHaveClass(/in-shown-split/);
  }
  await expect(mark(shell)).toBeHidden();
  await window.mouse.move(0, 0);
  await screenshot(window, 'split-with-joined');

  // A's menu no longer offers B, already in its split.
  expect(await splitWithLabels(window, a.id)).toEqual(['shell', 'c']);
  await window.keyboard.press('Escape');
  await window.keyboard.press('Escape');

  // The lone shell → Split With → A (in [A, B]): shell joins A's split right after A, so [A, B]
  // stays whole; shell is selected and focused.
  await splitWith(window, shell, a.id);
  await expect.poll(() => shownPanes(window)).toEqual([a.id, shell, b.id]);
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  await expect.poll(() => equalWidths(window)).toBe(true);
  expect(await rowIds(window)).toEqual(order);
  for (const id of [shell, a.id, b.id]) await expect(mark(id)).toHaveText('1');
  await expect(mark(c.id)).toBeHidden();
  // The shown pane takes the keyboard.
  await window.keyboard.type('echo typed-after-join');
  await window.keyboard.press('Enter');
  await expectTerminalText(window, shell, /^typed-after-join$/m);
  await window.mouse.move(0, 0);
  await screenshot(window, 'split-with-lone-joins');

  // C → Split With → B (in a split, C in none): C joins B's split right after B. The pick opens
  // C as a click does: its blocked status is reset to idle.
  const blocked = await mindal(dataDir, ['status', 'set', c.id, 'blocked']);
  expect(blocked.code, blocked.stderr).toBe(0);
  await expect.poll(async () => (await sessions(dataDir)).find((s) => s.id === c.id)?.status.state).toBe('blocked');
  await splitWith(window, c.id, b.id);
  await expect.poll(() => shownPanes(window)).toEqual([a.id, shell, b.id, c.id]);
  await expect.poll(() => selectedSession(window)).toBe(c.id);
  await expect.poll(() => focusedPane(window)).toBe(c.id);
  await expect.poll(async () => (await sessions(dataDir)).find((s) => s.id === c.id)?.status.state).toBe('idle');
  // Every session is in C's split now: Split With has nothing to list and is disabled (that a
  // disabled row opens no submenu is checked by context-menu.test.ts).
  await rowOf(window, c.id).locator('.session-name').click({ button: 'right' });
  const row = contextMenu(window).locator('.menu-entry.menu-submenu', { hasText: 'Split With' });
  await expect(row).toHaveClass(/disabled/);
  await expect(row).toHaveAttribute('aria-disabled', 'true');
  await window.keyboard.press('Escape');
  await expect(contextMenu(window)).toHaveCount(0);
});

test('`session join` from the CLI changes the view only for the shown split; a joined split survives a relaunch', async () => {
  const dataDir = tempDir('mindal-e2e-split-join-');
  extraDirs.push(dataDir);
  launched = await launchApp({ dataDir });
  const { window } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a');
  const b = await newSession(dataDir, 'b');
  const c = await newSession(dataDir, 'c');
  await expect.poll(() => rowIds(window)).toEqual([shell, a.id, b.id, c.id]);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  const mark = (id: string) => rowOf(window, id).locator('.split-mark');

  // Two sessions the user does not look at: the sidebar marks them, the view and selection stay.
  expect(await mindal(dataDir, ['session', 'join', 'b', '--split-of', 'a', '--workspace', 'default'])).toEqual({ code: 0, stdout: '', stderr: '' });
  for (const id of [a.id, b.id]) await expect(mark(id)).toHaveText('1');
  expect(await shownPanes(window)).toEqual([shell]);
  expect(await selectedSession(window)).toBe(shell);
  expect(await focusedPane(window)).toBe(shell);
  await expect(window.locator('.split-sash')).toHaveCount(0);

  // Into the selected session's split: the new pane shows beside it at once; selection and focus stay.
  const joined = await mindalJson<Session>(dataDir, ['session', 'join', c.id, '--split-of', shell]);
  expect(joined).toMatchObject({ id: c.id, splitPlace: 2 });
  await expect.poll(() => shownPanes(window)).toEqual([shell, c.id]);
  expect(await selectedSession(window)).toBe(shell);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  await expect.poll(() => equalWidths(window)).toBe(true);

  // A leaves [A, B] for the shown split, right after shell: [A, B] ends, B is shown in no split.
  expect((await mindal(dataDir, ['session', 'join', a.id, '--split-of', shell])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id, c.id]);
  await expect.poll(() => equalWidths(window)).toBe(true);
  await expect(mark(b.id)).toBeHidden();
  expect((await sessions(dataDir)).find((s) => s.id === b.id)).toMatchObject({ split: null, splitPlace: null });
  expect(await selectedSession(window)).toBe(shell);
  expect(await rowIds(window)).toEqual([shell, a.id, b.id, c.id]);
  await window.mouse.move(0, 0);
  await screenshot(window, 'split-join-cli');

  // C leaves the shown split for B: its pane goes at once; shell stays selected and focused.
  expect((await mindal(dataDir, ['session', 'join', c.id, '--split-of', b.id])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  await expect.poll(() => equalWidths(window)).toBe(true);
  expect(await selectedSession(window)).toBe(shell);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  // [B, C] is the workspace's second split: the sidebar marks it apart from [shell, A].
  for (const id of [shell, a.id]) await expect(mark(id)).toHaveText('1');
  for (const id of [b.id, c.id]) await expect(mark(id)).toHaveText('2');

  // The selected shell moves into [B, C], right after B: [shell, A] ends, the view follows shell,
  // which stays selected and focused.
  expect((await mindal(dataDir, ['session', 'join', shell, '--split-of', b.id])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([b.id, shell, c.id]);
  await expect.poll(() => equalWidths(window)).toBe(true);
  expect(await selectedSession(window)).toBe(shell);
  await expect.poll(() => focusedPane(window)).toBe(shell);
  await expect(mark(a.id)).toBeHidden();
  for (const id of [shell, b.id, c.id]) await expect(mark(id)).toHaveText('1');
  expect((await sessions(dataDir)).find((s) => s.id === a.id)).toMatchObject({ split: null, splitPlace: null });
  expect(await rowIds(window)).toEqual([shell, a.id, b.id, c.id]);

  // A relaunch shows the joined split again.
  await launched.close(); // the data folder stays: it was given to launchApp
  launched = await launchApp({ dataDir });
  await readySelectedSession(launched);
  await expect.poll(() => shownPanes(launched!.window)).toEqual([b.id, shell, c.id]);
  await screenshot(launched.window, 'split-join-relaunch');
});

test("an agent's --split-of lands where Cmd+\\ on the same session lands: unlocked at the top level, under the parent and locked on a child", async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const lead = await readySelectedSession(launched);
  /** `session new` run by the agent in session `caller` (`MINDAL_SESSION_ID`). */
  const agentNew = (caller: string, name: string, ...args: string[]) =>
    mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name, ...args], { MINDAL_SESSION_ID: caller });
  const lockLine = (id: string) => window.locator(`.terminal-view[data-session="${id}"] .lock-line`);
  /** The sidebar's session rows in order, and a row's tree depth. */
  const rows = () => window.locator('.session').evaluateAll((list) => list.map((row) => (row as HTMLElement).dataset.id ?? ''));
  const depth = (id: string) => rowOf(window, id).evaluate((row) => row.style.getPropertyValue('--depth') || '0');

  // lead ─ w ─ g, then v under lead; `other` is top-level after lead's block.
  const w = await agentNew(lead, 'w');
  const g = await agentNew(w.id, 'g');
  const v = await agentNew(lead, 'v');
  const other = await newSession(dataDir, 'other');
  await expect.poll(rows).toEqual([lead, w.id, g.id, v.id, other.id]);

  // A top-level session: the user's Cmd+\ first, then (once that pane is closed) the agent's split.
  await window.keyboard.press(SPLIT_KEY);
  await expect.poll(async () => (await shownPanes(window)).length).toBe(2);
  const userSplit = (await shownPanes(window))[1]!;
  await expect.poll(rows).toEqual([lead, w.id, g.id, v.id, userSplit, other.id]);
  expect((await sessions(dataDir)).find((s) => s.id === userSplit)).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked' });
  const userDepth = await depth(userSplit);
  await expect(lockLine(userSplit)).toBeHidden();
  expect((await mindal(dataDir, ['session', 'close', userSplit])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([lead]);

  const agentSplit = await agentNew(lead, 'helper', '--split-of', lead);
  expect(agentSplit).toMatchObject({ parent: null, owner: 'user', userInput: 'unlocked', splitPlace: 2 });
  await expect.poll(rows).toEqual([lead, w.id, g.id, v.id, agentSplit.id, other.id]);
  expect(await depth(agentSplit.id)).toBe(userDepth);
  // The split shows at once beside lead, which the user looks at; no lock line, like the user's.
  await expect.poll(() => shownPanes(window)).toEqual([lead, agentSplit.id]);
  await expectTerminalText(window, agentSplit.id, PROMPT_AT_END_WRAPPED);
  await expect(lockLine(agentSplit.id)).toBeHidden();
  expect(await selectedSession(window)).toBe(lead);

  // A child session `w`: Cmd+\ on it lands right after w's block (after g), under lead, the user's.
  await rowOf(window, w.id).click();
  await expect.poll(() => shownPanes(window)).toEqual([w.id]);
  await window.keyboard.press(SPLIT_KEY);
  await expect.poll(async () => (await shownPanes(window)).length).toBe(2);
  const userChildSplit = (await shownPanes(window))[1]!;
  await expect.poll(rows).toEqual([lead, w.id, g.id, userChildSplit, v.id, agentSplit.id, other.id]);
  expect((await sessions(dataDir)).find((s) => s.id === userChildSplit)).toMatchObject({ parent: lead, owner: 'user', userInput: 'unlocked' });
  const userChildDepth = await depth(userChildSplit);
  expect(userChildDepth).toBe('1');
  expect((await mindal(dataDir, ['session', 'close', userChildSplit])).code).toBe(0);
  await expect.poll(() => shownPanes(window)).toEqual([w.id]);

  // The agent in w splits w: the same place and level, but owned by w's parent and locked.
  const childSplit = await agentNew(w.id, 'child-helper', '--split-of', w.id);
  expect(childSplit).toMatchObject({ parent: lead, owner: lead, userInput: 'locked', splitPlace: 2 });
  await expect.poll(rows).toEqual([lead, w.id, g.id, childSplit.id, v.id, agentSplit.id, other.id]);
  expect(await depth(childSplit.id)).toBe(userChildDepth);
  await expect.poll(() => shownPanes(window)).toEqual([w.id, childSplit.id]);
  await expect(lockLine(childSplit.id)).toBeVisible();
  await expect(lockLine(childSplit.id)).toHaveText('Session locked by an agent. Press Enter to unlock');
  await window.mouse.move(0, 0);
  await screenshot(window, 'split-agent-placement');
});

/** Whether a session's pane carries the focused pane's outline (its `::after` border is drawn). */
function paneOutlined(window: Page, session: string): Promise<boolean> {
  return window.evaluate((id) => {
    const pane = document.querySelector<HTMLElement>(`.pane[data-session="${id}"]`);
    if (!pane) return false;
    const after = getComputedStyle(pane, '::after');
    return after.content !== 'none' && after.borderTopStyle === 'solid' && after.borderTopWidth === '1px';
  }, session);
}

test("the sidebar marks each split's sessions with its number and highlights the shown split's rows; the focused pane is outlined", async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  // Shown alone: no mark, no highlight, no outline.
  await expect(rowOf(window, shell).locator('.split-mark')).toBeHidden();
  await expect(rowOf(window, shell)).not.toHaveClass(/in-shown-split/);
  expect(await paneOutlined(window, shell)).toBe(false);

  // Split 1: the shown session and `a`. Split 2: `b` and its child `c` (indented under b's fold
  // arrow), not shown; `d` is in no split.
  const a = await newSession(dataDir, 'a', '--split-of', shell);
  const b = await newSession(dataDir, 'b');
  const c = await newSession(dataDir, 'c', '--split-of', b.id, '--parent', b.id);
  const d = await newSession(dataDir, 'd');
  await expect.poll(() => shownPanes(window)).toEqual([shell, a.id]);
  const mark = (id: string) => rowOf(window, id).locator('.split-mark');
  for (const id of [shell, a.id]) await expect(mark(id)).toHaveText('1');
  for (const id of [b.id, c.id]) await expect(mark(id)).toHaveText('2');
  // `d` keeps the mark's place, invisible.
  await expect(mark(d.id)).toBeHidden();
  await expect(mark(d.id)).toHaveClass(/reserved/);
  await expect(mark(b.id)).toHaveAttribute('title', 'Split 2');
  await expect(mark(b.id)).toHaveAttribute('aria-label', 'Split 2');
  // `c` is indented under `b`, whose fold arrow shows.
  await expect(rowOf(window, b.id).locator('.fold')).toBeVisible();
  expect(await rowOf(window, c.id).evaluate((row) => row.style.getPropertyValue('--depth'))).toBe('1');

  // The shown split's rows are highlighted; the selected one keeps the strong highlight.
  for (const id of [shell, a.id]) await expect(rowOf(window, id)).toHaveClass(/in-shown-split/);
  for (const id of [b.id, c.id, d.id]) await expect(rowOf(window, id)).not.toHaveClass(/in-shown-split/);
  const background = (id: string) => rowOf(window, id).evaluate((row) => getComputedStyle(row).backgroundColor);
  expect(await background(a.id)).not.toBe(await background(shell));
  expect(await background(a.id)).not.toBe(await background(d.id));

  // The focused pane is outlined, the other is not.
  await expect.poll(() => paneOutlined(window, shell)).toBe(true);
  expect(await paneOutlined(window, a.id)).toBe(false);

  // Statuses beside the marks (the screenshot shows them together).
  expect((await mindal(dataDir, ['status', 'set', a.id, 'blocked'])).code).toBe(0);
  expect((await mindal(dataDir, ['status', 'set', c.id, 'done'])).code).toBe(0);
  expect((await mindal(dataDir, ['status', 'set', d.id, 'done'])).code).toBe(0);
  await expect(rowOf(window, a.id).locator('.status')).toHaveAttribute('data-state', 'blocked');
  await expect(rowOf(window, d.id).locator('.status')).toHaveAttribute('data-state', 'done');
  // The badges line up whether or not the row is in a split.
  const badgeRight = async (id: string) => {
    const box = (await rowOf(window, id).locator('.status').boundingBox())!;
    return box.x + box.width;
  };
  expect(await badgeRight(d.id)).toBeCloseTo(await badgeRight(a.id), 0);
  await window.mouse.move(0, 0);
  await screenshot(window, 'split-marks');

  // Selecting a session of split 2 shows it: its rows are highlighted now, split 1's no longer;
  // the outline follows the focus.
  await rowOf(window, c.id).click();
  await expect.poll(() => shownPanes(window)).toEqual([b.id, c.id]);
  for (const id of [b.id, c.id]) await expect(rowOf(window, id)).toHaveClass(/in-shown-split/);
  for (const id of [shell, a.id]) await expect(rowOf(window, id)).not.toHaveClass(/in-shown-split/);
  await expect.poll(() => paneOutlined(window, c.id)).toBe(true);
  expect(await paneOutlined(window, b.id)).toBe(false);
  await window.mouse.move(0, 0);
  await screenshot(window, 'split-marks-second');

  // A session shown alone: no outline.
  await rowOf(window, d.id).click();
  await expect.poll(() => shownPanes(window)).toEqual([d.id]);
  expect(await paneOutlined(window, d.id)).toBe(false);
  for (const id of [shell, a.id, b.id, c.id]) await expect(rowOf(window, id)).not.toHaveClass(/in-shown-split/);
});
