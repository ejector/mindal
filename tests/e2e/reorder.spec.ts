// Reordering in the sidebar with the mouse: a workspace (with its sessions) is dragged within the
// workspace list, a session within its own workspace (to another one: move-workspace.spec.ts). The order is read back through the CLI, which
// shows the Model's order. Click, double-click rename and right-click keep working, and a drop on
// the terminal moves nothing and types nothing.
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import { launchApp, mindalJson, readySelectedSession, screenshot, sessionRow, terminalText, workspaceGroup, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** Three workspaces A (the default one, three sessions), B and C, and the first shell's ID. */
async function setup(options: { pageMenu?: boolean } = {}): Promise<{ launch: LaunchedApp; shell: string }> {
  launched = await launchApp({ env: options.pageMenu ? { MINDAL_TEST_PAGE_MENU: '1' } : {} });
  const launch = launched;
  const shell = await readySelectedSession(launch);
  const { dataDir, window } = launch;
  await mindalJson<Workspace>(dataDir, ['workspace', 'rename', 'default', 'A']);
  await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'B']);
  await mindalJson<Workspace>(dataDir, ['workspace', 'new', 'C']);
  for (const name of ['one', 'two']) await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'A', '--name', name]);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'B', '--name', 'bee']);
  await expect(sessionRow(window, 'two')).toBeVisible();
  await expect(sessionRow(window, 'bee')).toBeVisible();
  await expect(workspaceGroup(window, 'C')).toBeVisible();
  return { launch, shell };
}

const workspaceNames = async (dataDir: string) => (await mindalJson<Workspace[]>(dataDir, ['workspace', 'list'])).map((w) => w.name);
const sessionNames = async (dataDir: string, workspace: string) =>
  (await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', workspace])).map((s) => s.name);
/** The workspaces in the order the sidebar shows them. */
const shownWorkspaces = (window: Page) => window.locator('.workspace-name').allTextContents();
const shownSessions = (group: Locator) => group.locator('.session-name').allTextContents();

/** The point at the upper (0.25) or lower (0.75) part of an element. */
async function at(locator: Locator, fraction: number): Promise<{ x: number; y: number }> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height * fraction };
}

/** Presses at `start` and moves to `end` without releasing (the last small move is a dragover there). */
async function pressAndDragTo(window: Page, start: { x: number; y: number }, end: { x: number; y: number }): Promise<void> {
  await window.mouse.move(start.x, start.y);
  await window.mouse.down();
  await window.mouse.move(start.x, start.y + 10, { steps: 3 });
  await window.mouse.move(end.x, end.y, { steps: 5 });
  await window.mouse.move(end.x + 2, end.y, { steps: 2 });
}

test('dragging workspace A below C gives B, C, A and A keeps its sessions', async () => {
  const { launch } = await setup();
  const { window, dataDir } = launch;
  expect(await workspaceNames(dataDir)).toEqual(['A', 'B', 'C']);
  const from = workspaceGroup(window, 'A').locator('.workspace-row');
  const to = workspaceGroup(window, 'C').locator('.workspace-row');
  await from.dragTo(to, { targetPosition: { x: 40, y: (await to.boundingBox())!.height * 0.8 } });
  await expect.poll(() => workspaceNames(dataDir)).toEqual(['B', 'C', 'A']);
  await expect.poll(() => shownWorkspaces(window)).toEqual(['B', 'C', 'A']);
  expect(await shownSessions(workspaceGroup(window, 'A'))).toEqual(['shell', 'one', 'two']);
  expect(await sessionNames(dataDir, 'A')).toEqual(['shell', 'one', 'two']);
  expect(await sessionNames(dataDir, 'B')).toEqual(['bee']);
  // Dropped onto the upper half of a row: before it.
  const a = workspaceGroup(window, 'A').locator('.workspace-row');
  const b = workspaceGroup(window, 'B').locator('.workspace-row');
  await a.dragTo(b, { targetPosition: { x: 40, y: (await b.boundingBox())!.height * 0.2 } });
  await expect.poll(() => workspaceNames(dataDir)).toEqual(['A', 'B', 'C']);
});

test('dragging a session reorders it inside its workspace; its own workspace row is no target, another workspace takes it', async () => {
  const { launch } = await setup();
  const { window, dataDir } = launch;
  const group = workspaceGroup(window, 'A');
  const target = sessionRow(window, 'two');
  await sessionRow(window, 'shell').dragTo(target, { targetPosition: { x: 40, y: (await target.boundingBox())!.height * 0.8 } });
  await expect.poll(() => sessionNames(dataDir, 'A')).toEqual(['one', 'two', 'shell']);
  await expect.poll(() => shownSessions(group)).toEqual(['one', 'two', 'shell']);
  // Its own workspace's row is no target.
  await sessionRow(window, 'two').dragTo(group.locator('.workspace-row'));
  // A successful move after it goes through the same channel: the refused drop is over.
  const first = sessionRow(window, 'one');
  await sessionRow(window, 'shell').dragTo(first, { targetPosition: { x: 40, y: (await first.boundingBox())!.height * 0.2 } });
  await expect.poll(() => sessionNames(dataDir, 'A')).toEqual(['shell', 'one', 'two']);
  expect(await sessionNames(dataDir, 'B')).toEqual(['bee']);
  // Another workspace's session row and row are targets: the session moves there.
  const bee = sessionRow(window, 'bee');
  await sessionRow(window, 'one').dragTo(bee, { targetPosition: { x: 40, y: (await bee.boundingBox())!.height * 0.2 } });
  await expect.poll(() => sessionNames(dataDir, 'B')).toEqual(['one', 'bee']);
  await sessionRow(window, 'two').dragTo(workspaceGroup(window, 'C').locator('.workspace-row'));
  await expect.poll(() => sessionNames(dataDir, 'C')).toEqual(['two']);
  await expect.poll(() => shownSessions(group)).toEqual(['shell']);
  expect(await sessionNames(dataDir, 'A')).toEqual(['shell']);
  expect(await workspaceNames(dataDir)).toEqual(['A', 'B', 'C']);
});

