// The agent lock, the status indicators and the keyboard shortcuts: a session an agent created
// is locked until the user presses Enter; statuses show in the sidebar and reset when the user
// opens the session; the menu shortcuts move between sessions; the sidebar renames from the
// keyboard.
import { expect, test, type Page } from '@playwright/test';
import type { Session, StatusState } from '../../src/core/protocol';
import {
  expectTerminalText,
  launchApp,
  mindal,
  mindalJson,
  PROMPT,
  PROMPT_READ,
  readySelectedSession,
  screenshot,
  selectedSession,
  sessionRow,
  terminalText,
  typeCommand,
  workspaceGroup,
  type LaunchedApp,
  windows,
} from './helpers';

let launched: LaunchedApp | null = null;

test.afterEach(async () => {
  await launched?.close();
  launched = null;
});

const mac = process.platform === 'darwin';

/** Presses an app shortcut: `macKeys` on macOS, `otherKeys` on Windows and Linux. */
async function pressShortcut(window: Page, macKeys: string, otherKeys: string): Promise<void> {
  await window.keyboard.press(mac ? macKeys : otherKeys);
}

/** A session's status as main has it. */
async function statusOf(dataDir: string, id: string): Promise<StatusState | undefined> {
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  return sessions.find((s) => s.id === id)?.status.state;
}

async function newSession(dataDir: string, name: string, env: Record<string, string> = {}): Promise<Session> {
  return mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', name], env);
}

test('a session an agent created ignores keys until Enter unlocks it; Enter is not sent', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);

  // Created as an agent in the shell session: owned by it, so locked.
  const worker = await newSession(dataDir, 'worker', { MINDAL_SESSION_ID: shell });
  expect(worker).toMatchObject({ owner: shell, userInput: 'locked' });
  await sessionRow(window, 'worker').click();
  await expectTerminalText(window, worker.id, new RegExp(`^${PROMPT}$`));
  const lockLine = window.locator(`.terminal-view[data-session="${worker.id}"] .lock-line`);
  await expect(lockLine).toBeVisible();
  await expect(lockLine).toHaveText('Session locked by an agent. Press Enter to unlock');
  // The line sits below the terminal, which gave up its height: no row is covered.
  const screen = window.locator(`.terminal-view[data-session="${worker.id}"] .xterm-screen`);
  const screenBottom = async () => {
    const box = await screen.boundingBox();
    return box ? box.y + box.height : NaN;
  };
  const lockTop = async () => (await lockLine.boundingBox())?.y ?? NaN;
  await expect.poll(async () => (await screenBottom()) <= (await lockTop())).toBe(true);
  const lockedBottom = await screenBottom();
  await screenshot(window, 'lock-line');

  // A letter is not sent; the line flashes.
  await window.keyboard.press('x');
  await expect(lockLine).toHaveClass(/flash/);
  // Enter unlocks and is not sent either: still one prompt, nothing typed.
  await window.keyboard.press('Enter');
  await expect(lockLine).toBeHidden();
  // The terminal takes the line's height back.
  await expect.poll(screenBottom).toBeGreaterThan(lockedBottom);
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.find((s) => s.id === worker.id)?.userInput).toBe('unlocked');
  expect(await terminalText(window, worker.id)).toMatch(new RegExp(`^${PROMPT}$`));
  const { text } = await mindalJson<{ text: string }>(dataDir, ['session', 'read', worker.id]);
  expect(text).toMatch(new RegExp(`^${PROMPT_READ}$`));

  // Now typing works. The whole buffer: neither the `x` nor the unlocking Enter reached the shell
  // (an Enter would have left an empty prompt line above).
  await typeCommand(launched, 'echo typed');
  // (ConPTY may leave spaces after the command line.)
  await expect.poll(() => terminalText(window, worker.id)).toMatch(new RegExp(`^${PROMPT}echo typed *\ntyped\n${PROMPT}$`));
  await screenshot(window, 'lock-unlocked');
});

