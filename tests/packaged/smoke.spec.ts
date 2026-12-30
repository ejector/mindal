// Smoke check of the packaged app (`npm run dist`, then `npm run test:packaged`; the release
// workflow runs it on every OS before publishing). It proves what only a packaged build can
// break: the window loads from app.asar, the `mindal-host` in the resources folder starts a shell,
// the `mindal` shim runs the CLI from app.asar with the app's executable as Node, and the `yaml`
// package loads: the app creates `settings.yaml` and `mindal settings` reads it.
// `MINDAL_PACKAGED_APP` names the executable; the default is the unpacked build in `release/`.
// Its PATH has no Rust and no Zig, which nobody needs who installs Mindal.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { checkHostsEnded, endHosts } from '../leftovers';
import { expectTerminalText, isolatedEnv, removeTempDir, screenshot, selectedSession, tempDir, type LaunchedApp } from '../e2e/helpers';
import { isAlive } from '../host-process';
import { Agent, checkCopies, copies, defaultExecutable, launchPackaged, leave, mindal, quarantine, stop, withoutBuildTools } from './helpers';

test('the packaged app starts a shell and its mindal shim works', async () => {
  const dataDir = tempDir('mindal-pkg-');
  const env = isolatedEnv(dataDir, withoutBuildTools());
  // Windows has no /bin/bash: the default shell (PowerShell) runs there.
  if (process.platform === 'win32') delete env.MINDAL_TEST_SHELL;
  const app = await electron.launch({ executablePath: defaultExecutable(), args: [], env });
  try {
    // The app name keys the default data folder, which the CLI computes too: it must stay `mindal`.
    expect(await app.evaluate(({ app: electronApp }) => electronApp.getName())).toBe('mindal');
    expect(await app.evaluate(({ app: electronApp }) => electronApp.isPackaged)).toBe(true);

    const window = await app.firstWindow();
    await expect(window.locator('.session.selected')).toBeVisible({ timeout: 30_000 });
    const session = await selectedSession(window);
    expect(session).toMatch(/^s_/);

    const list = await mindal(dataDir, ['session', 'list', '--json']);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain(session!);

    // `yaml` is a runtime dependency of main and the CLI: the app wrote the default settings file,
    // and the CLI reads it.
    expect(readFileSync(join(dataDir, 'settings.yaml'), 'utf8')).toContain('# Mindal settings.');
    const settings = await mindal(dataDir, ['settings', '--json']);
    expect(settings.code, settings.stderr).toBe(0);
    expect(JSON.parse(settings.stdout)).toEqual({
      path: join(dataDir, 'settings.yaml'),
      // The defaults as a literal, not from the code that produces them.
      values: {
        bar: { height: 28, 'font-size': 12, color: '#d4d4d4' },
        restore: { enabled: false, commands: ['claude'] },
        notifications: { statuses: [], sound: false },
        terminal: {
          'font-family': 'Menlo, Monaco, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace',
          'font-size': 13,
          theme: 'dark',
          shell: 'default',
        },
      },
      errors: [],
      commands: [],
    });

    const write = await mindal(dataDir, ['session', 'write', session!, 'echo mindal-smoke']);
    expect(write.code, write.stderr).toBe(0);
    const press = await mindal(dataDir, ['session', 'press', session!, 'enter']);
    expect(press.code, press.stderr).toBe(0);

    // The command's output is a line of its own; the typed command line has the prompt before it.
    const output = /^mindal-smoke\s*$/m;
    await expect
      .poll(async () => (await mindal(dataDir, ['session', 'read', session!])).stdout, { timeout: 20_000 })
      .toMatch(output);
    await expectTerminalText(window, session!, output, 20_000);
    await screenshot(window, 'packaged-smoke');
    await app.close();
    checkHostsEnded(dataDir);
  } finally {
    await app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a session of the packaged app goes on while the app is closed', async () => {
  const folder = tempDir('mindal-pkg-');
  const dataDir = join(folder, 'data');
  let executable = defaultExecutable();
  if (process.platform === 'darwin') {
    // As from a browser's download. Only what Mindal reads is marked: macOS asks before it runs a
    // marked program, and `mindal-host` never runs from the app.
    const app = join(folder, 'Mindal.app');
    execFileSync('cp', ['-Rc', join(executable, '..', '..', '..'), app]);
    quarantine(join(app, 'Contents', 'Resources'));
    executable = join(app, 'Contents', 'MacOS', 'Mindal');
  }
  let launched: LaunchedApp | null = null;
  try {
    launched = await launchPackaged(executable, dataDir);
    const resources = await launched.app.evaluate(() => process.resourcesPath);
    expect(readFileSync(join(resources, 'mindal-host-licenses.txt'), 'utf8')).toMatch(/libghostty-vt[^]*Mitchell Hashimoto[^]*serde_json/);
    const agent = await Agent.start(launched, dataDir, 'counter', true);
    await agent.callsMore(2);
    checkCopies(dataDir);
    await leave(launched);
    launched = null;
    expect(isAlive(agent.pid)).toBe(true);
    await agent.callsMore(2);

    launched = await launchPackaged(executable, dataDir);
    const calls = await agent.endCalls();
    expect(calls.filter(({ code, output }) => code !== 0 || output !== '')).toEqual([]);
    await agent.expectNoGap(launched);
    await expect(launched.window.locator('.session.selected')).toContainText(`step ${calls.length}`);
    expect(copies(dataDir)).toHaveLength(1);
    await screenshot(launched.window, 'packaged-left-running');
    await stop(launched);
    launched = null;
    expect(isAlive(agent.pid)).toBe(false);
  } finally {
    if (launched) await stop(launched).catch(console.error);
    await endHosts(dataDir);
    removeTempDir(folder);
  }
});