test('click, double-click rename and right-click still work', async () => {
  const { launch } = await setup({ pageMenu: true });
  const { window, dataDir } = launch;
  const two = await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', 'A']);
  const twoId = two.find((s) => s.name === 'two')!.id;
  await sessionRow(window, 'two').click();
  await expect(sessionRow(window, 'two')).toHaveClass(/selected/);
  await workspaceGroup(window, 'B').locator('.workspace-row').click();
  await expect(workspaceGroup(window, 'B')).toHaveClass(/selected-workspace/);

  await sessionRow(window, 'two').dblclick();
  const input = window.locator('.session input, .workspace input').first();
  await expect(input).toBeVisible();
  await input.fill('renamed');
  await input.press('Enter');
  await expect.poll(async () => (await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', 'A'])).find((s) => s.id === twoId)?.name).toBe('renamed');

  await workspaceGroup(window, 'C').locator('.workspace-name').click({ button: 'right' });
  await expect(window.locator('.context-menu')).toBeVisible();
  await window.keyboard.press('Escape');
  await expect(window.locator('.context-menu')).toHaveCount(0);
  expect(await workspaceNames(dataDir)).toEqual(['A', 'B', 'C']);
});

test('a drop on the terminal changes nothing and types nothing; Escape cancels a drag', async () => {
  const { launch, shell } = await setup();
  const { window, dataDir } = launch;
  const before = await terminalText(window, shell);
  const row = workspaceGroup(window, 'A').locator('.workspace-row');
  await row.dragTo(window.locator('.xterm-screen').first());
  await sessionRow(window, 'one').dragTo(window.locator('.xterm-screen').first());
  // A non-file drag carrying text/plain onto the terminal: the guard must refuse it.
  const refused = await window.evaluate(() => {
    const target = document.querySelector('.xterm-screen')!;
    const result: boolean[] = [];
    for (const type of ['dragover', 'drop']) {
      const data = new DataTransfer();
      data.setData('text/plain', 'dropped-text');
      const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data });
      target.dispatchEvent(event);
      result.push(event.defaultPrevented);
    }
    return result;
  });
  expect(refused).toEqual([true, true]);
  await mindalJson<Session[]>(dataDir, ['session', 'list', '--workspace', 'A']); // a round trip
  expect(await workspaceNames(dataDir)).toEqual(['A', 'B', 'C']);
  expect(await sessionNames(dataDir, 'A')).toEqual(['shell', 'one', 'two']);
  await expect(window.locator('.dragging, .drop-before, .drop-after')).toHaveCount(0);
  expect(await terminalText(window, shell)).toBe(before);

  // Esc in the middle of a drag: nothing moves, the markers are gone.
  const start = await at(row, 0.5);
  const end = await at(workspaceGroup(window, 'C').locator('.workspace-row'), 0.8);
  await pressAndDragTo(window, start, end);
  await expect(window.locator('.drop-after')).toHaveCount(1);
  await window.keyboard.press('Escape');
  await window.mouse.up();
  await expect(window.locator('.dragging, .drop-before, .drop-after')).toHaveCount(0);
  expect(await workspaceNames(dataDir)).toEqual(['A', 'B', 'C']);
  expect(await terminalText(window, shell)).toBe(before);
});

test('screenshot of the drop indicator mid-drag', async () => {
  const { launch } = await setup();
  const { window, dataDir } = launch;
  const row = workspaceGroup(window, 'A').locator('.workspace-row');
  const start = await at(row, 0.5);
  const end = await at(workspaceGroup(window, 'C').locator('.workspace-row'), 0.8);
  await pressAndDragTo(window, start, end);
  await expect(workspaceGroup(window, 'A')).toHaveClass(/dragging/);
  // On Windows (CI) the rows can move under a still pointer during the drag (C showed drop-before
  // at 0.8 of its height), so point at C's lower part again, measured each time, until the line
  // is after C: before the screenshot and before the drop.
  const pointAfterC = () =>
    expect(async () => {
      const point = await at(workspaceGroup(window, 'C').locator('.workspace-row'), 0.8);
      await window.mouse.move(point.x + 1, point.y, { steps: 2 });
      await expect(workspaceGroup(window, 'C')).toHaveClass(/drop-after/, { timeout: 500 });
    }).toPass({ timeout: 10_000 });
  await pointAfterC();
  await screenshot(window, 'reorder-drag');
  await pointAfterC();
  await window.mouse.up();
  await expect.poll(() => workspaceNames(dataDir)).toEqual(['B', 'C', 'A']);
});
