// The sidebar's "Recent Claude sessions" submenu: the page draws the context menu
// (`MINDAL_TEST_PAGE_MENU=1`), Claude Code's session files are prepared in a temp config folder
// (`CLAUDE_CONFIG_DIR`, never the real `~/.claude`) and `claude` is a fake script on PATH that
// prints a marker. A click on a workspace's menu opens a new session that runs the command; a click
// on a session's menu types into an idle shell, and opens a new session when a program runs; an
// already open Claude session (its id reported through `mindal bar report`) is switched to.
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  readySelectedSession,
  screenshot,
  selectedSession,
  sessionRow,
  tempDir,
  windows,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

test.skip(windows, 'the fake claude is a POSIX script');

const FIRST = 'aaaaaaaa-1111-4111-8111-111111111111';
const SECOND = 'bbbbbbbb-2222-4222-8222-222222222222';
const THIRD = 'cccccccc-3333-4333-8333-333333333333';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

/** Claude's own rule for a project's folder name (the folder is already a real path). */
function encoded(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function writeClaudeSession(configDir: string, project: string, id: string, title: string, ageSeconds: number): void {
  const dir = join(configDir, 'projects', encoded(project));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'first message of ' + title } }),
      JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }),
    ].join('\n') + '\n',
  );
  const when = (Date.now() - ageSeconds * 1000) / 1000;
  utimesSync(file, when, when);
}

/**
 * The app with page-drawn menus, a fake `claude` first on PATH, a temp Claude config folder with
 * three sessions of the workspace `proj` (when `history`), and the workspace `proj` itself.
 */
