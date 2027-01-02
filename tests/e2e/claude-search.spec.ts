// The search in Claude conversations (Cmd+Shift+F / Ctrl+Shift+F). Claude Code's conversation
// files are prepared in a temp config folder (`CLAUDE_CONFIG_DIR`, never the real `~/.claude`), and
// `claude` is a fake script first on PATH that prints its arguments and folder, then reads lines
// until `quit`, so a session shows what was typed into it. The files are hashed before the app
// starts and compared after every test: Mindal only reads them. That the keyboard is in the field
// is checked by typing: the text is in the field and in no terminal.
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { ClaudeSearchUpdate, Session, Workspace } from '../../src/core/protocol';
import { CLAUDE_SEARCH_CHANNEL } from '../../src/preload/messages';
import { claudeEnv } from '../test-env';
import {
  expectTerminalText,
  hiddenWindows,
  launchApp,
  literal,
  mac,
  mindal,
  mindalJson,
  NEEDS_REAL_WINDOWS,
  pressShortcut,
  PROMPT_AT_END,
  readySelectedSession,
  removeTempDir,
  screenshot,
  selectedSession,
  sessionRow,
  tempDir,
  terminalText,
  typeCommand,
  viewerFrame,
  viewerState,
  windows,
  workspaceGroup,
  type LaunchedApp,
} from './helpers';

const FAKE_CLAUDE_NEEDS_POSIX = 'the fake claude is a POSIX script';

const LIGHTHOUSE = 'aaaaaaaa-1111-4111-8111-111111111111';
const KEEPER = 'bbbbbbbb-2222-4222-8222-222222222222';
const BOATS = 'cccccccc-3333-4333-8333-333333333333';
const GONE = 'dddddddd-4444-4444-8444-444444444444';

const HINT = 'Searches what you and Claude wrote, in every project';

let launched: LaunchedApp | null = null;
let root: string | null = null;
/** The prepared files' hashes before the app started. */
let hashes: Record<string, string> | null = null;

test.afterEach(async () => {
  try {
    await launched?.close();
    if (root && hashes) expect(hashesIn(join(root, 'claude'))).toEqual(hashes);
  } finally {
    launched = null;
    hashes = null;
    if (root) removeTempDir(root);
    root = null;
  }
});

/** Every file under `dir` with the hash of its bytes. */
function hashesIn(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => statSync(join(dir, name)).isFile());
  return Object.fromEntries(files.sort().map((name) => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));
}

/** Claude's own rule for a project's folder name (the folder is already a real path). */
const encoded = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

interface Said {
  who: 'user' | 'assistant';
  text: string;
}

/** A conversation of the folder `project` with a title, `ageSeconds` old. */
function writeConversation(configDir: string, project: string, id: string, title: string, said: Said[], ageSeconds: number): void {
  const dir = join(configDir, 'projects', encoded(project));
  mkdirSync(dir, { recursive: true });
  const time = Date.now() - ageSeconds * 1000;
  const lines = [
    ...said.map(({ who, text }) => ({
      type: who,
      cwd: project,
      sessionId: id,
      timestamp: new Date(time).toISOString(),
      message: { role: who, content: who === 'user' ? text : [{ type: 'text', text }] },
    })),
    { type: 'custom-title', customTitle: title, sessionId: id },
  ];
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  utimesSync(file, time / 1000, time / 1000);
}

/** A message more at the end of a prepared conversation, as Claude Code adds it. */
function appendMessage(configDir: string, project: string, id: string, text: string): void {
  const name = join('projects', encoded(project), `${id}.jsonl`);
  const line = { type: 'user', cwd: project, sessionId: id, timestamp: new Date().toISOString(), message: { role: 'user', content: text } };
  appendFileSync(join(configDir, name), JSON.stringify(line) + '\n');
  hashes![name] = createHash('sha256').update(readFileSync(join(configDir, name))).digest('hex');
}

interface Prepared extends LaunchedApp {
  configDir: string;
  /** The folders of the workspaces `harbour` and `island`. */
  harbour: string;
  island: string;
  workspaces: { harbour: Workspace; island: Workspace };
}

/**
 * The app with a fake `claude` first on PATH, the workspaces `harbour` and `island` and four
 * conversations: two of the harbour's folder, one of the island's, one of a removed folder under
 * the harbour's. The default workspace's session is selected.
 */
