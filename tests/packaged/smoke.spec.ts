// Smoke check of the packaged app (`npm run dist`, then `npm run test:packaged`; the release
// workflow runs it on every OS before publishing). It proves what only a packaged build can
// break: the window loads from app.asar, the `mindal-host` in the resources folder starts a shell,
// the `mindal` shim runs the CLI from app.asar with the app's executable as Node, and the `yaml`
// package loads: the app creates `settings.yaml` and `mindal settings` reads it.
// `MINDAL_PACKAGED_APP` names the executable; the default is the unpacked build in `release/`.
import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { sanitizedEnv } from '../test-env';
import { checkHostsEnded } from '../leftovers';
import { expectTerminalText, isolatedEnv, repoRoot, screenshot, selectedSession, tempDir } from '../e2e/helpers';

function defaultExecutable(): string {
  const release = join(repoRoot, 'release');
  if (process.platform === 'darwin') return join(release, 'mac-arm64', 'Mindal.app', 'Contents', 'MacOS', 'Mindal');
  if (process.platform === 'win32') return join(release, 'win-unpacked', 'Mindal.exe');
  return join(release, 'linux-unpacked', 'mindal');
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the app's shim from outside the app: `bin/mindal`, or `bin\mindal.cmd` through cmd.exe. */
function mindal(dataDir: string, args: string[]): Promise<CliResult> {
  const windows = process.platform === 'win32';
  const shim = join(dataDir, 'bin', windows ? 'mindal.cmd' : 'mindal');
  // Node runs a .cmd file only through a shell, which joins the arguments as they are.
  const file = windows ? `"${shim}"` : shim;
  const argv = windows ? args.map((arg) => `"${arg}"`) : args;
  return new Promise((resolve) => {
    execFile(file, argv, { env: sanitizedEnv(), shell: windows }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('the packaged app starts a shell and its mindal shim works', async () => {
  const dataDir = tempDir('mindal-pkg-');
  const env = isolatedEnv(dataDir);
  // Windows has no /bin/bash: the default shell (PowerShell) runs there.
  if (process.platform === 'win32') delete env.MINDAL_TEST_SHELL;
  const app = await electron.launch({ executablePath: process.env.MINDAL_PACKAGED_APP || defaultExecutable(), args: [], env });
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
