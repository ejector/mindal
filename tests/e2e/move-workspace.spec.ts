// Moving a session to another workspace in the sidebar. Dragging: onto another workspace's row (also
// an empty one), which is highlighted and takes the session last; onto the halves of a top-level
// session's row there, with the drop line; its own workspace's row and child rows there are no
// targets; a session goes with its children. The context menu's Move to Workspace submenu. The
// selected session stays selected and shown on the same terminal attachment, typing goes on, and
// New Session goes to the new workspace. A split pane that leaves its split; a relaunch keeps the
// place. The order is read back through the CLI, which shows the Model's order.
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import {
  expectTerminalText,
  launchApp,
  mindalJson,
  NEW_SESSION_KEY,
  readySelectedSession,
  removeTempDir,
  screenshot,
  selectedSession,
  sessionRow,
  shownPanes,
  tempDir,
  typeCommand,
  windows,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

/** `session new` in a workspace, run as an agent in `caller` when given (then its child). */
function newSession(dataDir: string, workspace: string, name: string, extra: string[] = [], caller?: string): Promise<Session> {
  return mindalJson<Session>(
    dataDir,
    ['session', 'new', '--workspace', workspace, '--name', name, ...extra],
    caller ? { MINDAL_SESSION_ID: caller } : {},
  );
}

const listed = (dataDir: string) => mindalJson<Session[]>(dataDir, ['session', 'list']);
const names = async (dataDir: string, workspace: string) =>
  (await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', workspace])).map((s) => s.name);
/** The names of a workspace's session rows as the sidebar shows them (none under a folded session). */
const shownNames = (window: Page, workspace: string) =>
  workspaceGroup(window, workspace).locator('.session:visible .session-name').allTextContents();
const workspaceRow = (window: Page, name: string) => workspaceGroup(window, name).locator('.workspace-row');
const attaches = (window: Page, session: string) =>
  window.evaluate((id) => (window as unknown as { mindalDebug: { attaches(s: string): number | null } }).mindalDebug.attaches(id), session);

/** Workspaces A (the default one: shell, one, two), B (bee, buzz) and C (empty), with the shell selected. */
async function setup(dataDir?: string): Promise<{ window: Page; dataDir: string; shell: string }> {
  launched = await launchApp(dataDir ? { dataDir } : {});
  const { window } = launched;
  const dir = launched.dataDir;
  const shell = await readySelectedSession(launched);
  await mindalJson<Workspace>(dir, ['workspace', 'rename', 'default', 'A']);
  await mindalJson<Workspace>(dir, ['workspace', 'new', 'B']);
  await mindalJson<Workspace>(dir, ['workspace', 'new', 'C']);
  for (const name of ['one', 'two']) await newSession(dir, 'A', name);
  for (const name of ['bee', 'buzz']) await newSession(dir, 'B', name);
  await expect(sessionRow(window, 'two')).toBeVisible();
  await expect(sessionRow(window, 'buzz')).toBeVisible();
  await expect(workspaceGroup(window, 'C')).toBeVisible();
  return { window, dataDir: dir, shell };
}

/** Every drop marker of a drag. */
const markers = (window: Page) => window.locator('.drop-before, .drop-after, .drop-into');

/**
 * Waits on Windows until every row has its shell's title: PowerShell sets one as it starts, which
 * adds a line to the row, and the rows below would move under the pointer of an open drag.
 */
async function titled(window: Page): Promise<void> {
  if (!windows) return;
  const untitled = () =>
    window.locator('.session:visible').evaluateAll((rows) => rows.filter((row) => !row.querySelector('.session-title')?.textContent).length);
  await expect.poll(untitled, { timeout: 20_000 }).toBe(0);
}

/** Drags `from` with the mouse and holds it over `to` at `fraction` of its height (`window.mouse.up()` drops it). */
async function dragOver(window: Page, from: Locator, to: Locator, fraction: number): Promise<void> {
  await titled(window);
  const a = (await from.boundingBox())!;
  await window.mouse.move(a.x + 60, a.y + a.height / 2);
  await window.mouse.down();
  await window.mouse.move(a.x + 60, a.y + a.height / 2 + 8, { steps: 3 });
  await pointAt(window, to, fraction);
}

/** Moves the pointer of an open drag over `to` (a few moves inside it: each one is a dragover). */
async function pointAt(window: Page, to: Locator, fraction: number): Promise<void> {
  const b = (await to.boundingBox())!;
  const y = b.y + b.height * fraction;
  await window.mouse.move(b.x + 60, y, { steps: 5 });
  await window.mouse.move(b.x + 62, y, { steps: 2 });
}

/** The labels of a session's Move to Workspace submenu (the menu is left open). */
async function openMoveTo(window: Page, name: string): Promise<string[]> {
  await sessionRow(window, name).locator('.session-name').click({ button: 'right' });
  await window.locator('.context-menu .menu-entry.menu-submenu', { hasText: 'Move to Workspace' }).click();
  await expect(window.locator('#context-submenu-list')).toBeVisible();
  return window.locator('#context-submenu-list .menu-label').allTextContents();
}

/** Right-click on a session's row → Move to Workspace → the workspace. */
async function moveTo(window: Page, name: string, workspace: string, screenshotName?: string): Promise<void> {
  await openMoveTo(window, name);
  const item = window.locator('#context-submenu-list .menu-entry', { hasText: new RegExp(`^${workspace}$`) });
  await item.hover();
  if (screenshotName) await screenshot(window, screenshotName);
  await item.click();
  await expect(window.locator('.context-menu')).toHaveCount(0);
}

test("a session dropped on another workspace's row goes last there, also in an empty one; its own workspace's row is no target", async () => {
  const { window, dataDir, shell } = await setup();

  // Its own workspace's row: no marker, and the drag goes on to B's row, which is highlighted.
  await dragOver(window, sessionRow(window, 'one'), workspaceRow(window, 'A'), 0.8);
  await expect(sessionRow(window, 'one')).toHaveClass(/dragging/);
  await expect(markers(window)).toHaveCount(0);
  await pointAt(window, workspaceRow(window, 'B'), 0.3);
  await expect(workspaceGroup(window, 'B')).toHaveClass(/drop-into/);
  await expect(markers(window)).toHaveCount(1);
  await screenshot(window, 'move-workspace-row');
  await pointAt(window, workspaceRow(window, 'B'), 0.3);
  await expect(workspaceGroup(window, 'B')).toHaveClass(/drop-into/);
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'B')).toEqual(['bee', 'buzz', 'one']);
  await expect.poll(() => shownNames(window, 'B')).toEqual(['bee', 'buzz', 'one']);
  expect(await shownNames(window, 'A')).toEqual(['shell', 'two']);
  await expect(window.locator('.dragging')).toHaveCount(0);
  await expect(markers(window)).toHaveCount(0);

  // The empty workspace, and a drop that is cancelled over it.
  await dragOver(window, sessionRow(window, 'two'), workspaceRow(window, 'C'), 0.8);
  await expect(workspaceGroup(window, 'C')).toHaveClass(/drop-into/);
  await window.keyboard.press('Escape');
  await window.mouse.up();
  await expect(markers(window)).toHaveCount(0);
  await dragOver(window, sessionRow(window, 'two'), workspaceRow(window, 'C'), 0.8);
  await expect(workspaceGroup(window, 'C')).toHaveClass(/drop-into/);
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'C')).toEqual(['two']);
  await expect.poll(() => shownNames(window, 'C')).toEqual(['two']);
  expect(await names(dataDir, 'A')).toEqual(['shell']);

  // The selection never changed, and a drag among siblings still works.
  expect(await selectedSession(window)).toBe(shell);
  await dragOver(window, sessionRow(window, 'one'), sessionRow(window, 'bee'), 0.2);
  await expect(sessionRow(window, 'bee')).toHaveClass(/drop-before/);
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'B')).toEqual(['one', 'bee', 'buzz']);
});