async function prepare(more?: (configDir: string, harbour: string) => void, env: Record<string, string> = {}): Promise<Prepared> {
  root = tempDir('mindal-search-');
  const configDir = join(root, 'claude');
  const harbour = join(root, 'harbour');
  const island = join(root, 'island');
  const bin = join(root, 'bin');
  for (const dir of [configDir, harbour, island, bin]) mkdirSync(dir, { recursive: true });
  const fake = join(bin, 'claude');
  writeFileSync(fake, '#!/bin/sh\necho "FAKE-CLAUDE $* in $(pwd)"\nwhile read -r line; do [ "$line" = quit ] && exit; echo "READ $line"; done\n');
  chmodSync(fake, 0o755);
  // Ages well inside their buckets, so the labels do not depend on timing.
  writeConversation(
    configDir,
    harbour,
    LIGHTHOUSE,
    'Paint the lighthouse',
    [
      { who: 'user', text: 'What colour should the lighthouse be?' },
      { who: 'assistant', text: 'Red and white stripes: a lantern room in <b>dark green</b> would be hard to see from the sea at dusk.' },
    ],
    2 * 3600,
  );
  writeConversation(
    configDir,
    island,
    KEEPER,
    'Расписание смотрителя',
    [{ who: 'user', text: 'Кто зажигает маяк зимой?\nСмотритель приплывает на лодке, а фонарь (lantern) горит всю ночь.' }],
    3 * 86400,
  );
  writeConversation(configDir, harbour, BOATS, 'Count the boats', [{ who: 'user', text: 'How many boats are in the harbour?' }], 30 * 60);
  writeConversation(
    configDir,
    join(harbour, 'removed-worktree'),
    GONE,
    'Repair the foghorn',
    [{ who: 'assistant', text: 'The foghorn needs a new membrane.' }],
    5 * 3600,
  );
  more?.(configDir, harbour);
  hashes = hashesIn(configDir);
  launched = await launchApp({
    env: {
      MINDAL_TEST_PAGE_MENU: '1',
      CLAUDE_CONFIG_DIR: configDir,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      ...env,
    },
  });
  const shell = await readySelectedSession(launched);
  const workspace = (name: string, cwd: string) => mindalJson<Workspace>(launched!.dataDir, ['workspace', 'new', name, '--cwd', cwd]);
  const workspaces = { harbour: await workspace('harbour', harbour), island: await workspace('island', island) };
  await expect(workspaceGroup(launched.window, 'island')).toBeVisible();
  expect(await selectedSession(launched.window)).toBe(shell);
  return { ...launched, configDir, harbour, island, workspaces };
}

const panel = (window: Page) => window.locator('.claude-search');
const field = (window: Page) => window.locator('.claude-search-field');
const rows = (window: Page) => window.locator('.claude-search-row');
const titles = (window: Page) => window.locator('.claude-search-title').allTextContents();
const status = (window: Page) => window.locator('.claude-search-status');
const rowOf = (window: Page, title: string) => rows(window).filter({ has: window.locator('.claude-search-title', { hasText: title }) });

async function openSearch(window: Page): Promise<void> {
  await pressShortcut(window, 'Meta+Shift+F', 'Control+Shift+F');
  await expect(panel(window)).toBeVisible();
  await expect(field(window)).toBeFocused();
}

/** Waits until the list shows the latest words' rows: an older query's stay, dimmed, until then. */
async function settled(window: Page): Promise<void> {
  await expect
    .poll(() => window.evaluate(() => (window as unknown as { mindalDebug: { claudeSearch(): { stale: boolean } } }).mindalDebug.claudeSearch().stale))
    .toBe(false);
}

/** Types words and waits for the end of their search. */
async function search(window: Page, words: string, expected: string): Promise<void> {
  await window.keyboard.type(words);
  await expect(field(window)).toHaveValue(words);
  await settled(window);
  await expect(status(window)).toHaveText(expected);
}

/** Whether the keyboard focus is in the session's terminal (its xterm.js text area). */
function terminalFocused(window: Page, session: string): Promise<boolean> {
  return window.evaluate((id) => document.querySelector(`.terminal-view[data-session="${id}"]`)?.contains(document.activeElement) ?? false, session);
}

const sessionsOf = (dataDir: string) => mindalJson<Session[]>(dataDir, ['session', 'list']);

/** Waits for the one session that is not in `before`. */
async function addedSession(dataDir: string, before: Session[]): Promise<Session> {
  const known = new Set(before.map((s) => s.id));
  let added: Session[] = [];
  await expect
    .poll(async () => {
      added = (await sessionsOf(dataDir)).filter((s) => !known.has(s.id));
      return added.length;
    })
    .toBe(1);
  return added[0]!;
}

/** What the fake claude of a session prints first. A narrow terminal may wrap the folder. */
async function expectClaude(window: Page, session: string, args: string, folder: string): Promise<void> {
  await expect.poll(async () => (await terminalText(window, session)).replaceAll('\n', '')).toMatch(new RegExp(`FAKE-CLAUDE ${args} in ${literal(folder)}(?![\\w/-])`));
}

type SearchUpdate = { search: number } & ClaudeSearchUpdate;
type SearchGlobal = typeof globalThis & { mindalTestSearch?: SearchUpdate };

/** Keeps the latest search message main sends to the window, for `latestUpdate`. */
function recordUpdates(app: ElectronApplication): Promise<void> {
  return app.evaluate(({ BrowserWindow }, channel) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    const send = contents.send.bind(contents);
    contents.send = (name: string, ...args: unknown[]) => {
      if (name === channel) (globalThis as SearchGlobal).mindalTestSearch = args[0] as SearchUpdate;
      send(name, ...args);
    };
  }, CLAUDE_SEARCH_CHANNEL);
}

