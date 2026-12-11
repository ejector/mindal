// The session tree in the sidebar: sessions an agent starts from inside a session show under it,
// indented, at any depth; a fold arrow hides them (saved, so the fold survives a relaunch) and
// the folded row shows a hidden blocked descendant's status; Cmd+J reaches a hidden session and
// unfolds its parent; Left/Right in the focused sidebar fold and unfold; dragging reorders among
// siblings only; next/previous and Cmd+N walk the visible rows; closing a parent keeps its
// children at its level; `--top` makes a top-level session.
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  removeTempDir,
  screenshot,
  selectedSession,
  sessionRow,
  tempDir,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

const mac = process.platform === 'darwin';
let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

/** Presses an app shortcut: `macKeys` on macOS, `otherKeys` on Windows and Linux. */
async function pressShortcut(window: Page, macKeys: string, otherKeys: string): Promise<void> {
  await window.keyboard.press(mac ? macKeys : otherKeys);
}

/** `session new` in the default workspace, run as an agent in `caller` when given. */
async function newSession(dataDir: string, name: string, caller?: string, extra: string[] = []): Promise<Session> {
  return mindalJson<Session>(
    dataDir,
    ['session', 'new', '--workspace', 'default', '--name', name, ...extra],
    caller ? { MINDAL_SESSION_ID: caller } : {},
  );
}

const sessions = (dataDir: string) => mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', 'default']);
/** The session rows the sidebar shows (not hidden), by name. */
const shownNames = (window: Page) => workspaceGroup(window, 'default').locator('.session:visible .session-name').allTextContents();
/** A row's name's left edge: the indent. */
const indentOf = async (row: Locator) => (await row.locator('.session-name').boundingBox())!.x;

/** shell, A (child (grandchild), second), loner: the tree the tests start from. */
async function setup(dataDir?: string): Promise<{ launch: LaunchedApp; ids: Record<string, string> }> {
  launched = await launchApp(dataDir ? { dataDir } : {});
  const launch = launched;
  const shell = await readySelectedSession(launch);
  const a = await newSession(launch.dataDir, 'A');
  const child = await newSession(launch.dataDir, 'child', a.id);
  const grandchild = await newSession(launch.dataDir, 'grandchild', child.id);
  const second = await newSession(launch.dataDir, 'second', a.id);
  const loner = await newSession(launch.dataDir, 'loner', a.id, ['--top']);
  expect([a.parent, child.parent, grandchild.parent, second.parent, loner.parent]).toEqual([null, a.id, child.id, a.id, null]);
  await expect(sessionRow(launch.window, 'loner')).toBeVisible();
  return { launch, ids: { shell, A: a.id, child: child.id, grandchild: grandchild.id, second: second.id, loner: loner.id } };
}

test('children show under their parent; folding hides them, survives a relaunch; closing the parent keeps them', async () => {
  const dataDir = tempDir('mindal-e2e-tree-');
  extraDirs.push(dataDir);
  const { launch, ids } = await setup(dataDir);
  let { window } = launch;

  // Display order, indents (14 px a level) and the fold arrows.
  expect(await shownNames(window)).toEqual(['shell', 'A', 'child', 'grandchild', 'second', 'loner']);
  const base = await indentOf(sessionRow(window, 'A'));
  expect(await indentOf(sessionRow(window, 'child'))).toBeCloseTo(base + 14, 0);
  expect(await indentOf(sessionRow(window, 'grandchild'))).toBeCloseTo(base + 28, 0);
  expect(await indentOf(sessionRow(window, 'second'))).toBeCloseTo(base + 14, 0);
  expect(await indentOf(sessionRow(window, 'loner'))).toBeCloseTo(base, 0);
  expect(await indentOf(sessionRow(window, 'shell'))).toBeCloseTo(base, 0);
  await expect(sessionRow(window, 'A').locator('.fold')).toBeVisible();
  await expect(sessionRow(window, 'child').locator('.fold')).toBeVisible();
  for (const name of ['shell', 'grandchild', 'second', 'loner']) await expect(sessionRow(window, name).locator('.fold')).toBeHidden();
  await screenshot(window, 'session-tree');

  // Fold A: its descendants hide, and A shows the status of a hidden blocked one.
  await sessionRow(window, 'A').locator('.fold').click();
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'loner']);
  await expect.poll(async () => (await sessions(dataDir)).find((s) => s.id === ids.A)?.folded).toBe(true);
  expect((await mindal(dataDir, ['status', 'set', ids.grandchild!, 'blocked'])).code).toBe(0);
  await expect(sessionRow(window, 'A').locator('.status')).toHaveText('blocked');
  await expect(sessionRow(window, 'A').locator('.fold')).toHaveText('▸');
  await screenshot(window, 'session-tree-folded');

  // Relaunch: A is still folded.
  await launch.close();
  launched = null;
  launched = await launchApp({ dataDir });
  window = launched.window;
  await expect(sessionRow(window, 'loner')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'loner']);
  await expect(sessionRow(window, 'child')).toBeHidden();

  // Unfold with the arrow: the rows come back.
  await sessionRow(window, 'A').locator('.fold').click();
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'child', 'grandchild', 'second', 'loner']);
  await expect(sessionRow(window, 'A').locator('.fold')).toHaveText('▾');

  // Close A: its children move up to A's level, in place; the grandchild stays under child.
  expect((await mindal(dataDir, ['session', 'close', ids.A!])).code).toBe(0);
  await expect(sessionRow(window, 'A')).toHaveCount(0);
  expect(await shownNames(window)).toEqual(['shell', 'child', 'grandchild', 'second', 'loner']);
  const after = await sessions(dataDir);
  expect(after.map((s) => [s.name, s.parent])).toEqual([
    ['shell', null],
    ['child', null],
    ['grandchild', ids.child],
    ['second', null],
    ['loner', null],
  ]);
  const top = await indentOf(sessionRow(window, 'shell'));
  expect(await indentOf(sessionRow(window, 'child'))).toBeCloseTo(top, 0);
  expect(await indentOf(sessionRow(window, 'second'))).toBeCloseTo(top, 0);
  expect(await indentOf(sessionRow(window, 'grandchild'))).toBeCloseTo(top + 14, 0);
  await screenshot(window, 'session-tree-parent-closed');
});

