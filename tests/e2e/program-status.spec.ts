// Stated statuses in the window: a program in a session that is not selected states its status to
// the terminal (OSC 7501) as Claude Code does, and the sidebar and the notifications follow it,
// while hook reports that arrive late or are wrong, run through the app's shim, change nothing.
// The program is a Node script (the same on every OS) that states what the test writes into its
// folder; on Windows PowerShell starts it and ConPTY passes its reports on.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';
import { launchApp, mindal, mindalJson, PROMPT_READ, readySelectedSession, removeTempDir, screenshot, selectedSession, sessionRow, tempDir, windows, type LaunchedApp } from './helpers';

let launched: LaunchedApp | null = null;
let dataDir: string | null = null;

test.afterEach(async () => {
  try {
    await launched?.close();
  } finally {
    launched = null;
    if (dataDir) removeTempDir(dataDir);
    dataDir = null;
  }
});

interface RecordedNotice {
  session: string;
  title: string;
  body: string;
  silent: boolean;
}

/** The notifications main recorded. */
const notifications = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { mindalTestNotifications?: RecordedNotice[] }).mindalTestNotifications ?? []);

/**
 * The program: asks whether the terminal takes part in the protocol and prints `answered` once it
 * does, then states the text of `<n>.say` (1, 2, …) in its folder and prints `said <n>` after it,
 * until that text is `quit`.
 */
const PROGRAM = `
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
let answer = '';
process.stdin.setRawMode(true);
process.stdin.on('data', (data) => {
  const before = answer.includes('7501;?:states=');
  answer += data;
  if (!before && answer.includes('7501;?:states=')) console.log('answered');
});
process.stdout.write('\\x1b]7501;?\\x1b\\\\agent started\\r\\n');
let n = 1;
setInterval(() => {
  const file = join(process.argv[2], n + '.say');
  if (!existsSync(file)) return;
  const state = readFileSync(file, 'utf8');
  if (state === 'quit') process.exit(0);
  process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code\\x1b\\\\said ' + n++ + '\\r\\n');
}, 20);
`;

test('the status a program states shows at once, and a hook that contradicts it changes nothing', async () => {
  dataDir = tempDir('mindal-e2e-stated-');
  const data = dataDir;
  const says = join(data, 'says');
  mkdirSync(says);
  writeFileSync(join(data, 'agent.js'), PROGRAM);
  writeFileSync(join(data, 'settings.yaml'), 'notifications:\n  statuses: [blocked, done]\n');
  const hookEnv = claudeEnv(join(data, 'claude-env'));
  launched = await launchApp({ dataDir: data });
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);

  // The session is never selected: the window has not opened its terminal.
  const { id } = await mindalJson<Session>(data, ['session', 'new', '--workspace', 'default', '--name', 'agent']);
  const other = await mindalJson<Session>(data, ['session', 'new', '--workspace', 'default', '--name', 'other']);
  await sessionRow(window, 'shell').click();
  await expect.poll(() => selectedSession(window)).toBe(shell);

  const cli = async (args: string[], env: Record<string, string> = {}, input?: string): Promise<string> => {
    const result = await mindal(data, args, env, input);
    expect(result, result.stderr).toMatchObject({ code: 0 });
    return result.stdout;
  };
  const shows = (pattern: RegExp) =>
    expect.poll(() => cli(['session', 'read', id]), { timeout: windows ? 20_000 : 10_000 }).toMatch(pattern);
  await shows(new RegExp(`${PROMPT_READ}\\s*$`));
  await cli(['session', 'write', id, `${windows ? '& ' : ''}'${process.execPath}' '${join(data, 'agent.js')}' '${says}'`]);
  await cli(['session', 'press', id, 'enter']);
  await shows(/^agent started/m);
  // Whether the answer reaches a program through ConPTY is not known.
  if (!windows) await shows(/^answered *$/m);

  let said = 0;
  const say = (text: string): void => {
    writeFileSync(join(says, 'next'), text);
    renameSync(join(says, 'next'), join(says, `${++said}.say`));
  };
  /** The program states this; resolves when Mindal has read it. */
  const state = async (text: string): Promise<void> => {
    say(text);
    await shows(new RegExp(`^said ${said} *$`, 'm'));
  };
  const status = sessionRow(window, 'agent').locator('.status');
  const activity = sessionRow(window, 'agent').locator('.session-activity');
  const showsStatus = (name: string) => expect(status).toHaveAttribute('data-state', name);
  /** Runs a hook's report through the app's shim; the status is `after` once it has returned. */
  const hook = async (event: string, reported: string, after: string): Promise<void> => {
    await cli(['status', 'set', id, reported, '--hook'], hookEnv, JSON.stringify({ session_id: '9cb27d19-0cfd-4a2b-8c3d-1234567890ab', hook_event_name: event }));
    const sessions = await mindalJson<Session[]>(data, ['session', 'list']);
    expect(sessions.find((session) => session.id === id)?.status.state, `${event} → ${reported}`).toBe(after);
  };

  // A turn stopped with Esc: idle without the line; the hooks of its last tool arrive late.
  await state('idle');
  await state('working');
  await showsStatus('working');
  await cli(['status', 'set', id, 'working', '--msg', 'writing the essay']);
  await expect(activity).toHaveText('writing the essay');
  await state('idle');
  await showsStatus('idle');
  await expect(activity).toBeHidden();
  await hook('PostToolUse', 'working', 'idle');
  await hook('PermissionRequest', 'blocked', 'idle');

  // A permission prompt, then its approval: working before any hook, with the message.
  await state('working');
  await cli(['status', 'set', id, 'working', '--msg', 'running the tests']);
  await state('blocked');
  await showsStatus('blocked');
  await hook('PermissionRequest', 'blocked', 'blocked');
  await hook('PostToolUse', 'working', 'blocked');
  await screenshot(window, 'program-status-blocked');
  await state('working');
  await showsStatus('working');
  await expect(activity).toHaveText('running the tests');
  await hook('PermissionRequest', 'blocked', 'working');
  // The main turn ended, a background agent works on.
  await hook('Stop', 'done', 'working');
  await screenshot(window, 'program-status-approved');

  // The end of the turn; its hooks arrive after it.
  await state('done');
  await showsStatus('done');
  await hook('PostToolUse', 'working', 'done');
  await hook('Stop', 'done', 'done');

  // One notification per real blocked and done, none for the stopped turn or a hook: another
  // session's comes right after them.
  await cli(['status', 'set', other.id, 'done']);
  const notice = (session: string, name: string, body: string): RecordedNotice => ({ session, title: `default / ${name}`, body, silent: true });
  await expect.poll(async () => (await notifications(app)).at(-1)?.session).toBe(other.id);
  expect(await notifications(app)).toEqual([notice(id, 'agent', 'Waiting for you'), notice(id, 'agent', 'Done'), notice(other.id, 'other', 'Done')]);
  await screenshot(window, 'program-status-done');

  // The program ends: the unread `done` stays.
  say('quit');
  await shows(new RegExp(`${PROMPT_READ}\\s*$`));
  await showsStatus('done');
});