test('Shift+Enter in a locked session is not sent and does not unlock it; it flashes the lock line', async () => {
  test.skip(windows, 'stty and cat -v: POSIX tools');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const worker = await newSession(dataDir, 'worker', { MINDAL_SESSION_ID: shell });
  expect(worker.userInput).toBe('locked');
  await sessionRow(window, 'worker').click();
  await expectTerminalText(window, worker.id, new RegExp(`^${PROMPT}$`));
  // The agent starts a raw-mode `cat -v`: any byte that reached it would show (`^[`, `^M`).
  expect((await mindal(dataDir, ['session', 'write', worker.id, 'stty raw -echo; echo cat-ready; cat -v'])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', worker.id, 'enter'])).code).toBe(0);
  await expectTerminalText(window, worker.id, /^cat-ready$/m);
  const lockLine = window.locator(`.terminal-view[data-session="${worker.id}"] .lock-line`);
  await expect(lockLine).toBeVisible();
  // No flash left from an earlier key, which would hide a missing one.
  await expect(lockLine).not.toHaveClass(/flash/);

  await window.keyboard.press('Shift+Enter');
  await expect(lockLine).toHaveClass(/flash/);
  // The flash is the renderer's; a request after the input comes back only once main has handled
  // the input (main handles the window's requests in order), so the check below sees its effect.
  await window.evaluate(() =>
    (globalThis as unknown as { mindal: { invoke(method: string): Promise<unknown> } }).mindal.invoke('app.windowState'),
  );
  const sessions = await mindalJson<Session[]>(dataDir, ['session', 'list']);
  expect(sessions.find((s) => s.id === worker.id)?.userInput).toBe('locked');
  await expect(lockLine).toBeVisible();

  // Enter unlocks (and is not sent); then a typed marker reaches `cat`, alone on its line.
  await window.keyboard.press('Enter');
  await expect(lockLine).toBeHidden();
  await window.keyboard.press('x');
  await expectTerminalText(window, worker.id, /\ncat-ready\n *x$/);
  const { text } = await mindalJson<{ text: string }>(dataDir, ['session', 'read', worker.id]);
  expect(text).toMatch(/^ *x$/m);
  expect(text).not.toMatch(/\^\[|\^M/);
});

test("a program's terminal queries get exactly one reply in a shown session, locked or not", async () => {
  // ConPTY answers a program's queries itself and turns the replies into key events.
  test.skip(windows, 'stty and cat -v: POSIX tools');
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  // The terminal's replies arrive as input: `cat -v` prints them (until 1 s without input). A
  // second reply from the window's xterm.js would arrive within that second, on the same line.
  const query =
    "stty -echo -icanon min 0 time 10; printf '\\033[6n\\033[c\\033]11;?\\033\\\\'; cat -v; stty sane; echo; echo replies-$((1+1))";
  const oneReply = /^\^\[\[\d+;1R\^\[\[\?1;2c\^\[\]11;rgb:1e1e\/1e1e\/1e1e\^\[\\$/;
  const replyLine = async (id: string): Promise<string | undefined> => {
    const { text } = await mindalJson<{ text: string }>(dataDir, ['session', 'read', id]);
    return /^replies-2$/m.test(text) ? text.split('\n').find((l) => l.startsWith('^[')) : undefined;
  };

  // Shown and unlocked: typed in the window.
  await typeCommand(launched, query);
  await expect.poll(() => replyLine(shell), { timeout: 10_000 }).toMatch(oneReply);

  // Shown and locked: an agent's session, typed by the agent.
  const worker = await newSession(dataDir, 'worker', { MINDAL_SESSION_ID: shell });
  expect(worker.userInput).toBe('locked');
  await sessionRow(window, 'worker').click();
  await expectTerminalText(window, worker.id, new RegExp(`^${PROMPT}$`));
  expect((await mindal(dataDir, ['session', 'write', worker.id, query])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', worker.id, 'enter'])).code).toBe(0);
  await expect.poll(() => replyLine(worker.id), { timeout: 10_000 }).toMatch(oneReply);
});

test('a Claude Code hook command run inside an app session sets its status', async () => {
  // `status set --hook` walks up from the CLI to the session's shell, whose parent is the app's
  // main process (`MINDAL_APP_PID`): an app session is inside Mindal, so the status is set.
  launched = await launchApp();
  const { window, dataDir } = launched;
  await readySelectedSession(launched);
  const hooked = await newSession(dataDir, 'hooked'); // not selected: the window does not mark it seen
  await expect(sessionRow(window, 'hooked')).toBeVisible();
  const command = windows
    ? 'mindal status set $env:MINDAL_SESSION_ID done --hook --msg from-hook; echo "hook-exit=$LASTEXITCODE"'
    : 'mindal status set "$MINDAL_SESSION_ID" done --hook --msg from-hook; echo "hook-exit=$?"';
  expect((await mindal(dataDir, ['session', 'write', hooked.id, command])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', hooked.id, 'enter'])).code).toBe(0);
  await expect
    .poll(async () => (await mindalJson<{ text: string }>(dataDir, ['session', 'read', hooked.id])).text, { timeout: 15_000 })
    .toMatch(/^hook-exit=0$/m);
  const status = sessionRow(window, 'hooked').locator('.status');
  await expect(status).toHaveAttribute('data-state', 'done');
  await expect(status).toHaveAttribute('title', 'done: from-hook');
  const wait = await mindal(dataDir, ['session', 'wait', hooked.id, '--status', 'done', '--timeout', '5']);
  expect(wait).toMatchObject({ code: 0, stdout: 'done\n' });
});

test('statuses show in the sidebar; opening a session resets blocked and done', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const states: StatusState[] = ['working', 'blocked', 'done', 'error'];
  const created: Record<string, Session> = {};
  for (const state of states) {
    created[state] = await newSession(dataDir, state);
    await expect(sessionRow(window, state)).toBeVisible();
    expect((await mindal(dataDir, ['status', 'set', created[state]!.id, state, '--msg', `${state} message`])).code).toBe(0);
  }
  for (const state of states) {
    const status = sessionRow(window, state).locator('.status');
    await expect(status).toHaveAttribute('data-state', state);
    await expect(status).toHaveAttribute('title', `${state}: ${state} message`);
    await expect(status).toBeVisible();
  }
  await expect(sessionRow(window, 'blocked').locator('.status')).toHaveText('blocked');
  await expect(sessionRow(window, 'done').locator('.status')).toHaveText('done');
  await expect(sessionRow(window, 'error').locator('.status')).toHaveText('error');
  await expect(sessionRow(window, 'working').locator('.status')).toHaveText('');
  await expect(sessionRow(window, 'shell').locator('.status')).toBeHidden(); // idle: nothing
  await screenshot(window, 'statuses');

  // Opening the `done` session resets it to idle; an agent waiting for `done` still gets it.
  await sessionRow(window, 'done').click();
  await expect(sessionRow(window, 'done').locator('.status')).toHaveAttribute('data-state', 'idle');
  await expect(sessionRow(window, 'done').locator('.status')).toBeHidden();
  expect(await statusOf(dataDir, created.done!.id)).toBe('idle');
  const wait = await mindal(dataDir, ['session', 'wait', created.done!.id, '--status', 'done', '--timeout', '5']);
  expect(wait).toMatchObject({ code: 0, stdout: 'done\n' });

  // Opening `working` and `error` keeps their statuses.
  await sessionRow(window, 'error').click();
  await sessionRow(window, 'working').click();
  expect(await statusOf(dataDir, created.error!.id)).toBe('error');
  expect(await statusOf(dataDir, created.working!.id)).toBe('working');
  expect(await statusOf(dataDir, created.blocked!.id)).toBe('blocked');
  await sessionRow(window, 'shell').click();
  expect(await selectedSession(window)).toBe(shell);
});

test('shortcuts jump to the next blocked or done session and move between sessions', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  const a = await newSession(dataDir, 'a');
  const b = await newSession(dataDir, 'b');
  const c = await newSession(dataDir, 'c');
  await expect(sessionRow(window, 'c')).toBeVisible();
  await mindal(dataDir, ['status', 'set', c.id, 'done']);
  await mindal(dataDir, ['status', 'set', a.id, 'blocked']);
  await expect(sessionRow(window, 'a').locator('.status')).toHaveAttribute('data-state', 'blocked');
  await expect(sessionRow(window, 'c').locator('.status')).toHaveAttribute('data-state', 'done');

  // The next blocked/done session after the selected one: `a`, then `c` (each reset as it opens).
  await pressShortcut(window, 'Meta+J', 'Control+Shift+J');
  await expect.poll(() => selectedSession(window)).toBe(a.id);
  await expect.poll(() => statusOf(dataDir, a.id)).toBe('idle');
  await pressShortcut(window, 'Meta+J', 'Control+Shift+J');
  await expect.poll(() => selectedSession(window)).toBe(c.id);
  await expect.poll(() => statusOf(dataDir, c.id)).toBe('idle');
  // None left: the selection stays.
  // (The window runs the command in its keydown listener, so the press has acted when it returns.)
  await pressShortcut(window, 'Meta+J', 'Control+Shift+J');
  expect(await selectedSession(window)).toBe(c.id);

  // Next / previous (wrapping) and by number in the workspace.
  await pressShortcut(window, 'Meta+Shift+BracketRight', 'Control+Tab');
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await pressShortcut(window, 'Meta+Shift+BracketLeft', 'Control+Shift+Tab');
  await expect.poll(() => selectedSession(window)).toBe(c.id);
  await pressShortcut(window, 'Meta+3', 'Alt+3');
  await expect.poll(() => selectedSession(window)).toBe(b.id);

  // The shortcuts never reached the shells.
  await pressShortcut(window, 'Meta+1', 'Alt+1');
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await typeCommand(launched, 'echo still-clean');
  await expectTerminalText(window, shell, new RegExp(`^${PROMPT}echo still-clean *\nstill-clean\n${PROMPT}$`, 'm'));

  // New session and close session.
  await pressShortcut(window, 'Meta+T', 'Control+Shift+T');
  await expect(sessionRow(window, 'shell-2')).toHaveClass(/selected/);
  await pressShortcut(window, 'Meta+W', 'Control+Shift+W');
  await expect(sessionRow(window, 'shell-2')).toHaveCount(0);
  await screenshot(window, 'shortcuts');
});

test('the focused sidebar renames the selected item from the keyboard', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const shell = await readySelectedSession(launched);
  await newSession(dataDir, 'worker');
  await expect(sessionRow(window, 'worker')).toBeVisible();

  // Clicking the workspace row focuses the sidebar; Down moves to (and opens) its sessions.
  await workspaceGroup(window, 'default').locator('.workspace-row').click();
  await expect(window.locator('.sidebar-list')).toBeFocused();
  await window.keyboard.press('ArrowDown');
  await window.keyboard.press('ArrowDown');
  await expect(sessionRow(window, 'worker')).toHaveClass(/selected/);
  await expect(sessionRow(window, 'worker')).toHaveClass(/cursor/);

  await window.keyboard.press(mac ? 'Enter' : 'F2');
  const input = window.locator('.session .rename-input');
  await expect(input).toBeFocused();
  await input.fill('builder');
  await input.press('Enter');
  await expect(sessionRow(window, 'builder')).toBeVisible();
  expect((await mindalJson<Session[]>(dataDir, ['session', 'list'])).map((s) => s.name).sort()).toEqual(['builder', 'shell']);

  // The workspace too.
  await window.keyboard.press('ArrowUp');
  await window.keyboard.press('ArrowUp');
  await window.keyboard.press(mac ? 'Enter' : 'F2');
  await window.locator('.workspace-row .rename-input').fill('main');
  await window.locator('.workspace-row .rename-input').press('Enter');
  await expect(workspaceGroup(window, 'main')).toBeVisible();
  await screenshot(window, 'sidebar-keyboard');

  // Esc goes back to the terminal.
  await window.keyboard.press('ArrowDown');
  await expect.poll(() => selectedSession(window)).toBe(shell);
  await window.keyboard.press('Escape');
  await expect(window.locator('.sidebar-list')).not.toBeFocused();
  await typeCommand(launched, 'echo back');
  await expectTerminalText(window, shell, /^back$/m);
});