test('Cmd+J unfolds the parents of a hidden session; next/previous and Cmd+N walk the visible rows', async () => {
  const { launch, ids } = await setup();
  const { window, dataDir } = launch;
  // Fold child, then A: grandchild is two folds deep.
  await sessionRow(window, 'child').locator('.fold').click();
  await sessionRow(window, 'A').locator('.fold').click();
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'loner']);
  await sessionRow(window, 'shell').click();

  // Next / previous skip the hidden rows; Cmd+3 is the third visible row.
  await pressShortcut(window, 'Meta+Shift+BracketRight', 'Control+Tab');
  await expect.poll(() => selectedSession(window)).toBe(ids.A);
  await pressShortcut(window, 'Meta+Shift+BracketRight', 'Control+Tab');
  await expect.poll(() => selectedSession(window)).toBe(ids.loner);
  await pressShortcut(window, 'Meta+1', 'Alt+1');
  await expect.poll(() => selectedSession(window)).toBe(ids.shell);
  await pressShortcut(window, 'Meta+3', 'Alt+3');
  await expect.poll(() => selectedSession(window)).toBe(ids.loner);

  // Cmd+J reaches the hidden grandchild and unfolds both of its parents.
  expect((await mindal(dataDir, ['status', 'set', ids.grandchild!, 'done'])).code).toBe(0);
  await expect(sessionRow(window, 'A').locator('.status')).toHaveText('done');
  await pressShortcut(window, 'Meta+J', 'Control+Shift+J');
  await expect.poll(() => selectedSession(window)).toBe(ids.grandchild);
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'child', 'grandchild', 'second', 'loner']);
  const folded = (await sessions(dataDir)).filter((s) => s.folded).map((s) => s.name);
  expect(folded).toEqual([]);
  await expect(sessionRow(window, 'grandchild')).toHaveClass(/selected/);
});

test('Left and Right fold, unfold and walk the tree in the focused sidebar; a fold moves the selection up', async () => {
  const { launch, ids } = await setup();
  const { window } = launch;
  // Select grandchild, then focus the list (a workspace row click) and come back down to A.
  await sessionRow(window, 'grandchild').click();
  await workspaceGroup(window, 'default').locator('.workspace-row').click();
  await window.keyboard.press('ArrowDown'); // shell
  await window.keyboard.press('ArrowDown'); // A
  await expect.poll(() => selectedSession(window)).toBe(ids.A);
  await window.keyboard.press('ArrowLeft'); // folds A
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'loner']);
  await window.keyboard.press('ArrowRight'); // unfolds A
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'child', 'grandchild', 'second', 'loner']);
  await window.keyboard.press('ArrowRight'); // to the first child
  await expect.poll(() => selectedSession(window)).toBe(ids.child);
  await window.keyboard.press('ArrowRight'); // to grandchild
  await expect.poll(() => selectedSession(window)).toBe(ids.grandchild);
  await window.keyboard.press('ArrowRight'); // a leaf: nothing
  await window.keyboard.press('ArrowLeft'); // a leaf: to its parent
  await expect.poll(() => selectedSession(window)).toBe(ids.child);
  expect(await shownNames(window)).toEqual(['shell', 'A', 'child', 'grandchild', 'second', 'loner']);
  await window.keyboard.press('ArrowLeft'); // folds child
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'child', 'second', 'loner']);
  await window.keyboard.press('ArrowLeft'); // already folded: to its parent
  await expect.poll(() => selectedSession(window)).toBe(ids.A);
  expect(await shownNames(window)).toEqual(['shell', 'A', 'child', 'second', 'loner']);

  // Folding A with the arrow while its grandchild is selected selects A.
  await sessionRow(window, 'child').locator('.fold').click();
  await expect(sessionRow(window, 'grandchild')).toBeVisible();
  await sessionRow(window, 'grandchild').click();
  await sessionRow(window, 'A').locator('.fold').click();
  await expect.poll(() => selectedSession(window)).toBe(ids.A);
  await expect(sessionRow(window, 'A')).toHaveClass(/selected/);
});