/** The last update of the search that has ended: what `sendUpdate` sends changed. */
async function latestUpdate(app: ElectronApplication): Promise<SearchUpdate> {
  const update = await app.evaluate(() => (globalThis as SearchGlobal).mindalTestSearch);
  expect(update?.done).toBe(true);
  return update!;
}

/** Sends the window one more update of its search, and waits until its status shows `read` of 1000. */
async function sendUpdate(app: ElectronApplication, window: Page, update: SearchUpdate, read: number): Promise<void> {
  const message: SearchUpdate = { ...update, read, total: 1000, done: false };
  await app.evaluate(({ BrowserWindow }, [channel, sent]) => BrowserWindow.getAllWindows()[0]!.webContents.send(channel, sent), [CLAUDE_SEARCH_CHANNEL, message] as const);
  await expect(status(window)).toHaveText(`Searching… ${read} of 1000`);
}

/** The found conversations in the order the list shows them. */
const shownIds = (window: Page) => rows(window).evaluateAll((all) => all.map((row) => (row as HTMLElement).dataset.id));

/** Whether the list shows the whole of a conversation's row. */
function rowInSight(window: Page, id: string): Promise<boolean> {
  return window.evaluate((element) => {
    const row = document.getElementById(element)!.getBoundingClientRect();
    const list = document.querySelector('.claude-search-list')!.getBoundingClientRect();
    return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
  }, `claude-search-row-${id}`);
}

/** Whether a press on the title bar moves the window; such a press never reaches the page. */
function titleDrags(window: Page): Promise<boolean> {
  return window.evaluate(() =>
    ['#titlebar', '.titlebar-title'].some((part) => getComputedStyle(document.querySelector(part)!).getPropertyValue('-webkit-app-region') === 'drag'),
  );
}

/** The app's search key as it comes from the OS while a viewer's frame has the focus. */
function sendSearchKey(app: ElectronApplication): Promise<void> {
  return app.evaluate(({ BrowserWindow }, modifiers) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    for (const type of ['keyDown', 'keyUp'] as const) {
      contents.sendInputEvent({ type, keyCode: 'F', modifiers: modifiers as Electron.KeyboardInputEvent['modifiers'] });
    }
  }, mac ? ['meta', 'shift'] : ['control', 'shift']);
}

/** Whether main sees a viewer's frame with the keyboard focus. */
function frameFocused(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }) => {
    const frame = BrowserWindow.getAllWindows()[0]!.webContents.focusedFrame;
    return frame !== null && frame.parent !== null;
  });
}

test('finds conversations of two projects from a terminal; Down and Enter resume one in its folder', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir, island, workspaces } = await prepare();
  const shell = (await selectedSession(window))!;
  await openSearch(window);
  await expect(status(window)).toHaveText(HINT);
  await expect(rows(window)).toHaveCount(0);
  await screenshot(window, 'claude-search-empty');

  await search(window, 'lantern', '2 conversations');
  expect(await titles(window)).toEqual(['Paint the lighthouse', 'Расписание смотрителя']);
  const first = rowOf(window, 'Paint the lighthouse');
  await expect(first).toHaveClass(/active/);
  await expect(first.locator('.claude-search-folder')).toHaveText(/harbour$/);
  await expect(first.locator('.claude-search-age')).toHaveText('2h ago');
  // Markup in what was said is text.
  await expect(first.locator('.claude-search-snippet')).toHaveText(/^Claude: .*a lantern room in <b>dark green<\/b> would/);
  await expect(first.locator('mark')).toHaveText(['lantern']);
  const second = rowOf(window, 'Расписание смотрителя');
  await expect(second.locator('.claude-search-folder')).toHaveText(/island$/);
  await expect(second.locator('.claude-search-age')).toHaveText('3d ago');
  await expect(second.locator('.claude-search-snippet')).toHaveText(/^You: .*Смотритель приплывает/);
  await screenshot(window, 'claude-search-results');

  const before = await sessionsOf(dataDir);
  await window.keyboard.press('ArrowDown');
  await expect(second).toHaveClass(/active/);
  await expect(field(window)).toHaveAttribute('aria-activedescendant', `claude-search-row-${KEEPER}`);
  // A second Enter starts nothing more.
  await window.keyboard.press('Enter');
  await window.keyboard.press('Enter');
  await expect(panel(window)).toBeHidden();
  const added = await addedSession(dataDir, before);
  expect(added.workspace).toBe(workspaces.island.id);
  await expect.poll(() => selectedSession(window)).toBe(added.id);
  await expect.poll(() => terminalFocused(window, added.id)).toBe(true);
  await expectClaude(window, added.id, `--resume ${KEEPER}`, island);
  await typeCommand(launched!, 'to the keeper');
  await expectTerminalText(window, added.id, /^READ to the keeper$/m);
  expect(await sessionsOf(dataDir)).toHaveLength(before.length + 1);

  // The old terminal got nothing of what was typed: its next line holds only the new command.
  await sessionRow(window, 'shell').first().click();
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await typeCommand(launched!, 'echo after-search');
  await expectTerminalText(window, shell, /^after-search$/m);
  expect(await terminalText(window, shell)).not.toMatch(/lantern|keeper/);
});

