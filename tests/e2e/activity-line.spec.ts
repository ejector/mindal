// The activity line: a session's status message (`status set … --msg`) shows as a dim line under
// its name in the sidebar, in the place of the terminal title, cut to the row's width. It goes
// with a status set without --msg, an idle status and the user opening a done session; opening a
// blocked session hides it until the next hook report brings it back; a folded parent never
// shows a hidden child's message.
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import {
  launchApp,
  mindal,
  mindalJson,
  PROMPT_READ,
  readySelectedSession,
  removeTempDir,
  screenshot,
  sessionRow,
  tempDir,
  type LaunchedApp,
  windows,
} from './helpers';

let launched: LaunchedApp | null = null;
const extraDirs: string[] = [];

test.afterEach(async () => {
  await launched?.close();
  launched = null;
  for (const dir of extraDirs.splice(0)) removeTempDir(dir);
});

/** `session new` in the default workspace, run as an agent in `caller` when given (its child). */
async function newSession(dataDir: string, name: string, caller?: string): Promise<Session> {
  return mindalJson<Session>(
    dataDir,
    ['session', 'new', '--workspace', 'default', '--name', name],
    caller ? { MINDAL_SESSION_ID: caller } : {},
  );
}

/** `mindal status set <session> <args…>`, expecting success; `env` e.g. a hook's `claudeEnv()`. */
async function setStatus(dataDir: string, session: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  const result = await mindal(dataDir, ['status', 'set', session, ...args], env);
  expect(result.code, result.stderr).toBe(0);
}

/** A row's activity line. */
const activity = (window: Page, name: string) => sessionRow(window, name).locator('.session-activity');
/** A row's terminal-title line. */
const titleLine = (window: Page, name: string) => sessionRow(window, name).locator('.session-title');

test('the status message shows as a dim line under the name; a long one is cut on one line', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  await readySelectedSession(launched);
  // Not selected: the window marks only its selected session seen.
  const short = await newSession(dataDir, 'tester');
  const long = await newSession(dataDir, 'writer');
  const quiet = await newSession(dataDir, 'quiet');
  await expect(sessionRow(window, 'quiet')).toBeVisible();

  await setStatus(dataDir, short.id, ['working', '--msg', 'running the tests']);
  await expect(activity(window, 'tester')).toBeVisible();
  await expect(activity(window, 'tester')).toHaveText('running the tests');
  // Dim and small, like the title line.
  const look = await activity(window, 'tester').evaluate((el) => {
    const style = getComputedStyle(el);
    const name = getComputedStyle(el.parentElement!.querySelector('.session-name')!);
    return { size: style.fontSize, color: style.color, nameColor: name.color };
  });
  expect(look.size).toBe('11px');
  expect(look.color).not.toBe(look.nameColor);
  // The badge's tooltip still carries the whole message.
  await expect(sessionRow(window, 'tester').locator('.status')).toHaveAttribute('title', 'working: running the tests');

  // A long message with line breaks: one line, cut with an ellipsis, the row as high as the other.
  const words = Array.from({ length: 40 }, (_, i) => `step${i}`).join(' ');
  await setStatus(dataDir, long.id, ['blocked', '--msg', `first line\nsecond line ${words}`]);
  await expect(activity(window, 'writer')).toHaveText(`first line second line ${words}`);
  const cut = await activity(window, 'writer').evaluate((el) => {
    const style = getComputedStyle(el);
    return { overflows: el.scrollWidth > el.clientWidth, ellipsis: style.textOverflow, wrap: style.whiteSpace, height: el.clientHeight };
  });
  expect(cut).toMatchObject({ overflows: true, ellipsis: 'ellipsis', wrap: 'nowrap' });
  const shortBox = await sessionRow(window, 'tester').boundingBox();
  const longBox = await sessionRow(window, 'writer').boundingBox();
  expect(longBox!.height).toBe(shortBox!.height);
  // A row with a line is taller than one without (the line is there), and only one line taller.
  // Not on Windows: ConPTY gives every session a terminal title, so the quiet row has a second
  // line too (the title line).
  if (!windows) {
    const quietBox = await sessionRow(window, 'quiet').boundingBox();
    expect(longBox!.height).toBeGreaterThan(quietBox!.height);
    expect(longBox!.height).toBeLessThan(quietBox!.height + 2 * cut.height);
  }
  await screenshot(window, 'activity-line');

  // idle has no line, even with a message: give the row a line first, so the change is seen.
  await setStatus(dataDir, quiet.id, ['working', '--msg', 'about to rest']);
  await expect(activity(window, 'quiet')).toHaveText('about to rest');
  await expect(activity(window, 'quiet')).toBeVisible();
  await setStatus(dataDir, quiet.id, ['idle', '--msg', 'not shown']);
  await expect(sessionRow(window, 'quiet').locator('.status')).toHaveAttribute('data-state', 'idle');
  await expect(activity(window, 'quiet')).toBeHidden();
  await expect(activity(window, 'quiet')).toHaveText('');

  // A status set without --msg clears the line; so does --msg ''.
  await setStatus(dataDir, short.id, ['working']);
  await expect(activity(window, 'tester')).toBeHidden();
  await setStatus(dataDir, long.id, ['working', '--msg', '']);
  await expect(activity(window, 'writer')).toBeHidden();
});

