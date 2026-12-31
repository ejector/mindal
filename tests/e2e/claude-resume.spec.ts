// The sidebar's "Claude Sessions" submenu: the page draws the context menu
// (`MINDAL_TEST_PAGE_MENU=1`), Claude Code's session files are prepared in a temp config folder
// (`CLAUDE_CONFIG_DIR`, never the real `~/.claude`) and `claude` is a fake script on PATH that
// prints a marker (`New` runs it without arguments). A click on a workspace's menu opens a new session that runs the command; a click
// on a session's menu types into an idle shell, and opens a new session when a program runs; an
// already open Claude session (its id reported through `mindal bar report`) is switched to. The
// menu opens at once with `Loading…` in the submenu: `MINDAL_TEST_CLAUDE_SESSIONS_GATE` holds the
// listing back until the test creates the gate file, and the rows then replace it in the open
// submenu.
import { chmodSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Session, Workspace } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  PROMPT_AT_END,
  readySelectedSession,
  screenshot,
  selectedSession,
  terminalText,
  sessionRow,
  tempDir,
  windows,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

// The tests that run the fake `claude` (a POSIX script) skip themselves on Windows; the menu's own
// behaviour (keys, hover, rows, scrolling) is tested everywhere.
const FAKE_CLAUDE_NEEDS_POSIX = 'the fake claude is a POSIX script';

const FIRST = 'aaaaaaaa-1111-4111-8111-111111111111';
const SECOND = 'bbbbbbbb-2222-4222-8222-222222222222';
const THIRD = 'cccccccc-3333-4333-8333-333333333333';
const FOURTH = 'eeeeeeee-4444-4444-8444-444444444444';

let launched: LaunchedApp | null = null;
let root: string | null = null;

test.afterEach(async () => {
  try {
    await launched?.close();
  } finally {
    launched = null;
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    root = null;
  }
});