test('several words, a phrase and Cyrillic without case; a click opens a row; a gone conversation keeps the search open', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir, harbour, configDir, workspaces } = await prepare();
  await openSearch(window);
  await search(window, 'МАЯК смотрит', '1 conversation');
  await expect(rows(window).locator('mark')).toHaveText(['маяк', 'Смотрит']);
  await window.keyboard.press(mac ? 'Meta+A' : 'Control+A');
  await search(window, '"boats are in"', '1 conversation');
  await expect(rows(window).locator('mark')).toHaveText(['boats are in']);

  const before = await sessionsOf(dataDir);
  await rowOf(window, 'Count the boats').click();
  await expect(panel(window)).toBeHidden();
  const added = await addedSession(dataDir, before);
  expect(added.workspace).toBe(workspaces.harbour.id);
  await expect.poll(() => terminalFocused(window, added.id)).toBe(true);
  await expectClaude(window, added.id, `--resume ${BOATS}`, harbour);

  // Found, then deleted by someone else: a message, and the search stays with the keyboard in it.
  await openSearch(window);
  await search(window, 'stripes', '1 conversation');
  const file = join('projects', encoded(harbour), `${LIGHTHOUSE}.jsonl`);
  rmSync(join(configDir, file));
  delete hashes![file];
  await window.keyboard.press('Enter');
  await expect(window.locator('.error-bar')).toHaveText('This conversation no longer exists');
  await expect(panel(window)).toBeVisible();
  await expect(field(window)).toBeFocused();
  await screenshot(window, 'claude-search-gone');
  await window.keyboard.press('Escape');
  await expect.poll(() => terminalFocused(window, added.id)).toBe(true);
  expect(await sessionsOf(dataDir)).toHaveLength(before.length + 1);
});

test('a conversation already open in a session is switched to, with no second claude', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir } = await prepare();
  const open = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'harbour', '--name', 'open']);
  await sessionRow(window, 'open').click();
  await expectTerminalText(window, open.id, PROMPT_AT_END);
  await typeCommand(launched!, 'claude');
  await expectTerminalText(window, open.id, /FAKE-CLAUDE/);
  // Claude's status line reports its conversation from inside that session.
  const env = claudeEnv(join(root!, 'report'), { MINDAL_SESSION_ID: open.id });
  expect((await mindal(dataDir, ['bar', 'report'], env, JSON.stringify({ session_id: LIGHTHOUSE }))).code).toBe(0);
  await sessionRow(window, 'shell').first().click();
  await expect.poll(() => selectedSession(window)).not.toBe(open.id);

  const before = await sessionsOf(dataDir);
  await openSearch(window);
  await search(window, 'stripes', '1 conversation');
  await window.keyboard.press('Enter');
  await expect.poll(() => selectedSession(window)).toBe(open.id);
  await expect(panel(window)).toBeHidden();
  await expect.poll(() => terminalFocused(window, open.id)).toBe(true);
  // What is typed now goes to the running claude; nothing was typed there before it.
  await typeCommand(launched!, 'still here');
  await expectTerminalText(window, open.id, /^READ still here$/m);
  const text = await terminalText(window, open.id);
  expect(text.match(/FAKE-CLAUDE/g)).toHaveLength(1);
  expect(text.match(/READ/g)).toHaveLength(1);
  expect(await sessionsOf(dataDir)).toHaveLength(before.length);
});

test('a conversation of a removed folder says so and is resumed in its workspace’s folder', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { window, dataDir, harbour, workspaces } = await prepare();
  await openSearch(window);
  await search(window, 'foghorn', '1 conversation');
  await expect(rows(window).locator('.claude-search-folder')).toHaveText(/removed-worktree$/);
  await expect(rows(window).locator('.claude-search-deleted')).toHaveText('folder deleted');
  await screenshot(window, 'claude-search-deleted');
  const before = await sessionsOf(dataDir);
  await window.keyboard.press('Enter');
  const added = await addedSession(dataDir, before);
  expect(added.workspace).toBe(workspaces.harbour.id);
  await expectClaude(window, added.id, `--resume ${GONE}`, harbour);
});