test('a session with children is dropped before and after a session of another workspace, with the line there', async () => {
  const { window, dataDir } = await setup();
  const one = (await listed(dataDir)).find((s) => s.name === 'one')!;
  const kid = await newSession(dataDir, 'A', 'kid', [], one.id);
  await newSession(dataDir, 'A', 'grandkid', [], kid.id);
  await expect(sessionRow(window, 'grandkid')).toBeVisible();

  // Before buzz: the line on its upper edge; the whole block is dimmed and goes along.
  await dragOver(window, sessionRow(window, 'one'), sessionRow(window, 'buzz'), 0.2);
  await expect(sessionRow(window, 'buzz')).toHaveClass(/drop-before/);
  await expect(window.locator('.session.dragging')).toHaveCount(3);
  await expect(markers(window)).toHaveCount(1);
  await screenshot(window, 'move-workspace-drag');
  // On Windows (CI) the rows can move under a still pointer while the picture is taken: point there again.
  await expect(async () => {
    await pointAt(window, sessionRow(window, 'buzz'), 0.2);
    await expect(sessionRow(window, 'buzz')).toHaveClass(/drop-before/, { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'B')).toEqual(['bee', 'one', 'kid', 'grandkid', 'buzz']);
  await expect.poll(() => shownNames(window, 'B')).toEqual(['bee', 'one', 'kid', 'grandkid', 'buzz']);
  expect(await shownNames(window, 'A')).toEqual(['shell', 'two']);
  const moved = await listed(dataDir);
  expect(moved.find((s) => s.id === one.id)).toMatchObject({ parent: null, state: 'running' });
  expect(moved.find((s) => s.id === kid.id)).toMatchObject({ parent: one.id });

  // A child's upper half there is no target; the lower half of the block's last row is: after one,
  // the line under grandkid.
  await dragOver(window, sessionRow(window, 'two'), sessionRow(window, 'kid'), 0.2);
  await expect(sessionRow(window, 'two')).toHaveClass(/dragging/);
  await expect(markers(window)).toHaveCount(0);
  await pointAt(window, sessionRow(window, 'grandkid'), 0.8);
  await expect(sessionRow(window, 'grandkid')).toHaveClass(/drop-after/);
  await expect(markers(window)).toHaveCount(1);
  await screenshot(window, 'move-workspace-drag-after');
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'B')).toEqual(['bee', 'one', 'kid', 'grandkid', 'two', 'buzz']);
  expect((await listed(dataDir)).find((s) => s.name === 'two')).toMatchObject({ parent: null });
});