test('closing the selected row after a folded session selects the folded row, not a hidden one', async () => {
  const { launch, ids } = await setup();
  const { window, dataDir } = launch;
  await sessionRow(window, 'A').locator('.fold').click();
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'loner']);
  await sessionRow(window, 'loner').click();
  expect((await mindal(dataDir, ['session', 'close', ids.loner!])).code).toBe(0);
  await expect(sessionRow(window, 'loner')).toHaveCount(0);
  await expect.poll(() => selectedSession(window)).toBe(ids.A);
  await expect(sessionRow(window, 'A')).toHaveClass(/selected/);
});

/**
 * Starts dragging `from` with the mouse and holds it over `to` at `fraction` of its height (the
 * drag stays open: `drop()` releases it).
 */
async function dragOver(window: Page, from: Locator, to: Locator, fraction: number): Promise<void> {
  const a = (await from.boundingBox())!;
  await window.mouse.move(a.x + 60, a.y + a.height / 2);
  await window.mouse.down();
  const b = (await to.boundingBox())!;
  const y = b.y + b.height * fraction;
  await window.mouse.move(b.x + 60, y, { steps: 5 });
  // Playwright's emulated drag sends dragover only on moves after the drag started: a few more
  // inside the target row.
  await window.mouse.move(b.x + 62, y, { steps: 2 });
}

test('dragging a session reorders it among its siblings only, with its children', async () => {
  const { launch } = await setup();
  const { window, dataDir } = launch;
  const names = async () => (await sessions(dataDir)).map((s) => s.name);
  const lines = window.locator('.session.drop-before, .session.drop-after');
  // second onto child's upper half: before child, among A's children.
  const child = sessionRow(window, 'child');
  await sessionRow(window, 'second').dragTo(child, { targetPosition: { x: 60, y: (await child.boundingBox())!.height * 0.2 } });
  await expect.poll(names).toEqual(['shell', 'A', 'second', 'child', 'grandchild', 'loner']);
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'A', 'second', 'child', 'grandchild', 'loner']);

  // A top-level row and the upper half of a row inside a sibling's block are no targets for
  // second: no line, and nothing moves.
  for (const [target, fraction] of [['loner', 0.8], ['grandchild', 0.2]] as const) {
    await dragOver(window, sessionRow(window, 'second'), sessionRow(window, target), fraction);
    await expect(sessionRow(window, 'second')).toHaveClass(/dragging/);
    await expect(lines).toHaveCount(0);
    await window.mouse.up();
    await expect(window.locator('.session.dragging')).toHaveCount(0);
    await expect.poll(names).toEqual(['shell', 'A', 'second', 'child', 'grandchild', 'loner']);
  }

  // The lower half of grandchild, the last row of child's block: after child, the line under grandchild.
  await dragOver(window, sessionRow(window, 'second'), sessionRow(window, 'grandchild'), 0.8);
  await expect(sessionRow(window, 'grandchild')).toHaveClass(/drop-after/);
  await expect(lines).toHaveCount(1);
  await window.mouse.up();
  await expect.poll(names).toEqual(['shell', 'A', 'child', 'grandchild', 'second', 'loner']);

  // shell onto A's lower half: the line goes under second, A's last visible row; shell lands after A's block.
  await dragOver(window, sessionRow(window, 'shell'), sessionRow(window, 'A'), 0.8);
  await expect(sessionRow(window, 'second')).toHaveClass(/drop-after/);
  await expect(lines).toHaveCount(1);
  await window.mouse.up();
  await expect.poll(names).toEqual(['A', 'child', 'grandchild', 'second', 'shell', 'loner']);

  // A, dragged below loner, is dimmed with its descendants and takes them along.
  await dragOver(window, sessionRow(window, 'A'), sessionRow(window, 'loner'), 0.8);
  await expect(window.locator('.session.dragging')).toHaveCount(4);
  await expect(sessionRow(window, 'loner')).toHaveClass(/drop-after/);
  await screenshot(window, 'session-tree-drag');
  await window.mouse.up();
  await expect.poll(names).toEqual(['shell', 'loner', 'A', 'child', 'grandchild', 'second']);
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'loner', 'A', 'child', 'grandchild', 'second']);
  await expect(window.locator('.session.dragging')).toHaveCount(0);
});