test('opens from the sidebar, gives the keyboard back, keeps the last words; nothing found; Close Session closes only the search', async () => {
  const { window, dataDir, configDir, harbour } = await prepare();
  const shell = (await selectedSession(window))!;
  const count = (await sessionsOf(dataDir)).length;
  // From the sidebar and back.
  await workspaceGroup(window, 'harbour').locator('.workspace-row').click();
  await expect(window.locator('.sidebar-list')).toBeFocused();
  await openSearch(window);
  await search(window, 'zeppelin', 'No conversations found');
  await expect(rows(window)).toHaveCount(0);
  await screenshot(window, 'claude-search-nothing');
  await window.keyboard.press('Escape');
  await expect(panel(window)).toBeHidden();
  await expect(window.locator('.sidebar-list')).toBeFocused();

  // From the terminal: the last words, selected and searched anew; typing replaces them.
  await window.keyboard.press('Escape');
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  appendMessage(configDir, harbour, BOATS, 'And a zeppelin over them.');
  await openSearch(window);
  await expect(field(window)).toHaveValue('zeppelin');
  await settled(window);
  await expect(status(window)).toHaveText('1 conversation');
  await search(window, 'boats', '1 conversation');
  // Tab stays in the field, and the shortcut selects the words again.
  await window.keyboard.press('Tab');
  await expect(field(window)).toBeFocused();
  await window.keyboard.press('End');
  await openSearch(window);
  await search(window, 'lantern', '2 conversations');

  // Close Session closes the search and no session.
  await pressShortcut(window, 'Meta+W', 'Control+Shift+W');
  await expect(panel(window)).toBeHidden();
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  expect(await sessionsOf(dataDir)).toHaveLength(count);

  // A press on the title bar gives the keyboard back, one on the terminal leaves it there. The bar
  // drags the window only while the search is closed: Playwright's presses reach the page anyway,
  // the user's would not.
  appendMessage(configDir, harbour, BOATS, 'Each has a lantern.');
  expect(await titleDrags(window)).toBe(true);
  await openSearch(window);
  await expect(field(window)).toHaveValue('lantern');
  await settled(window);
  await expect(status(window)).toHaveText('3 conversations');
  expect(await titleDrags(window)).toBe(false);
  await window.locator('.titlebar-title').click();
  await expect(panel(window)).toBeHidden();
  expect(await titleDrags(window)).toBe(true);
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  await openSearch(window);
  await settled(window);
  await window.locator(`.terminal-view[data-session="${shell}"]`).click({ position: { x: 20, y: 300 } });
  await expect(panel(window)).toBeHidden();
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);

  // Another command of the window closes it too: the keyboard goes where the command puts it.
  await openSearch(window);
  await settled(window);
  await pressShortcut(window, 'Meta+T', 'Control+Shift+T');
  await expect(panel(window)).toBeHidden();
  expect(await titleDrags(window)).toBe(true);
  await expect.poll(async () => (await sessionsOf(dataDir)).length).toBe(count + 1);
  await expect.poll(async () => terminalFocused(window, (await selectedSession(window))!)).toBe(true);
  expect(await selectedSession(window)).not.toBe(shell);

  await sessionRow(window, 'shell').first().click();
  await typeCommand(launched!, 'echo only-this');
  await expectTerminalText(window, shell, /^only-this$/m);
  expect(await terminalText(window, shell)).not.toMatch(/zeppelin|boats|lantern/);
});

test('the Edit menu opens it; a reloaded window has no search', async () => {
  const { window } = await prepare();
  await window.locator('.titlebar-menu-top', { hasText: 'Edit' }).click();
  await window.locator('.titlebar-dropdown .menu-entry', { hasText: 'Search Claude Conversations…' }).click();
  await expect(panel(window)).toBeVisible();
  await expect(field(window)).toBeFocused();
  expect(await titleDrags(window)).toBe(false);
  await search(window, 'boats', '1 conversation');
  await window.reload();
  await expect(window.locator('.session.selected')).toBeVisible();
  await expect(panel(window)).toBeHidden();
  await openSearch(window);
  await expect(field(window)).toHaveValue('');
  await search(window, 'boats', '1 conversation');
});

test('an agent’s sessions leave the keyboard in the search; Escape gives it to the session selected meanwhile', async () => {
  const { window, dataDir } = await prepare();
  const shell = (await selectedSession(window))!;
  await openSearch(window);
  await window.keyboard.type('lan');
  const agents = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'harbour', '--name', 'agents']);
  await expect(sessionRow(window, 'agents')).toBeVisible();
  await window.keyboard.type('te');
  expect((await mindal(dataDir, ['session', 'select', agents.id])).code).toBe(0);
  await expect.poll(() => selectedSession(window)).toBe(agents.id);
  await expectTerminalText(window, agents.id, PROMPT_AT_END);
  await window.keyboard.type('rn');
  await expect(field(window)).toHaveValue('lantern');
  await expect(status(window)).toHaveText('2 conversations');
  // A split made beside the selected session, and a closed selected session, change nothing either.
  const pane = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'harbour', '--split-of', agents.id, '--name', 'pane']);
  expect((await mindal(dataDir, ['session', 'select', pane.id])).code).toBe(0);
  await expect.poll(() => selectedSession(window)).toBe(pane.id);
  expect((await mindal(dataDir, ['session', 'close', pane.id])).code).toBe(0);
  await expect.poll(() => selectedSession(window)).not.toBe(pane.id);
  await expect(field(window)).toBeFocused();
  await window.keyboard.type(' room');
  await expect(field(window)).toHaveValue('lantern room');
  await expect(status(window)).toHaveText('1 conversation');

  expect((await mindal(dataDir, ['session', 'select', agents.id])).code).toBe(0);
  await expect.poll(() => selectedSession(window)).toBe(agents.id);
  await window.keyboard.press('Escape');
  await expect(panel(window)).toBeHidden();
  await expect.poll(() => terminalFocused(window, agents.id)).toBe(true);
  expect(await selectedSession(window)).toBe(agents.id);
  await typeCommand(launched!, 'echo agents-line');
  await expectTerminalText(window, agents.id, /^agents-line$/m);
  for (const id of [shell, agents.id]) expect(await terminalText(window, id)).not.toMatch(/lan|room/);
});