async function prepare({ history = true } = {}): Promise<LaunchedApp> {
  const root = tempDir('mindal-resume-');
  const project = join(root, 'proj');
  const bin = join(root, 'bin');
  const configDir = join(root, 'claude');
  mkdirSync(project, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const fake = join(bin, 'claude');
  writeFileSync(fake, '#!/bin/sh\necho "FAKE-CLAUDE resumed $2"\n');
  chmodSync(fake, 0o755);
  if (history) {
    writeClaudeSession(configDir, project, FIRST, 'Fix the login bug', 2 * 3600);
    writeClaudeSession(configDir, project, SECOND, 'Refactor the parser', 3 * 86400);
    writeClaudeSession(configDir, project, THIRD, 'Write the docs', 60);
  }
  launched = await launchApp({
    env: {
      MINDAL_TEST_PAGE_MENU: '1',
      CLAUDE_CONFIG_DIR: configDir,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
  await readySelectedSession(launched);
  await mindalJson(launched.dataDir, ['workspace', 'new', 'proj', '--cwd', project]);
  await expect(workspaceGroup(launched.window, 'proj')).toBeVisible();
  return launched;
}

const contextMenu = (window: Page) => window.locator('.context-menu');
const submenu = (window: Page) => window.locator('#context-submenu-list');
const submenuRow = (window: Page) => contextMenu(window).locator('.menu-entry.menu-submenu');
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

/** Opens the submenu by hover and waits for it. */
async function openByHover(window: Page): Promise<void> {
  await submenuRow(window).hover();
  await expect(submenu(window)).toBeVisible();
}

async function clickClaude(window: Page, title: string): Promise<void> {
  await submenu(window).locator('.menu-entry', { hasText: title }).click();
  await expect(contextMenu(window)).toHaveCount(0);
}

const sessionsOf = (dataDir: string) => mindalJson<Session[]>(dataDir, ['session', 'list']);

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
  await submenuRow(window).hover();
  await expect(submenu(window)).toBeVisible();
  expect(await submenuLabels(window)).toEqual(['Write the docs · 1m ago', 'Fix the login bug · 2h ago', 'Refactor the parser · 3d ago']);
  await screenshot(window, 'claude-resume-submenu');

  // A diagonal move from the row to the last row of the submenu passes over the parent's other
  // rows: the submenu stays open.
  const from = (await submenuRow(window).boundingBox())!;
  const to = (await submenu(window).locator('.menu-entry').last().boundingBox())!;
  await window.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await window.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await window.waitForTimeout(500);
  await expect(submenu(window)).toBeVisible();
  await expect(submenu(window).locator('.menu-entry.active')).toHaveText(/Refactor the parser/);
  await window.keyboard.press('Escape');
});

test('a workspace click opens a new session that runs the resume command', async () => {
  const { window, dataDir } = await prepare();
  const before = (await sessionsOf(dataDir)).length;
  await rightClickWorkspace(window, 'proj');
  await openByHover(window);
  await clickClaude(window, 'Fix the login bug');
  await expect.poll(async () => (await sessionsOf(dataDir)).length).toBe(before + 1);
  const selected = (await selectedSession(window))!;
  await expectTerminalText(window, selected, new RegExp(`FAKE-CLAUDE resumed ${FIRST}`));
});

test("a session's menu types into an idle shell, and opens a new session while a program runs", async () => {
  const { window, dataDir } = await prepare();
  const idle = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'proj', '--name', 'idle']);
  await expect(sessionRow(window, 'idle')).toBeVisible();
  await sessionRow(window, 'idle').click();
  await expectTerminalText(window, idle.id, /\$ $/);
  const count = (await sessionsOf(dataDir)).length;

  await rightClickSession(window, 'idle');
  await openByHover(window);
  await clickClaude(window, 'Refactor the parser');
  await expectTerminalText(window, idle.id, new RegExp(`FAKE-CLAUDE resumed ${SECOND}`));
  expect(await sessionsOf(dataDir)).toHaveLength(count);

  // A program runs: a new session in the same workspace.
  expect((await mindal(dataDir, ['session', 'write', idle.id, 'echo started; sleep 100'])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', idle.id, 'enter'])).code).toBe(0);
  await expectTerminalText(window, idle.id, /^started$/m);
  await rightClickSession(window, 'idle');
  await openByHover(window);
  await clickClaude(window, 'Write the docs');
  await expect.poll(async () => (await sessionsOf(dataDir)).length).toBe(count + 1);
  await expect.poll(async () => (await selectedSession(window)) !== idle.id).toBe(true);
  const fresh = (await selectedSession(window))!;
  await expectTerminalText(window, fresh, new RegExp(`FAKE-CLAUDE resumed ${THIRD}`));
  // The running program was left alone.
  await expectTerminalText(window, idle.id, /^started$/m);
});

test('an already open Claude session is switched to, nothing is typed', async () => {
  const { window, dataDir } = await prepare();
  const open = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'proj', '--name', 'open']);
  await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'proj', '--name', 'other']);
  await expect(sessionRow(window, 'other')).toBeVisible();
  await sessionRow(window, 'open').click();
  await expectTerminalText(window, open.id, /\$ $/);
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
  await expect.poll(() => selectedSession(window)).not.toBe(open.id);
  const count = (await sessionsOf(dataDir)).length;
  await rightClickSession(window, 'other');
  await openByHover(window);
  await clickClaude(window, 'Refactor the parser');
  await expect.poll(() => selectedSession(window)).toBe(open.id);
  expect(await sessionsOf(dataDir)).toHaveLength(count);
  expect((await mindal(dataDir, ['session', 'read', open.id])).stdout).not.toContain('FAKE-CLAUDE');
});

test('without Claude history the menu has no submenu', async () => {
  const { window } = await prepare({ history: false });
  await workspaceGroup(window, 'proj').locator('.workspace-name').click({ button: 'right' });
  await expect(contextMenu(window)).toBeVisible();
  await expect(contextMenu(window).locator('.menu-entry').first()).toBeVisible();
  await expect(submenuRow(window)).toHaveCount(0);
  await expect(contextMenu(window).locator('.menu-separator')).toHaveCount(0);
});
