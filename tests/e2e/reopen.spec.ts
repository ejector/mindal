// Reopen Closed Session: a session closed from the window comes back by the shortcut (Cmd+Shift+T,
// Ctrl+Alt+Shift+T off macOS) or the File menu, under its ID, at its row, selected, with its
// history, the `── reopened ·` separator and a new prompt. Close All's helpers come back with it
// in their tree; an agent's close (`mindal session close`) never comes back on the shortcut.
// Closes use the window's shortcut (with `MINDAL_TEST_AUTO_CONFIRM=1` the helpers question
// answers Close All, its default).
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  PROMPT_READ,
  readySelectedSession,
  screenshot,
  selectedSession,
  sessionRow,
  terminalText,
  windows,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

const mac = process.platform === 'darwin';
let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** `session new` in the default workspace, run as an agent in `caller` when given. */
function newSession(dataDir: string, name: string, caller?: string): Promise<Session> {
  return mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name], caller ? { MINDAL_SESSION_ID: caller } : {});
}

/** The session rows the sidebar shows, by name. */
const shownNames = (window: Page) => workspaceGroup(window, 'default').locator('.session:visible .session-name').allTextContents();

async function pressClose(window: Page): Promise<void> {
  await window.keyboard.press(mac ? 'Meta+W' : 'Control+Shift+W');
}

async function pressReopen(window: Page): Promise<void> {
  await window.keyboard.press(mac ? 'Meta+Shift+T' : 'Control+Alt+Shift+T');
}

/** Prints `<word>-42` in a session (computed by the shell, so the typed line alone never matches). */
async function printMarker(launch: LaunchedApp, session: string, word: string): Promise<void> {
  const line = `echo ${word}-${windows ? '$(40+2)' : '$((40+2))'}`;
  expect((await mindal(launch.dataDir, ['session', 'write', session, line])).code).toBe(0);
  expect((await mindal(launch.dataDir, ['session', 'press', session, 'enter'])).code).toBe(0);
  await expect
    .poll(async () => (await mindalJson<{ text: string }>(launch.dataDir, ['session', 'read', session])).text, { timeout: 10_000 })
    .toMatch(new RegExp(`^${word}-42\\s*$`, 'm'));
}

/** The terminal shows `word`'s output, then `count` reopen separators, the last one followed by a prompt. */
async function expectReopened(window: Page, session: string, word: string, count = 1): Promise<void> {
  const separator = '── reopened · \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d ──';
  await expectTerminalText(window, session, new RegExp(`^${word}-42\\s*$[\\s\\S]*${separator}[^\\S\\n]*\\n[\\s\\S]*${PROMPT_READ} ?$`, 'm'), 15_000);
  expect((await terminalText(window, session)).match(new RegExp(separator, 'g'))).toHaveLength(count);
}

/** A launched app with `shell` (selected), `a` and `b` in the default workspace, and `a` selected with its marker printed. */
async function setup(env: Record<string, string> = {}): Promise<{ launch: LaunchedApp; shell: string; a: Session; b: Session }> {
  launched = await launchApp({ env });
  const launch = launched;
  const shell = await readySelectedSession(launch);
  const a = await newSession(launch.dataDir, 'a');
  const b = await newSession(launch.dataDir, 'b');
  await sessionRow(launch.window, 'a').click();
  await expect(sessionRow(launch.window, 'a')).toHaveClass(/selected/);
  await printMarker(launch, a.id, 'marker');
  await expectTerminalText(launch.window, a.id, /^marker-42\s*$/m);
  return { launch, shell, a, b };
}

test('the shortcut reopens a session closed by the shortcut: at its row, selected, with its history and a new prompt', async () => {
  const { launch, a } = await setup();
  const { window } = launch;
  expect(await shownNames(window)).toEqual(['shell', 'a', 'b']);

  await pressClose(window);
  await expect(sessionRow(window, 'a')).toHaveCount(0);
  expect(await selectedSession(window)).not.toBe(a.id);

  await pressReopen(window);
  await expect(sessionRow(window, 'a')).toHaveClass(/selected/);
  expect(await shownNames(window)).toEqual(['shell', 'a', 'b']);
  expect(await selectedSession(window)).toBe(a.id);
  await expectReopened(window, a.id, 'marker');
  // The same session for the agents: its ID, name and folder.
  const listed = await mindalJson<Session[]>(launch.dataDir, ['session', 'list']);
  const again = listed.find((s) => s.id === a.id)!;
  expect(again).toMatchObject({ name: 'a', status: { state: 'idle' } });
  // On Windows the new shell reports its folder (OSC 7) with forward slashes.
  expect(again.cwd.replaceAll('\\', '/')).toBe(a.cwd.replaceAll('\\', '/'));
  // The terminal has the keyboard: a typed line runs there.
  await window.keyboard.type(`echo typed-${windows ? '$(40+2)' : '$((40+2))'}`);
  await window.keyboard.press('Enter');
  await expectTerminalText(window, a.id, /^typed-42\s*$/m);
  await screenshot(window, 'reopen-shortcut');
});