test('opened from a viewer’s page it takes the keyboard and keeps it; Escape gives it back to the page', async () => {
  const { app, window, dataDir } = await prepare();
  const shell = (await selectedSession(window))!;
  const page = join(root!, 'page.md');
  writeFileSync(page, '# Page\n');
  const heading = viewerFrame(window, shell).locator('h1');
  expect((await mindal(dataDir, ['view', 'open', shell, page])).code).toBe(0);
  await expect(heading).toHaveText('Page');
  await expect.poll(() => frameFocused(app)).toBe(true);

  // Right after the page has loaded: the viewer still checks for a moment that it has the keyboard
  // (`KeyboardHold`, 0.75 s in all), and must not take it from the field.
  await sendSearchKey(app);
  await expect(field(window)).toBeFocused();
  await expect.poll(() => frameFocused(app)).toBe(false);
  await window.keyboard.type('lan');
  // The page changes and loads again under the open search.
  writeFileSync(page, '# Changed\n');
  await expect(heading).toHaveText('Changed');
  await window.waitForTimeout(900);
  expect(await frameFocused(app)).toBe(false);
  await window.keyboard.type('tern');
  await expect(field(window)).toHaveValue('lantern');
  await settled(window);
  await expect(status(window)).toHaveText('2 conversations');
  await screenshot(window, 'claude-search-over-viewer');

  // Close Session closes the search, not the viewer.
  await pressShortcut(window, 'Meta+W', 'Control+Shift+W');
  await expect(panel(window)).toBeHidden();
  expect(await viewerState(window, shell)).not.toBeNull();
  await expect.poll(() => frameFocused(app)).toBe(true);

  await sendSearchKey(app);
  await expect(field(window)).toBeFocused();
  await window.keyboard.press('Escape');
  await expect(panel(window)).toBeHidden();
  await expect.poll(() => frameFocused(app)).toBe(true);

  // A click into the page closes the search and leaves the keyboard in the page.
  await sendSearchKey(app);
  await expect(field(window)).toBeFocused();
  const body = (await window.locator('.viewer-frame').boundingBox())!;
  await window.mouse.click(body.x + 40, body.y + body.height - 40);
  await expect(panel(window)).toBeHidden();
  await expect.poll(() => frameFocused(app)).toBe(true);
});

test('stays open while another window has the focus, and has the keyboard when the window comes back', async () => {
  test.skip(hiddenWindows, NEEDS_REAL_WINDOWS);
  const { app, window } = await prepare();
  const shell = (await selectedSession(window))!;
  type Scope = typeof globalThis & { mindalTestMain: Electron.BrowserWindow; mindalTestOther: Electron.BrowserWindow };
  // The page's focus as the system gives it: Playwright otherwise keeps the page focused always.
  const cdp = await window.context().newCDPSession(window);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows()[0]!;
    (globalThis as Scope).mindalTestMain = main;
    if (process.platform === 'darwin') electronApp.focus({ steal: true });
    main.focus();
  });
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
  await openSearch(window);
  await search(window, 'lantern', '2 conversations');

  // Set once the search has dealt with the lost focus: its own listener was added before this one.
  type Lost = Window & { mindalTestLost?: boolean };
  await window.evaluate(() => {
    globalThis.addEventListener('blur', () => setTimeout(() => ((globalThis as unknown as Lost).mindalTestLost = true), 0), { once: true });
  });
  await app.evaluate(({ BrowserWindow }) => {
    const other = new BrowserWindow({ width: 300, height: 200, show: true });
    (globalThis as Scope).mindalTestOther = other;
    other.focus();
  });
  await expect.poll(() => window.evaluate(() => (globalThis as unknown as Lost).mindalTestLost ?? false)).toBe(true);
  expect(await window.evaluate(() => document.hasFocus())).toBe(false);
  await expect(panel(window)).toBeVisible();
  await expect(rows(window)).toHaveCount(2);

  await app.evaluate(() => {
    const scope = globalThis as Scope;
    scope.mindalTestOther.destroy();
    scope.mindalTestMain.focus();
  });
  await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
  await expect(panel(window)).toBeVisible();
  await expect(field(window)).toBeFocused();
  await window.keyboard.type(' room');
  await expect(field(window)).toHaveValue('lantern room');
  await settled(window);
  await expect(status(window)).toHaveText('1 conversation');
  await window.keyboard.press('Escape');
  await expect.poll(() => terminalFocused(window, shell)).toBe(true);
  expect(await terminalText(window, shell)).not.toMatch(/lantern|room/);
});