test('Move to Workspace on the selected session: it stays shown and attached, typing goes on, New Session goes there', async () => {
  const { window, dataDir, shell } = await setup();
  const idOf = async (name: string) => (await mindalJson<Workspace[]>(dataDir, ['workspace', 'list'])).find((w) => w.name === name)!.id;
  await typeCommand(launched!, 'echo before-move');
  await expectTerminalText(window, shell, /^before-move$/m);
  const attached = await attaches(window, shell);
  expect(attached).toBeGreaterThan(0);

  // The other workspaces in sidebar order.
  expect(await openMoveTo(window, 'shell')).toEqual(['B', 'C']);
  await window.keyboard.press('Escape');
  await window.keyboard.press('Escape');
  await expect(window.locator('.context-menu')).toHaveCount(0);

  await moveTo(window, 'shell', 'B', 'move-workspace-menu');
  await expect.poll(() => names(dataDir, 'B')).toEqual(['bee', 'buzz', 'shell']);
  await expect.poll(() => shownNames(window, 'B')).toEqual(['bee', 'buzz', 'shell']);
  expect(await selectedSession(window)).toBe(shell);
  expect(await shownPanes(window)).toEqual([shell]);
  await expect(workspaceGroup(window, 'B')).toHaveClass(/selected-workspace/);
  await expect(sessionRow(window, 'shell')).toHaveClass(/selected/);
  // The keyboard is still in its terminal, on the same attachment, with the old output above.
  await typeCommand(launched!, 'echo after-move');
  await expectTerminalText(window, shell, /^before-move$[\s\S]*^after-move$/m);
  expect(await attaches(window, shell)).toBe(attached);
  await window.mouse.move(0, 0);
  await screenshot(window, 'move-workspace-moved');

  // Dragged on while selected: the same.
  await dragOver(window, sessionRow(window, 'shell'), workspaceRow(window, 'C'), 0.5);
  await expect(workspaceGroup(window, 'C')).toHaveClass(/drop-into/);
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'C')).toEqual(['shell']);
  await expect(workspaceGroup(window, 'C')).toHaveClass(/selected-workspace/);
  expect(await selectedSession(window)).toBe(shell);
  expect(await shownPanes(window)).toEqual([shell]);
  expect(await attaches(window, shell)).toBe(attached);

  await window.keyboard.press(NEW_SESSION_KEY);
  await expect.poll(async () => (await names(dataDir, 'C')).length).toBe(2);
  await expect.poll(() => selectedSession(window)).not.toBe(shell);
  const created = await selectedSession(window);
  expect((await listed(dataDir)).find((s) => s.id === created)).toMatchObject({ workspace: await idOf('C') });
});

test('a split pane moved to another workspace leaves its split; the rest stays shown', async () => {
  const { window, dataDir, shell } = await setup();
  const p = await newSession(dataDir, 'A', 'p', ['--split-of', shell]);
  const q = await newSession(dataDir, 'A', 'q', ['--split-of', p.id]);
  await expect.poll(() => shownPanes(window)).toEqual([shell, p.id, q.id]);

  // An unselected pane.
  await moveTo(window, 'p', 'C');
  await expect.poll(() => names(dataDir, 'C')).toEqual(['p']);
  await expect.poll(() => shownPanes(window)).toEqual([shell, q.id]);
  expect(await selectedSession(window)).toBe(shell);
  expect((await listed(dataDir)).find((s) => s.id === p.id)).toMatchObject({ split: null, splitPlace: null, state: 'running' });

  // The selected pane: it is shown alone, and the split of one that is left ends.
  await moveTo(window, 'shell', 'C');
  await expect.poll(() => names(dataDir, 'C')).toEqual(['p', 'shell']);
  await expect.poll(() => shownPanes(window)).toEqual([shell]);
  expect(await selectedSession(window)).toBe(shell);
  expect((await listed(dataDir)).filter((s) => s.split !== null)).toEqual([]);
});

test('the new place is kept over a relaunch', async () => {
  const dataDir = tempDir('mindal-e2e-move-');
  extraDirs.push(dataDir);
  const { window } = await setup(dataDir);
  await dragOver(window, sessionRow(window, 'one'), sessionRow(window, 'buzz'), 0.2);
  await expect(sessionRow(window, 'buzz')).toHaveClass(/drop-before/);
  await window.mouse.up();
  await expect.poll(() => names(dataDir, 'B')).toEqual(['bee', 'one', 'buzz']);
  await launched!.close();
  launched = null;

  launched = await launchApp({ dataDir });
  await expect.poll(() => shownNames(launched!.window, 'B'), { timeout: 15_000 }).toEqual(['bee', 'one', 'buzz']);
  expect(await shownNames(launched.window, 'A')).toEqual(['shell', 'two']);
  expect(await names(dataDir, 'B')).toEqual(['bee', 'one', 'buzz']);
});
