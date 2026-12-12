// Splits in the window: `mindal session new --split-of` on the session the user looks at shows a
// second pane beside it (the selection and the keyboard stay), on a session not shown it changes
// nothing; each pane has its terminal, its bar and its sidebar status; selecting any pane shows the
// whole split; typing goes to the focused pane, a click in a pane's terminal focuses and selects
// it, a file dropped on a pane goes to its session (and focuses it); a divider drag changes the
// widths and column counts, kept over a relaunch, and a press without horizontal movement changes
// nothing; closing a pane gives its width to the others; `session unsplit` shows the selected
// session alone or drops an unselected pane from the shown split; a blocked unfocused pane stays
// blocked until it is focused; a sidebar drag refits every shown pane while it goes on.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  PROMPT,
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
} from './helpers';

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
  await expectTerminalText(window, a.id, new RegExp(`${PROMPT}$`));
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
  await expect.poll(async () => (await terminalText(window, a.id)).replace(/\n/g, '')).toMatch(new RegExp(`${literal(file)}'?$`));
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
  await expectTerminalText(window, b.id, new RegExp(`${PROMPT}$`));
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
  await expectTerminalText(window, a.id, new RegExp(`${PROMPT}$`));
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
  await expectTerminalText(window, a.id, new RegExp(`${PROMPT}$`));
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