test('a long list scrolls with the active row, and a narrow window keeps the found words in sight', async () => {
  const id = (n: number): string => `eeeeeeee-5555-4555-8555-${String(n).padStart(12, '0')}`;
  const { app, window } = await prepare((configDir, harbour) => {
    const long = join(harbour, 'a-folder-with-a-rather-long-name', 'and-another-one-inside-of-it');
    for (let n = 0; n < 40; n++) {
      const text = `Before the storm the crew moved every spare rope and anchor chain to the northern pier, then the harbour master wrote note ${n} about it, and the wind kept growing until the morning.`;
      writeConversation(configDir, long, id(n), `Storm notes, page ${n}: what the crew did with the ropes, the chains and the spare sails before the wind came`, [{ who: 'user', text }], 86400 + n * 60);
    }
  });
  await openSearch(window);
  await search(window, 'chain MASTER', '40 conversations');
  const inSight = (n: number) => rowInSight(window, id(n));
  // Both words show in the row, the text between them too.
  const cut = await rows(window)
    .first()
    .evaluate((row) => {
      const line = row.querySelector('.claude-search-snippet')!.getBoundingClientRect();
      return [...row.querySelectorAll('mark')].map((mark) => mark.getBoundingClientRect().right > line.right - 12);
    });
  expect(cut).toEqual([false, false]);
  expect(await inSight(0)).toBe(true);
  expect(await inSight(39)).toBe(false);
  await window.keyboard.press('ArrowUp');
  await expect(rows(window).nth(39)).toHaveClass(/active/);
  expect(await inSight(39)).toBe(true);
  await window.keyboard.press('PageUp');
  await expect(rows(window).nth(39)).not.toHaveClass(/active/);
  await screenshot(window, 'claude-search-long');
  // New words start at the top of the list again.
  await window.keyboard.type(' anchor');
  await settled(window);
  await expect(rows(window).first()).toHaveClass(/active/);
  await expect.poll(() => inSight(0)).toBe(true);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(600, 400));
  await expect.poll(() => window.evaluate(() => innerWidth)).toBeLessThan(620);
  const marks = await window.evaluate(() => {
    const first = document.querySelector('.claude-search-row mark')!.getBoundingClientRect();
    const box = document.querySelector('.claude-search-list')!.getBoundingClientRect();
    const whole = document.querySelector('.claude-search')!.getBoundingClientRect();
    return { shown: first.right <= box.right, inside: whole.left >= 0 && whole.right <= innerWidth && whole.bottom <= innerHeight };
  });
  expect(marks).toEqual({ shown: true, inside: true });
  await screenshot(window, 'claude-search-narrow');
});

test('a click opens the pressed row, also when rows found meanwhile have moved it', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const { app, window, dataDir, harbour, island } = await prepare();
  await recordUpdates(app);
  await openSearch(window);
  await search(window, 'boats', '1 conversation');
  const boats = (await latestUpdate(app)).rows[0]!;
  await window.keyboard.press(mac ? 'Meta+A' : 'Control+A');
  await search(window, 'lantern', '2 conversations');
  const found = await latestUpdate(app);
  expect(found.rows.map((row) => row.id)).toEqual([LIGHTHOUSE, KEEPER]);
  const before = await sessionsOf(dataDir);
  const box = async (id: string) => (await window.locator(`#claude-search-row-${id}`).boundingBox())!;

  // Pressed on one row and released on another: nothing opens.
  let from = await box(LIGHTHOUSE);
  const to = await box(KEEPER);
  await window.mouse.move(from.x + 40, from.y + 10);
  await window.mouse.down();
  await window.mouse.move(to.x + 40, to.y + 10);
  await window.mouse.up();

  // A row above moves the pressed one down: the release is over the lighthouse's row.
  await window.mouse.down();
  await sendUpdate(app, window, { ...found, rows: [boats, ...found.rows], found: 3 }, 300);
  expect(await shownIds(window)).toEqual([BOATS, LIGHTHOUSE, KEEPER]);
  expect((await box(LIGHTHOUSE)).y).toBeCloseTo(to.y, 0);
  await window.mouse.up();
  await expect(panel(window)).toBeHidden();
  const keeper = await addedSession(dataDir, before);
  await expectClaude(window, keeper.id, `--resume ${KEEPER}`, island);

  // The pointer may move about inside the pressed row.
  await openSearch(window);
  await settled(window);
  await expect(status(window)).toHaveText('2 conversations');
  from = await box(LIGHTHOUSE);
  await window.mouse.move(from.x + 40, from.y + 6);
  await window.mouse.down();
  await window.mouse.move(from.x + 60, from.y + from.height - 6);
  await window.mouse.up();
  await expect(panel(window)).toBeHidden();
  const lighthouse = await addedSession(dataDir, [...before, keeper]);
  await expectClaude(window, lighthouse.id, `--resume ${LIGHTHOUSE}`, harbour);
});