test('the message takes the place of the terminal title while it shows', async () => {
  test.skip(windows, 'the title is set by printf');
  launched = await launchApp();
  const { window, dataDir } = launched;
  await readySelectedSession(launched);
  const titled = await newSession(dataDir, 'titled');
  await expect(sessionRow(window, 'titled')).toBeVisible();
  expect((await mindal(dataDir, ['session', 'write', titled.id, "printf '\\033]0;my-title\\007'"])).code).toBe(0);
  expect((await mindal(dataDir, ['session', 'press', titled.id, 'enter'])).code).toBe(0);
  await expect(titleLine(window, 'titled')).toHaveText('my-title');
  await expect(titleLine(window, 'titled')).toBeVisible();
  const before = (await sessionRow(window, 'titled').boundingBox())!.height;

  await setStatus(dataDir, titled.id, ['working', '--msg', 'building']);
  await expect(activity(window, 'titled')).toHaveText('building');
  await expect(activity(window, 'titled')).toBeVisible();
  await expect(titleLine(window, 'titled')).toBeHidden();
  // Two lines still: the name and the message.
  expect((await sessionRow(window, 'titled').boundingBox())!.height).toBe(before);
  // The row's tooltip keeps the title.
  await expect(sessionRow(window, 'titled')).toHaveAttribute('title', 'titled — my-title');

  await setStatus(dataDir, titled.id, ['working']);
  await expect(activity(window, 'titled')).toBeHidden();
  await expect(titleLine(window, 'titled')).toBeVisible();
  await expect(titleLine(window, 'titled')).toHaveText('my-title');
});

test('opening a done session clears the line; opening a blocked one hides it until the next hook report', async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  const hookRoot = tempDir('mindal-e2e-hook-');
  extraDirs.push(hookRoot);
  const hookEnv = claudeEnv(join(hookRoot, 'claude-env'));
  await readySelectedSession(launched);
  const finisher = await newSession(dataDir, 'finisher');
  const asker = await newSession(dataDir, 'asker');
  await expect(sessionRow(window, 'asker')).toBeVisible();
  // An agent runs only after the shell's first prompt; pwsh takes a while to show it, and a line
  // end it reports there would drop the message kept aside below.
  await expect
    .poll(async () => (await mindal(dataDir, ['session', 'read', asker.id])).stdout.trimEnd(), { timeout: windows ? 20_000 : 10_000 })
    .toMatch(new RegExp(`${PROMPT_READ}$`));

  // done: opening the session resets it to idle and the message goes.
  await setStatus(dataDir, finisher.id, ['done', '--msg', 'tests passed']);
  await expect(activity(window, 'finisher')).toHaveText('tests passed');
  await sessionRow(window, 'finisher').click();
  await expect(sessionRow(window, 'finisher').locator('.status')).toHaveAttribute('data-state', 'idle');
  await expect(activity(window, 'finisher')).toBeHidden();

  // blocked: a hook report keeps the agent's message across working and blocked.
  await setStatus(dataDir, asker.id, ['working', '--msg', 'editing files']);
  await setStatus(dataDir, asker.id, ['working', '--hook'], hookEnv);
  await setStatus(dataDir, asker.id, ['blocked', '--hook'], hookEnv);
  await expect(sessionRow(window, 'asker').locator('.status')).toHaveAttribute('data-state', 'blocked');
  await expect(activity(window, 'asker')).toHaveText('editing files');
  // The user opens it to answer: the line goes with the status.
  await sessionRow(window, 'asker').click();
  await expect(sessionRow(window, 'asker').locator('.status')).toHaveAttribute('data-state', 'idle');
  await expect(activity(window, 'asker')).toBeHidden();
  // The turn goes on: the next hook report shows the same message again.
  await setStatus(dataDir, asker.id, ['working', '--hook'], hookEnv);
  await expect(sessionRow(window, 'asker').locator('.status')).toHaveAttribute('data-state', 'working');
  await expect(activity(window, 'asker')).toHaveText('editing files');
  await expect(activity(window, 'asker')).toBeVisible();
  // The Stop hook ends the turn and the line. Another session is selected first, so the done
  // report stays done (the window resets its selected session's done to idle, which has no line).
  await sessionRow(window, 'finisher').click();
  await expect(sessionRow(window, 'finisher')).toHaveClass(/selected/);
  await setStatus(dataDir, asker.id, ['done', '--hook'], hookEnv);
  await expect(sessionRow(window, 'asker').locator('.status')).toHaveAttribute('data-state', 'done');
  await expect(activity(window, 'asker')).toBeHidden();
  await expect(activity(window, 'asker')).toHaveText('');
});

test("a folded parent does not show a hidden child's message", async () => {
  launched = await launchApp();
  const { window, dataDir } = launched;
  await readySelectedSession(launched);
  const parent = await newSession(dataDir, 'parent');
  const child = await newSession(dataDir, 'child', parent.id);
  await expect(sessionRow(window, 'child')).toBeVisible();
  await setStatus(dataDir, child.id, ['blocked', '--msg', 'which branch?']);
  await expect(activity(window, 'child')).toHaveText('which branch?');

  await sessionRow(window, 'parent').locator('.fold').click();
  await expect(sessionRow(window, 'child')).toBeHidden();
  // The folded row's badge carries the child's blocked status; its own line stays empty.
  await expect(sessionRow(window, 'parent').locator('.status')).toHaveAttribute('data-state', 'blocked');
  await expect(activity(window, 'parent')).toBeHidden();
  await expect(activity(window, 'parent')).toHaveText('');

  // Its own message shows, not the child's.
  await setStatus(dataDir, parent.id, ['working', '--msg', 'waiting for the child']);
  await expect(activity(window, 'parent')).toHaveText('waiting for the child');
});
