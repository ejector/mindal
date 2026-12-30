// Programs typed again after an app restart (`restore.enabled`): a fake `claude` first on PATH (a
// POSIX script that prints `FAKE-CLAUDE <its arguments>` and runs until it reads `quit`), a temp
// Claude config folder (`CLAUDE_CONFIG_DIR`, never the real `~/.claude`) with a prepared
// conversation file, and Claude's status line report through `mindal bar report` under
// `claudeEnv()`. Each test quits the app (or kills it with everything
// that it started) and launches it again over the same data folder.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { endHosts } from '../leftovers';
import { claudeEnv } from '../test-env';
import {
  expectTerminalText,
  killApp,
  launchApp,
  mindal,
  PROMPT_AT_END,
  readySelectedSession,
  selectedSession,
  removeTempDir,
  screenshot,
  tempDir,
  terminalText,
  typeCommand,
  windows,
  type LaunchedApp,
} from './helpers';

const FAKE_CLAUDE_NEEDS_POSIX = 'the fake claude is a POSIX script';
const CLAUDE_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
/** What a restart shows above the restored session's new shell. */
const RESTARTED = '── restarted';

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

interface Prepared {
  dataDir: string;
  env: Record<string, string>;
  /** The folder the session runs its programs in (the home folder of the default workspace). */
  home: string;
}

/**
 * A data folder with `settings.yaml` (restore on or off, and `commands` when given), a fake
 * `claude` and a fake `worker` first on PATH, and the app's environment.
 */