test('an opening that ends after the search was closed leaves the selected session and the keyboard alone', async () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);
  const gates = tempDir('mindal-search-gate-');
  try {
    const gate = join(gates, 'open');
    const { window, dataDir, harbour } = await prepare(undefined, { MINDAL_TEST_CLAUDE_SESSIONS_GATE: gate });
    const shell = (await selectedSession(window))!;
    const before = await sessionsOf(dataDir);
    await openSearch(window);
    await search(window, 'boats', '1 conversation');
    await window.keyboard.press('Enter');
    await expect(panel(window)).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(panel(window)).toBeHidden();
    await expect.poll(() => terminalFocused(window, shell)).toBe(true);
    expect(await sessionsOf(dataDir)).toHaveLength(before.length);

    writeFileSync(gate, '');
    const added = await addedSession(dataDir, before);
    await expect(window.locator(`.session[data-id="${added.id}"]`)).toBeVisible();
    // Main answered the window before `claude` was typed, and the window has drawn since.
    await expect.poll(async () => (await mindal(dataDir, ['session', 'read', added.id])).stdout).toContain('FAKE-CLAUDE');
    await typeCommand(launched!, 'echo still-here');
    await expectTerminalText(window, shell, /^still-here$/m);
    expect(await selectedSession(window)).toBe(shell);
    expect(await terminalFocused(window, shell)).toBe(true);

    // Selected by hand it is the conversation's.
    await window.locator(`.session[data-id="${added.id}"]`).click();
    await expectClaude(window, added.id, `--resume ${BOATS}`, harbour);
  } finally {
    removeTempDir(gates);
  }
});

test('rows that arrive leave the active row in sight, and the list where the user scrolled it', async () => {
  const id = (n: number): string => `ffffffff-6666-4666-8666-${String(n).padStart(12, '0')}`;
  const { app, window } = await prepare((configDir, harbour) => {
    for (let n = 0; n < 30; n++) writeConversation(configDir, harbour, id(n), `Tide ${n}`, [{ who: 'user', text: 'The tide table.' }], 86400 + n * 60);
  });
  await recordUpdates(app);
  await openSearch(window);
  await search(window, 'tide', '30 conversations');
  const found = await latestUpdate(app);
  const ids = found.rows.map((row) => row.id);
  expect(ids).toEqual(Array.from({ length: 30 }, (_, n) => id(n)));
  const active = window.locator('.claude-search-row.active');
  const pick = (...places: number[]) => ({ ...found, rows: places.map((n) => found.rows[n]!) });
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => from + n);

  // The list starts without its first rows; the active row is the last one in sight.
  await sendUpdate(app, window, pick(...range(5, 25)), 100);
  expect(await shownIds(window)).toEqual(ids.slice(5, 25));
  let last = 5;
  for (; await rowInSight(window, id(last + 1)); last++) await window.keyboard.press('ArrowDown');
  expect(last).toBeGreaterThan(5);
  const kept = id(last);
  await expect(active).toHaveAttribute('data-id', kept);
  expect(await rowInSight(window, kept)).toBe(true);
  // Rows above it and between the others.
  const some = [0, 1, 2, 3, 4, ...range(5, 25)];
  await sendUpdate(app, window, pick(...some), 200);
  expect(await shownIds(window)).toEqual(some.map(id));
  await expect(active).toHaveAttribute('data-id', kept);
  expect(await rowInSight(window, kept)).toBe(true);
  // Another order, with rows gone.
  const other = [29, 3, ...range(5, 25).reverse(), 0];
  await sendUpdate(app, window, pick(...other), 300);
  expect(await shownIds(window)).toEqual(other.map(id));
  await expect(active).toHaveAttribute('data-id', kept);
  expect(await rowInSight(window, kept)).toBe(true);

  // Scrolled so that a part of the active row is out of sight: the list stays there.
  const top = await active.evaluate((row) => {
    const list = row.parentElement!;
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top + 12;
    return list.scrollTop;
  });
  expect(top).toBeGreaterThan(0);
  expect(await rowInSight(window, kept)).toBe(false);
  await sendUpdate(app, window, pick(...other, 1), 400);
  expect(await shownIds(window)).toEqual([...other, 1].map(id));
  expect(await window.locator('.claude-search-list').evaluate((list) => list.scrollTop)).toBe(top);
});