test('Close All on a parent with a child and a grandchild, then one reopen, brings the three back in their tree', async () => {
  launched = await launchApp();
  const launch = launched;
  const { window, dataDir } = launch;
  await readySelectedSession(launch);
  const lead = await newSession(dataDir, 'lead');
  const helper = await newSession(dataDir, 'lead-helper', lead.id);
  const subhelper = await newSession(dataDir, 'lead-subhelper', helper.id);
  await newSession(dataDir, 'after');
  await expect(sessionRow(window, 'lead-subhelper')).toBeVisible();
  await sessionRow(window, 'lead').click();
  await expect(sessionRow(window, 'lead')).toHaveClass(/selected/);

  await pressClose(window); // the helpers question's default: Close All
  for (const name of ['lead', 'lead-helper', 'lead-subhelper']) await expect(sessionRow(window, name)).toHaveCount(0);
  expect(await shownNames(window)).toEqual(['shell', 'after']);

  await pressReopen(window);
  await expect(sessionRow(window, 'lead')).toHaveClass(/selected/);
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'lead', 'lead-helper', 'lead-subhelper', 'after']);
  const parents = Object.fromEntries((await mindalJson<Session[]>(dataDir, ['session', 'list'])).map((s) => [s.id, s.parent]));
  expect(parents).toMatchObject({ [lead.id]: null, [helper.id]: lead.id, [subhelper.id]: helper.id });
  // Indented as before: each a level under its parent.
  const indent = async (name: string) => (await sessionRow(window, name).locator('.session-name').boundingBox())!.x;
  expect(await indent('lead-helper')).toBeGreaterThan(await indent('lead'));
  expect(await indent('lead-subhelper')).toBeGreaterThan(await indent('lead-helper'));
  await screenshot(window, 'reopen-tree');
});

test('close, reopen, close and reopen of the same session: the window shows it each time', async () => {
  const { launch, a } = await setup();
  const { window } = launch;
  for (const count of [1, 2]) {
    await pressClose(window);
    await expect(sessionRow(window, 'a')).toHaveCount(0);
    await pressReopen(window);
    await expect(sessionRow(window, 'a')).toHaveClass(/selected/);
    expect(await selectedSession(window)).toBe(a.id);
    // The second history holds the first reopen's separator too.
    await expectReopened(window, a.id, 'marker', count);
  }
  expect(await shownNames(window)).toEqual(['shell', 'a', 'b']);
  await screenshot(window, 'reopen-twice');
});

test('the File menu item reopens a closed session', async () => {
  const { launch, a } = await setup({ MINDAL_TEST_PAGE_MENU: '1' });
  const { window } = launch;
  await pressClose(window);
  await expect(sessionRow(window, 'a')).toHaveCount(0);

  await window.locator('.titlebar-menu-top', { hasText: /^File$/ }).click();
  const list = window.locator('.titlebar-dropdown');
  await expect(list).toHaveAttribute('aria-label', 'File');
  const entry = list.locator('.titlebar-menu-entry', { has: window.locator('.titlebar-menu-label', { hasText: /^Reopen Closed Session$/ }) });
  await expect(entry.locator('.titlebar-menu-accelerator')).toHaveText(mac ? 'Cmd+Shift+T' : 'Ctrl+Alt+Shift+T');
  await screenshot(window, 'reopen-file-menu');
  await entry.click();
  await expect(list).toHaveCount(0);

  await expect(sessionRow(window, 'a')).toHaveClass(/selected/);
  expect(await selectedSession(window)).toBe(a.id);
  await expectReopened(window, a.id, 'marker');
});

test("an agent's close between the window's close and the shortcut does not change what comes back", async () => {
  const { launch, a, b } = await setup();
  const { window, dataDir } = launch;
  await pressClose(window);
  await expect(sessionRow(window, 'a')).toHaveCount(0);
  expect((await mindal(dataDir, ['session', 'close', b.id])).code).toBe(0);
  await expect(sessionRow(window, 'b')).toHaveCount(0);

  await pressReopen(window);
  await expect(sessionRow(window, 'a')).toHaveClass(/selected/);
  await expectReopened(window, a.id, 'marker');
  // The agent's close stays closed: the shortcut has nothing more to reopen, and does nothing.
  await pressReopen(window);
  // The shortcut's reopen has settled once a reopen asked after it answers: the shortcut's key
  // handler sends its request before the key press returns, the core runs reopens one at a time,
  // in order, and the page handles the replies in order, so the shortcut's `run` (with any
  // `showError`) is done before this answer arrives. That one finds nothing either.
  expect(
    await window.evaluate(() => (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.reopenSession')),
  ).toBeNull();
  await expect(window.locator('.error-bar')).toBeHidden();
  expect(await shownNames(window)).toEqual(['shell', 'a']);
  expect(await selectedSession(window)).toBe(a.id);
  // The agent reopens its own close by its ID: after its former previous sibling at its close
  // (`shell`: `a` was closed then); the window's selection stays.
  expect((await mindal(dataDir, ['session', 'reopen', b.id])).stdout.trim()).toBe(b.id);
  await expect.poll(() => shownNames(window)).toEqual(['shell', 'b', 'a']);
  expect(await selectedSession(window)).toBe(a.id);
});