function prepare(enabled: boolean, commands?: string): Prepared {
  dataDir = tempDir('mindal-e2e-restore-');
  const bin = join(dataDir, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const fake = (name: string, marker: string): void => {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\necho "${marker} $*"\nwhile read -r line; do\n  [ "$line" = quit ] && exit 0\ndone\n`);
    chmodSync(file, 0o755);
  };
  fake('claude', 'FAKE-CLAUDE');
  fake('worker', 'FAKE-WORKER');
  writeFileSync(join(dataDir, 'settings.yaml'), `restore:\n  enabled: ${enabled}\n${commands ? `  commands: ${commands}\n` : ''}`);
  return {
    dataDir,
    env: { CLAUDE_CONFIG_DIR: join(dataDir, 'claude'), PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
    // `launchApp` makes `<dataDir>/home` the home folder, which the default workspace starts in.
    home: join(dataDir, 'home'),
  };
}

/**
 * Launches the app over the prepared data folder: its selected session. Only the first launch
 * waits for the shell's prompt: after a restart the saved line may be typed right after it, so
 * the terminal may never end with a bare prompt (the tests wait for what they expect instead).
 */
async function launch(p: Prepared, first = false): Promise<{ app: LaunchedApp; session: string }> {
  launched = await launchApp({ dataDir: p.dataDir, env: p.env });
  if (first) return { app: launched, session: await readySelectedSession(launched) };
  await expect(launched.window.locator('.session.selected')).toBeVisible({ timeout: 15_000 });
  const session = await selectedSession(launched.window);
  expect(session).toMatch(/^s_/);
  return { app: launched, session: session! };
}

async function quit(app: LaunchedApp): Promise<void> {
  launched = null;
  await app.app.close();
}

/** A conversation file of Claude for the folder (Claude got a message in that session). */
function conversation(p: Prepared, id: string): void {
  const dir = join(p.dataDir, 'claude', 'projects', p.home.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: 'task' } }) + '\n');
}

/** The session's restore fields in `state.json` now. */
function saved(p: Prepared, session: string): { line: string | null; claude: string | null } {
  const file = join(p.dataDir, 'state.json');
  if (!existsSync(file)) return { line: null, claude: null };
  const state = JSON.parse(readFileSync(file, 'utf8')) as { sessions: Array<{ id: string; restoreLine?: { line: string }; claudeSession?: string }> };
  const s = state.sessions.find((x) => x.id === session);
  return { line: s?.restoreLine?.line ?? null, claude: s?.claudeSession ?? null };
}

/** Claude's status line reports its session id from inside the session. */
async function reportClaude(p: Prepared, session: string, id: string): Promise<void> {
  const env = claudeEnv(join(p.dataDir, 'claude-report'), { MINDAL_SESSION_ID: session });
  const result = await mindal(p.dataDir, ['bar', 'report'], env, JSON.stringify({ session_id: id, model: { display_name: 'Opus' } }));
  expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
}

/** What the session's terminal shows below the last restart separator. */
async function sinceRestart(app: LaunchedApp, session: string): Promise<string> {
  const text = await terminalText(app.window, session);
  const at = text.lastIndexOf(RESTARTED);
  return at < 0 ? text : text.slice(at);
}

/** The first run: types `line` (a program that keeps running) and waits until the app saved it. */
async function runFirst(p: Prepared, line: string, marker: RegExp): Promise<{ app: LaunchedApp; session: string }> {
  const first = await launch(p, true);
  await typeCommand(first.app, line);
  await expectTerminalText(first.app.window, first.session, marker);
  return first;
}

/**
 * After a restart: the decision is made (a line that is not typed is dropped with its Claude id,
 * and `state.json` saved without them: after that nothing is typed), the new shell shows its
 * prompt, and nothing was typed into it.
 */
async function expectNothingTyped(p: Prepared, app: LaunchedApp, session: string): Promise<void> {
  await expect.poll(() => saved(p, session), { timeout: 15_000 }).toEqual({ line: null, claude: null });
  await expect.poll(() => sinceRestart(app, session), { timeout: 15_000 }).toMatch(PROMPT_AT_END);
  expect(await sinceRestart(app, session)).not.toMatch(/FAKE-|claude|worker/);
}

test.describe('restore after a restart', () => {
  test.skip(windows, FAKE_CLAUDE_NEEDS_POSIX);

  test('a claude line comes back as its resume line after quit and relaunch, and again after a second one', async () => {
    const p = prepare(true);
    const first = await runFirst(p, 'claude --model opus "task"', /^FAKE-CLAUDE --model opus task$/m);
    await expect.poll(() => saved(p, first.session).line).toBe('claude --model opus "task"');
    await reportClaude(p, first.session, CLAUDE_ID);
    conversation(p, CLAUDE_ID);
    await expect.poll(() => saved(p, first.session).claude).toBe(CLAUDE_ID);
    await quit(first.app);

    const second = await launch(p);
    expect(second.session).toBe(first.session);
    const resumed = `FAKE-CLAUDE --model opus --resume ${CLAUDE_ID}`;
    await expect.poll(() => sinceRestart(second.app, second.session), { timeout: 15_000 }).toContain(resumed);
    await screenshot(second.app.window, 'restore-claude-resumed');
    // The typed line is saved again, with the id it names: no message (report) is needed.
    await expect.poll(() => saved(p, second.session)).toEqual({ line: `claude --model opus --resume ${CLAUDE_ID}`, claude: CLAUDE_ID });
    await quit(second.app);

    const third = await launch(p);
    await expect.poll(() => sinceRestart(third.app, third.session), { timeout: 15_000 }).toContain(resumed);
  });

  test('a claude line comes back after the computer went down', async () => {
    const p = prepare(true);
    const first = await runFirst(p, 'claude --effort high', /^FAKE-CLAUDE --effort high$/m);
    await reportClaude(p, first.session, CLAUDE_ID);
    conversation(p, CLAUDE_ID);
    // The saves are debounced: the kill comes once both are on disk.
    await expect.poll(() => saved(p, first.session)).toEqual({ line: 'claude --effort high', claude: CLAUDE_ID });
    // Nothing is left of the app and of the programs in its sessions.
    launched = null;
    await killApp(first.app);
    await endHosts(p.dataDir);

    const second = await launch(p);
    await expect.poll(() => sinceRestart(second.app, second.session), { timeout: 15_000 }).toContain(`FAKE-CLAUDE --effort high --resume ${CLAUDE_ID}`);
  });

  test('a claude the user exited before quitting does not come back', async () => {
    const p = prepare(true);
    const first = await runFirst(p, 'claude', /^FAKE-CLAUDE ?$/m);
    await reportClaude(p, first.session, CLAUDE_ID);
    conversation(p, CLAUDE_ID);
    await expect.poll(() => saved(p, first.session).line).toBe('claude');
    await typeCommand(first.app, 'quit');
    await expect.poll(() => saved(p, first.session).line).toBeNull();
    await quit(first.app);

    const second = await launch(p);
    await expectNothingTyped(p, second.app, second.session);
  });

  test('a command not in restore.commands does not come back', async () => {
    const p = prepare(true);
    const first = await runFirst(p, 'worker --fast', /^FAKE-WORKER --fast$/m);
    // The quit saves the state while the line still runs: a listed line would be in it.
    await quit(first.app);
    expect(saved(p, first.session).line).toBeNull();

    const second = await launch(p);
    await expectNothingTyped(p, second.app, second.session);
  });

  test('a listed program other than claude comes back as it was typed', async () => {
    const p = prepare(true, '[claude, worker]');
    const first = await runFirst(p, 'MODE=x worker --fast', /^FAKE-WORKER --fast$/m);
    await expect.poll(() => saved(p, first.session).line).toBe('MODE=x worker --fast');
    await quit(first.app);

    const second = await launch(p);
    await expect.poll(() => sinceRestart(second.app, second.session), { timeout: 15_000 }).toContain('FAKE-WORKER --fast');
  });

  test('with restore off no line is saved and nothing comes back, and turning it on later brings back nothing', async () => {
    const p = prepare(false);
    const first = await runFirst(p, 'claude --model opus', /^FAKE-CLAUDE --model opus$/m);
    await reportClaude(p, first.session, CLAUDE_ID);
    conversation(p, CLAUDE_ID);
    // Started while restore is off: the line is not saved, only the reported Claude id.
    await expect.poll(() => saved(p, first.session)).toEqual({ line: null, claude: CLAUDE_ID });
    await quit(first.app);

    const setEnabled = (enabled: boolean): void => writeFileSync(join(p.dataDir, 'settings.yaml'), `restore:\n  enabled: ${enabled}\n`);
    setEnabled(true);
    const second = await launch(p);
    await expectNothingTyped(p, second.app, second.session);
    // A line started while restore is on is saved.
    await typeCommand(second.app, 'claude --model opus');
    await expectTerminalText(second.app.window, second.session, /^FAKE-CLAUDE --model opus$/m);
    await reportClaude(p, second.session, CLAUDE_ID);
    await expect.poll(() => saved(p, second.session)).toEqual({ line: 'claude --model opus', claude: CLAUDE_ID });
    await quit(second.app);

    setEnabled(false);
    const third = await launch(p);
    // The line was used once: dropped from the state at the start.
    await expectNothingTyped(p, third.app, third.session);
    await quit(third.app);

    setEnabled(true);
    const fourth = await launch(p);
    await expectNothingTyped(p, fourth.app, fourth.session);
  });
});