/** Claude's own rule for a project's folder name (the folder is already a real path). */
function encoded(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** A session file with the given lines (objects), `ageSeconds` old. */
function writeClaudeLines(configDir: string, project: string, id: string, lines: object[], ageSeconds: number): void {
  const dir = join(configDir, 'projects', encoded(project));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  const when = (Date.now() - ageSeconds * 1000) / 1000;
  utimesSync(file, when, when);
}

/** A session with a first message and a custom title (the title wins in the menu). */
function writeClaudeSession(configDir: string, project: string, id: string, title: string, ageSeconds: number): void {
  writeClaudeLines(
    configDir,
    project,
    id,
    [
      { type: 'user', message: { role: 'user', content: 'first message of ' + title } },
      { type: 'custom-title', customTitle: title, sessionId: id },
    ],
    ageSeconds,
  );
}

/** A session with only a first message (the menu shows that message). */
function writeClaudePrompt(configDir: string, project: string, id: string, prompt: string, ageSeconds: number): void {
  writeClaudeLines(configDir, project, id, [{ type: 'user', message: { role: 'user', content: prompt } }], ageSeconds);
}

interface Prepared extends LaunchedApp {
  configDir: string;
  /** The workspace `proj` and its folder. */
  workspace: Workspace;
  project: string;
}

/**
 * The app with page-drawn menus, a fake `claude` first on PATH, a temp Claude config folder with
 * three sessions of the workspace `proj` (when `history`), and the workspace `proj` itself.
 */
async function prepare({
  history = true,
  more,
  gate,
}: {
  history?: boolean;
  more?: (configDir: string, project: string) => void;
  /** The listing waits until this file exists (`MINDAL_TEST_CLAUDE_SESSIONS_GATE`). */
  gate?: string;
} = {}): Promise<Prepared> {
  root ??= tempDir('mindal-resume-');
  const project = join(root, 'proj');
  const bin = join(root, 'bin');
  const configDir = join(root, 'claude');
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const fake = join(bin, 'claude');
  writeFileSync(fake, '#!/bin/sh\nif [ "$1" = "--resume" ]; then echo "FAKE-CLAUDE resumed $2"; else echo "FAKE-CLAUDE new"; fi\n');
  chmodSync(fake, 0o755);
  if (history) {
    // Ages well inside their buckets (minutes, hours, days), so the labels do not depend on timing.
    writeClaudeSession(configDir, project, FIRST, 'Fix the login bug', 2 * 3600);
    writeClaudeSession(configDir, project, SECOND, 'Refactor the parser', 3 * 86400);
    writeClaudeSession(configDir, project, THIRD, 'Write the docs', 30 * 60);
  }
  more?.(configDir, project);
  launched = await launchApp({
    env: {
      MINDAL_TEST_PAGE_MENU: '1',
      CLAUDE_CONFIG_DIR: configDir,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      ...(gate ? { MINDAL_TEST_CLAUDE_SESSIONS_GATE: gate } : {}),
    },
  });
  await readySelectedSession(launched);
  const workspace = await mindalJson<Workspace>(launched.dataDir, ['workspace', 'new', 'proj', '--cwd', project]);
  await expect(workspaceGroup(launched.window, 'proj')).toBeVisible();
  return { ...launched, configDir, workspace, project };
}

const contextMenu = (window: Page) => window.locator('.context-menu');
const submenu = (window: Page) => window.locator('#context-submenu-list');
/** The Claude Sessions row (a session's menu also has the Split With submenu row). */
const submenuRow = (window: Page) => contextMenu(window).locator('.menu-entry.menu-submenu', { hasText: 'Claude Sessions' });
const submenuLabels = (window: Page) => submenu(window).locator('.menu-label').allTextContents();

async function rightClickWorkspace(window: Page, name: string): Promise<void> {
  await workspaceGroup(window, name).locator('.workspace-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
  await expect(submenuRow(window)).toBeVisible();
}

async function rightClickSession(window: Page, name: string): Promise<void> {
  await sessionRow(window, name).locator('.session-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
  await expect(submenuRow(window)).toBeVisible();
}

/** The submenu's `Loading…` row (shown until main's rows arrive). */
const loadingRow = (window: Page) => submenu(window).locator('.menu-entry', { hasText: /^Loading…$/ });

/** Opens the submenu by hover and waits for it and for main's rows (no `Loading…`). */
async function openByHover(window: Page): Promise<void> {
  await submenuRow(window).hover();
  await expect(submenu(window)).toBeVisible();
  await expect(loadingRow(window)).toHaveCount(0);
}

async function clickClaude(window: Page, title: string): Promise<void> {
  await submenu(window).locator('.menu-entry', { hasText: title }).click();
  await expect(contextMenu(window)).toHaveCount(0);
}

const sessionsOf = (dataDir: string) => mindalJson<Session[]>(dataDir, ['session', 'list']);

/** How long the page waits before a hover closes or opens a submenu (`HOVER_DELAY_MS` in popup-menu.ts). */
const HOVER_DELAY_MS = 250;

/** Checks `check` every 50 ms for `ms`: for "nothing happens" (a state that must stay). */
async function staysFor(ms: number, check: () => Promise<void>): Promise<void> {
  const end = Date.now() + ms;
  do {
    await check();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
}

/** The session ids now, to find the one a click added. */
async function sessionIds(dataDir: string): Promise<Set<string>> {
  return new Set((await sessionsOf(dataDir)).map((s) => s.id));
}

/** Waits for one more session than `before` and returns it. */
async function addedSession(dataDir: string, before: Set<string>): Promise<Session> {
  let added: Session[] = [];
  await expect
    .poll(async () => {
      added = (await sessionsOf(dataDir)).filter((s) => !before.has(s.id));
      return added.length;
    })
    .toBe(1);
  return added[0]!;
}

test('the submenu opens by keys and by hover, a diagonal move keeps it, and it shows the rows', async () => {
  const { window } = await prepare();
  await rightClickWorkspace(window, 'proj');
  await expect(submenu(window)).toHaveCount(0);

  // Keys: Down to the submenu row (after New Session, Rename, Close Workspace), Right opens it.
  await expect(contextMenu(window)).toBeFocused();
  await window.keyboard.press('ArrowDown');
  await window.keyboard.press('ArrowDown');
  await window.keyboard.press('ArrowDown');
  await window.keyboard.press('ArrowDown');
  await expect(submenuRow(window)).toHaveClass(/active/);
  await window.keyboard.press('ArrowRight');
  await expect(submenu(window)).toBeVisible();
  await window.keyboard.press('ArrowLeft');
  await expect(submenu(window)).toHaveCount(0);
  await expect(contextMenu(window)).toBeVisible();
  await window.keyboard.press('Escape');
  await expect(contextMenu(window)).toHaveCount(0);

  // Hover: the submenu opens after a short wait; newest first, with ages.
  await rightClickWorkspace(window, 'proj');
  await openByHover(window);
  expect(await submenuLabels(window)).toEqual(['New', 'Write the docs · 30m ago', 'Fix the login bug · 2h ago', 'Refactor the parser · 3d ago']);
  await expect(contextMenu(window).locator('.menu-entry.menu-submenu .menu-label')).toHaveText('Claude Sessions');
  await screenshot(window, 'claude-resume-submenu');

  const sibling = contextMenu(window).locator('.menu-entry', { hasText: 'Close Workspace' });
  const rowBox = (await submenuRow(window).boundingBox())!;
  const siblingBox = (await sibling.boundingBox())!;
  const targetBox = (await submenu(window).locator('.menu-entry').last().boundingBox())!;
  const middle = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  // A diagonal: straight from the submenu row to the submenu's last row. Some points fall below the
  // parent list, so the close scheduled by its pointerleave has to be cancelled by the submenu's
  // pointerenter.
  await window.mouse.move(middle(rowBox).x, middle(rowBox).y);
  await window.mouse.move(middle(targetBox).x, middle(targetBox).y, { steps: 5 });
  await staysFor(HOVER_DELAY_MS * 2, () => expect(submenu(window)).toBeVisible());
  await expect(submenu(window).locator('.menu-entry.active')).toHaveText(/Refactor the parser/);

  // A detour over a sibling row (Close Workspace sits above the submenu row) and back within the
  // hover delay keeps the submenu open too.
  await window.mouse.move(middle(rowBox).x, middle(rowBox).y);
  await window.mouse.move(middle(siblingBox).x, middle(siblingBox).y, { steps: 3 });
  await window.mouse.move(middle(rowBox).x, middle(rowBox).y, { steps: 3 });
  await staysFor(HOVER_DELAY_MS * 2, () => expect(submenu(window)).toBeVisible());

  // Staying on the sibling row past the delay closes it.
  await window.mouse.move(middle(siblingBox).x, middle(siblingBox).y, { steps: 3 });
  await expect(submenu(window)).toHaveCount(0);
  await window.keyboard.press('Escape');
});

test('the menu opens at once with Loading… in the submenu, and the rows replace it while it is open', async () => {
  root = tempDir('mindal-resume-');
  const gate = join(root, 'gate');
  const { window, dataDir, workspace } = await prepare({ gate });
  // The listing is held back: the menu is shown all the same.
  await rightClickWorkspace(window, 'proj');
  await submenuRow(window).hover();
  await expect(submenu(window)).toBeVisible();
  expect(await submenuLabels(window)).toEqual(['New', 'Loading…']);
  await expect(loadingRow(window)).toHaveClass(/disabled/);
  await expect(submenu(window).locator('.menu-separator')).toHaveCount(1);
  await screenshot(window, 'claude-loading');
  // Still loading a while later: there is no time limit.
  await staysFor(500, () => expect(loadingRow(window)).toHaveCount(1));

  // The listing goes on: the rows replace `Loading…` in the open submenu.
  writeFileSync(gate, '');
  await expect.poll(() => submenuLabels(window)).toEqual(['New', 'Write the docs · 30m ago', 'Fix the login bug · 2h ago', 'Refactor the parser · 3d ago']);
  await expect(submenu(window)).toBeVisible();
  await screenshot(window, 'claude-loading-rows');

  // A row picked resumes as usual.
  if (windows) {
    await window.keyboard.press('Escape');
    return;
  }
  const before = await sessionIds(dataDir);
  await clickClaude(window, 'Fix the login bug');
  const added = await addedSession(dataDir, before);
  expect(added.workspace).toBe(workspace.id);
  await expectTerminalText(window, added.id, new RegExp(`FAKE-CLAUDE resumed ${FIRST}`));
});

test('a submenu on the left of its menu stays there, under the pointer, when the rows arrive', async () => {
  root = tempDir('mindal-resume-');
  const gate = join(root, 'gate');
  const { window } = await prepare({ gate });
  // The widest sidebar (the terminal keeps 300 px), and the menu opened at its right edge: no room
  // for the submenu on the menu's right.
  const sash = (await window.locator('#sidebar-sash').boundingBox())!;
  const width = await window.evaluate(() => document.documentElement.clientWidth);
  await window.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
  await window.mouse.down();
  await window.mouse.move(width - 250, sash.y + sash.height / 2, { steps: 5 });
  await window.mouse.up();
  const row = (await workspaceGroup(window, 'proj').locator('.workspace-row').boundingBox())!;
  expect(row.x + row.width).toBeGreaterThan(width - 320);
  await window.mouse.click(row.x + row.width - 8, row.y + row.height / 2, { button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
  await submenuRow(window).hover();
  await expect(submenu(window)).toBeVisible();
  const parent = (await contextMenu(window).boundingBox())!;
  const left = (await submenu(window).boundingBox())!;
  // On the left: its right edge overlaps the menu's left edge.
  expect(left.x + left.width).toBeLessThan(parent.x + 10);

  // The pointer rests on `Loading…` while the rows arrive.
  const loading = (await loadingRow(window).boundingBox())!;
  const pointer = { x: loading.x + loading.width / 2, y: loading.y + loading.height / 2 };
  await window.mouse.move(pointer.x, pointer.y, { steps: 3 });
  writeFileSync(gate, '');
  await expect(submenu(window).locator('.menu-entry')).toHaveCount(4);
  await staysFor(HOVER_DELAY_MS * 2, () => expect(submenu(window)).toBeVisible());
  const filled = (await submenu(window).boundingBox())!;
  // The same side: the right edge still next to the menu's left edge, grown to the left.
  expect(Math.abs(filled.x + filled.width - (left.x + left.width))).toBeLessThanOrEqual(1);
  expect(filled.width).toBeGreaterThanOrEqual(left.width);
  expect(filled.y).toBeCloseTo(left.y, 0);
  // The pointer is still inside the submenu.
  expect(pointer.x).toBeGreaterThan(filled.x);
  expect(pointer.x).toBeLessThan(filled.x + filled.width);
  expect(pointer.y).toBeGreaterThan(filled.y);
  expect(pointer.y).toBeLessThan(filled.y + filled.height);
  await screenshot(window, 'claude-loading-left');
  await window.keyboard.press('Escape');
});

test('a workspace click opens a new session that runs the resume command', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir, workspace } = await prepare();
  const before = await sessionIds(dataDir);
  await rightClickWorkspace(window, 'proj');
  await openByHover(window);
  await clickClaude(window, 'Fix the login bug');
  const added = await addedSession(dataDir, before);
  expect(added.workspace).toBe(workspace.id);
  await expect.poll(() => selectedSession(window)).toBe(added.id);
  await expectTerminalText(window, added.id, new RegExp(`FAKE-CLAUDE resumed ${FIRST}`));
});

test("a session's menu types into an idle shell, and opens a new session while a program runs", async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir, configDir, project, workspace } = await prepare();
  const idle = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'proj', '--name', 'idle']);
  await expect(sessionRow(window, 'idle')).toBeVisible();
  await sessionRow(window, 'idle').click();
  await expectTerminalText(window, idle.id, PROMPT_AT_END);
  const count = (await sessionsOf(dataDir)).length;

  await rightClickSession(window, 'idle');
  await openByHover(window);
  await clickClaude(window, 'Refactor the parser');
  await expectTerminalText(window, idle.id, new RegExp(`FAKE-CLAUDE resumed ${SECOND}`));
  expect(await sessionsOf(dataDir)).toHaveLength(count);

  // The shell moves into a subfolder (reported by OSC 7) that has its own Claude session; then a
  // program runs.
  const sub = join(project, 'sub');
  mkdirSync(sub, { recursive: true });
  writeClaudeSession(configDir, sub, FOURTH, 'Sub folder work', 10 * 60);
  expect((await mindal(dataDir, ['session', 'write', idle.id, `cd '${sub}'`])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', idle.id, 'enter'])).code).toBe(0);
  await expect.poll(async () => (await sessionsOf(dataDir)).find((s) => s.id === idle.id)?.cwd).toBe(sub);
  expect((await mindal(dataDir, ['session', 'write', idle.id, 'echo started; sleep 100'])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', idle.id, 'enter'])).code).toBe(0);
  await expectTerminalText(window, idle.id, /^started$/m);
  // A new session in the same workspace, with the clicked session's folder (not the workspace's);
  // the menu lists that folder's Claude sessions.
  const before = await sessionIds(dataDir);
  await rightClickSession(window, 'idle');
  await openByHover(window);
  expect(await submenuLabels(window)).toEqual(['New', 'Sub folder work · 10m ago']);
  await clickClaude(window, 'Sub folder work');
  const fresh = await addedSession(dataDir, before);
  expect(fresh.workspace).toBe(idle.workspace);
  expect(fresh.cwd).toBe(sub);
  expect(fresh.cwd).not.toBe(workspace.cwd);
  await expect.poll(() => selectedSession(window)).toBe(fresh.id);
  await expectTerminalText(window, fresh.id, new RegExp(`FAKE-CLAUDE resumed ${FOURTH}`));
  // The running program was left alone: nothing was typed into its session.
  await staysFor(1000, async () => expect(await terminalText(window, idle.id)).not.toContain(`--resume ${THIRD}`));
});

test('an already open Claude session is switched to, nothing is typed', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir } = await prepare();
  const open = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'proj', '--name', 'open']);
  const other = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'proj', '--name', 'other']);
  await expect(sessionRow(window, 'other')).toBeVisible();
  await sessionRow(window, 'open').click();
  await expectTerminalText(window, open.id, PROMPT_AT_END);
  expect((await mindal(dataDir, ['session', 'write', open.id, 'echo running; sleep 100'])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', open.id, 'enter'])).code).toBe(0);
  await expectTerminalText(window, open.id, /^running$/m);
  // Claude's status line reports its session id from inside that session.
  const env = claudeEnv(join(dataDir, 'claude-report'), { MINDAL_SESSION_ID: open.id });
  expect(await mindal(dataDir, ['bar', 'report'], env, JSON.stringify({ session_id: SECOND, model: { display_name: 'Opus' } }))).toEqual({
    code: 0,
    stdout: '',
    stderr: '',
  });

  await sessionRow(window, 'other').click();
  await expect.poll(() => selectedSession(window)).toBe(other.id);
  const count = (await sessionsOf(dataDir)).length;
  await rightClickSession(window, 'other');
  await openByHover(window);
  await clickClaude(window, 'Refactor the parser');
  await expect.poll(() => selectedSession(window)).toBe(open.id);
  expect(await sessionsOf(dataDir)).toHaveLength(count);
  // Typing, had there been any, happens in the background after the click: a marker written to the
  // other session afterwards shows that time has passed, then neither session holds the command.
  expect((await mindal(dataDir, ['session', 'write', other.id, 'echo later-marker'])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', other.id, 'enter'])).code).toBe(0);
  await expectTerminalText(window, other.id, /^later-marker$/m);
  await staysFor(1000, async () => {
    for (const id of [open.id, other.id]) {
      const text = await terminalText(window, id);
      expect(text).not.toContain('claude --resume');
      expect(text).not.toContain('FAKE-CLAUDE');
    }
  });
});

test('titles: a long first message is cut to 60 characters, a custom title beats the first message', async () => {
  const long = 'abcdefghi '.repeat(10).trim();
  const { window } = await prepare({
    history: false,
    more: (configDir, project) => {
      writeClaudePrompt(configDir, project, FIRST, long, 20 * 60);
      writeClaudeSession(configDir, project, SECOND, 'The chosen title', 40 * 60);
    },
  });
  await rightClickWorkspace(window, 'proj');
  await openByHover(window);
  const labels = await submenuLabels(window);
  expect(labels).toEqual(['New', `${long.slice(0, 59)}… · 20m ago`, 'The chosen title · 40m ago']);
  expect(labels[1]!.split(' · ')[0]).toHaveLength(60);
});

test('a long list is as tall as ten rows, scrolls by the wheel, and keys bring the active row into view', async () => {
  const total = 15;
  const { window } = await prepare({
    history: false,
    more: (configDir, project) => {
      for (let n = 1; n <= total; n++) {
        const id = `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`;
        writeClaudeSession(configDir, project, id, `Session ${String(n).padStart(2, '0')}`, n * 60 * 5);
      }
    },
  });
  await rightClickWorkspace(window, 'proj');
  await openByHover(window);
  await expect(submenu(window).locator('.menu-entry')).toHaveCount(total + 1); // New and the rows

  const metrics = () =>
    submenu(window).evaluate((el) => ({ height: el.getBoundingClientRect().height, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  const first = await metrics();
  expect(first.height).toBeGreaterThan(200);
  expect(first.height).toBeLessThanOrEqual(252);
  expect(first.scrollHeight).toBeGreaterThan(first.clientHeight);
  expect(first.scrollTop).toBe(0);
  await screenshot(window, 'claude-resume-submenu-scroll');

  // The wheel over the submenu scrolls it.
  const box = (await submenu(window).boundingBox())!;
  await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await window.mouse.wheel(0, 200);
  await expect.poll(async () => (await metrics()).scrollTop).toBeGreaterThan(0);
  await window.mouse.wheel(0, -1000);
  await expect.poll(async () => (await metrics()).scrollTop).toBe(0);
  expect((await metrics()).height).toBe(first.height);

  // Keys: the keyboard stays on the main list; Down, Right opens the submenu, End reaches the last row.
  await window.keyboard.press('Escape'); // closes the submenu first
  await expect(submenu(window)).toHaveCount(0);
  await window.keyboard.press('Escape');
  await expect(contextMenu(window)).toHaveCount(0);
  await rightClickWorkspace(window, 'proj');
  for (let n = 0; n < 4; n++) await window.keyboard.press('ArrowDown');
  await expect(submenuRow(window)).toHaveClass(/active/);
  await window.keyboard.press('ArrowRight');
  await expect(submenu(window)).toBeVisible();
  await expect(submenu(window).locator('.menu-entry')).toHaveCount(total + 1);
  await window.keyboard.press('End');
  const last = submenu(window).locator('.menu-entry').last();
  await expect(last).toHaveClass(/active/);
  await expect
    .poll(async () => {
      const list = (await submenu(window).boundingBox())!;
      const row = (await last.boundingBox())!;
      return row.y >= list.y - 1 && row.y + row.height <= list.y + list.height + 1;
    })
    .toBe(true);
  expect((await metrics()).scrollTop).toBeGreaterThan(0);
  // Home brings the first row back into view.
  await window.keyboard.press('Home');
  const firstRow = submenu(window).locator('.menu-entry').first();
  await expect(firstRow).toHaveClass(/active/);
  await expect
    .poll(async () => {
      const list = (await submenu(window).boundingBox())!;
      const row = (await firstRow.boundingBox())!;
      return row.y >= list.y - 1 && row.y + row.height <= list.y + list.height + 1;
    })
    .toBe(true);

  // The pointer rests on a row while the keys go on past the visible ones: the list scrolls under it.
  const rowBox = (await submenu(window).locator('.menu-entry').nth(2).boundingBox())!;
  await window.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2, { steps: 3 });
  await window.mouse.move(rowBox.x + rowBox.width / 2 + 5, rowBox.y + rowBox.height / 2);
  const entries = submenu(window).locator('.menu-entry');
  await expect(entries.nth(2)).toHaveClass(/active/);
  for (let n = 3; n <= total; n++) {
    await window.keyboard.press('ArrowDown');
    // Two frames: the row that came under the pointer hears of it in the next one.
    await window.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await entries.evaluateAll((rows) => rows.findIndex((row) => row.classList.contains('active')))).toBe(n);
  }
  expect((await metrics()).scrollTop).toBeGreaterThan(0);
  await window.keyboard.press('Escape');
});

test('without Claude history the submenu holds only New, and New opens a session running claude', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir, workspace } = await prepare({ history: false });
  const before = await sessionIds(dataDir);
  await rightClickWorkspace(window, 'proj');
  await openByHover(window);
  expect(await submenuLabels(window)).toEqual(['New']);
  await expect(submenu(window).locator('.menu-separator')).toHaveCount(0);
  await screenshot(window, 'claude-new-only');
  await clickClaude(window, 'New');
  const added = await addedSession(dataDir, before);
  expect(added.workspace).toBe(workspace.id);
  await expect.poll(() => selectedSession(window)).toBe(added.id);
  await expectTerminalText(window, added.id, /^FAKE-CLAUDE new$/m);
  expect(await terminalText(window, added.id)).not.toContain('resumed');
});
