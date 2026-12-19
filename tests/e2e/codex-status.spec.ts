// Codex statuses in the window: `mindal setup codex` (through the app's shim) writes Mindal's hooks
// into a temp CODEX_HOME (`launchApp()` sets it under the data folder: never the real ~/.codex),
// and a fake `codex` (a symlink to /bin/bash named `codex`, so `ps` shows that name and the hook
// guard counts one Codex run; started by its full path, so no real Codex can run) in a session that
// is not selected runs the written PermissionRequest and Stop commands as Codex does:
// `/bin/sh -c <command>` as its child, Codex's hook JSON on stdin. The sidebar shows
// `blocked`, then `done`, and main records a notification for each (`settings.yaml` lists both
// statuses before the launch; the default `[]` raises none).
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import type { Session } from '../../src/core/protocol';
import { launchApp, mindal, mindalJson, readySelectedSession, removeTempDir, screenshot, selectedSession, sessionRow, tempDir, windows, type LaunchedApp } from './helpers';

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

/** Codex's hook JSON for `event` (the fields codex-cli 0.177.4 sends). */
function hookJson(event: string, cwd: string): string {
  const base: Record<string, unknown> = {
    session_id: '019b3c2e-7a10-7c42-9d1e-5f6a7b8c9d0e',
    transcript_path: join(cwd, '.codex-rollout.jsonl'),
    cwd,
    hook_event_name: event,
    model: 'gpt-5.5-codex',
    turn_id: '019b3c2e-7b00-7000-8000-000000000001',
    permission_mode: 'default',
  };
  if (event === 'PermissionRequest') {
    Object.assign(base, { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' }, tool_use_id: 'call_1' });
  }
  if (event === 'Stop') Object.assign(base, { stop_hook_active: false, last_assistant_message: 'The tests pass.' });
  return JSON.stringify(base);
}

/** The events the fake codex runs, in order; each waits for `<event>.go` in its folder. */
const EVENTS = ['PermissionRequest', 'Stop'] as const;

test('a Codex session shows blocked, then done, and notifies both', async () => {
  test.skip(windows, 'the fake codex is bash running a POSIX script');
  dataDir = tempDir('mindal-e2e-codex-');
  const bin = join(dataDir, 'fake-bin');
  const hooks = join(dataDir, 'fake-codex');
  mkdirSync(bin, { recursive: true });
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(dataDir, 'settings.yaml'), 'notifications:\n  statuses: [blocked, done]\n');
  launched = await launchApp({ dataDir });
  const { app, window } = launched;
  const shell = await readySelectedSession(launched);

  // `mindal()` gives the CLI the app's CODEX_HOME (`<dataDir>/codex`).
  const setup = await mindal(dataDir, ['setup', 'codex']);
  expect(setup, setup.stderr).toMatchObject({ code: 0 });
  expect(setup.stdout).toContain(join(dataDir, 'codex', 'hooks.json'));
  expect(setup.stdout).toContain('open /hooks');
  // The commands Codex would run, read back from the hooks.json setup wrote.
  const file = JSON.parse(readFileSync(join(dataDir, 'codex', 'hooks.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  for (const event of EVENTS) {
    const command = file.hooks[event]?.[0]?.hooks[0]?.command;
    expect(command, event).toContain(' --hook');
    writeFileSync(join(hooks, `${event}.command`), command!);
    writeFileSync(join(hooks, `${event}.json`), hookJson(event, join(dataDir, 'home')));
  }

  // The fake codex: `<bin>/codex` is /bin/bash under that name, running a script that, for each
  // event, waits for the test's signal, then runs the hook command with the hook JSON on stdin, as
  // Codex does; then runs until told to quit. The hook's `/bin/sh` is started by the fake's own
  // bash (a plain command, not in `$(…)`, a pipeline or a subshell: a forked copy of the fake still
  // shows as `codex`, and a hook under it would count as a second Codex run and stay silent).
  const fake = join(bin, 'codex');
  symlinkSync('/bin/bash', fake);
  const script = join(hooks, 'fake-codex.sh');
  writeFileSync(
    script,
    [
      `dir='${hooks}'`,
      'echo FAKE-CODEX started',
      `for event in ${EVENTS.join(' ')}; do`,
      '  while [ ! -e "$dir/$event.go" ]; do sleep 0.1; done',
      '  command=$(cat "$dir/$event.command")',
      '  /bin/sh -c "$command" < "$dir/$event.json"',
      '  echo "FAKE-CODEX $event exit $?"',
      'done',
      'while [ ! -e "$dir/quit" ]; do sleep 0.1; done',
      '',
    ].join('\n'),
  );

  const codex = await mindalJson<Session>(dataDir, ['session', 'new', '--workspace', 'default', '--name', 'codex', '--exec', `${fake} ${script}`]);
  await expect(sessionRow(window, 'codex')).toBeVisible();
  await sessionRow(window, 'shell').click();
  await expect.poll(() => selectedSession(window)).toBe(shell);
  const status = sessionRow(window, 'codex').locator('.status');
  await expect(status).toHaveAttribute('data-state', 'idle');

  // PermissionRequest: blocked, "Waiting for you".
  writeFileSync(join(hooks, 'PermissionRequest.go'), '');
  await expect(status).toHaveAttribute('data-state', 'blocked');
  await expect.poll(() => notifications(app)).toEqual([{ session: codex.id, title: 'default / codex', body: 'Waiting for you', silent: true }]);

  // Stop: done, "Done".
  writeFileSync(join(hooks, 'Stop.go'), '');
  await expect(status).toHaveAttribute('data-state', 'done');
  await expect
    .poll(() => notifications(app))
    .toEqual([
      { session: codex.id, title: 'default / codex', body: 'Waiting for you', silent: true },
      { session: codex.id, title: 'default / codex', body: 'Done', silent: true },
    ]);
  // The hooks were silent and exited 0: the fake codex printed only its own lines.
  const read = await mindal(dataDir, ['session', 'read', codex.id]);
  expect(read.stdout).toMatch(/FAKE-CODEX started\s+FAKE-CODEX PermissionRequest exit 0\s+FAKE-CODEX Stop exit 0/);
  await screenshot(window, 'codex-status');
  writeFileSync(join(hooks, 'quit'), '');
});
