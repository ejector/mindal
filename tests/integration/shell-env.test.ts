// Capturing the login-shell environment with a real bash and a temp HOME (the user's own
// profile files are never read).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { captureLoginEnv } from '../../src/core/shell-env';
import { readPid } from '../host-process';
import { TestProcesses } from '../processes';
import { sanitizedEnv } from '../test-env';

const posix = process.platform !== 'win32';
const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function homeWithProfile(profile: string): string {
  const home = mkdtempSync(join(tmpdir(), 'mindal-loginenv-'));
  roots.push(home);
  writeFileSync(join(home, '.bash_profile'), profile);
  return home;
}

describe.runIf(posix)('captureLoginEnv', () => {
  it('returns the environment of an interactive login shell, sanitized', async () => {
    const home = homeWithProfile(
      ['export LOGIN_PROBE="from profile"', 'export MULTI="a', 'b"', 'export CLAUDECODE=1', 'export MINDAL_LEAK=1', 'echo noise from profile'].join('\n'),
    );
    const env = await captureLoginEnv({ shell: '/bin/bash', env: { ...sanitizedEnv(), HOME: home, CLAUDE_CODE_X: '1' } });
    expect(env.LOGIN_PROBE).toBe('from profile');
    expect(env.MULTI).toBe('a\nb');
    expect(env.HOME).toBe(home);
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_X).toBeUndefined();
    expect(env.MINDAL_LEAK).toBeUndefined();
    expect(env.MINDAL_RESOLVING_ENVIRONMENT).toBeUndefined();
  });

  it('falls back to the sanitized starting environment on a timeout', async () => {
    const home = homeWithProfile('export LOGIN_PROBE=late\nsleep 5\n');
    const started = Date.now();
    const env = await captureLoginEnv({ shell: '/bin/bash', env: { HOME: home, PATH: '/usr/bin:/bin', CLAUDECODE: '1' }, timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(env).toEqual({ HOME: home, PATH: '/usr/bin:/bin' });
  });

  it('returns as soon as the environment is complete, even when an rc file left a process holding stdout', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'mindal-loginenv-pid-')), 'pid');
    roots.push(join(pidFile, '..'));
    const home = homeWithProfile(`export LOGIN_PROBE=bg\nsleep 30 &\necho $! > '${pidFile}'\n`);
    const started = Date.now();
    const env = await captureLoginEnv({ shell: '/bin/bash', env: { ...sanitizedEnv(), HOME: home }, timeoutMs: 5000 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(env.LOGIN_PROBE).toBe('bg');
    // The user's background process is left alone.
    const processes = new TestProcesses();
    const pid = processes.note(readPid(pidFile), { commandLine: 'sleep 30' });
    expect(processes.isAlive(pid)).toBe(true);
    await processes.endAll();
  });

  it('falls back when the shell does not exist', async () => {
    const env = await captureLoginEnv({ shell: '/no/such/shell', env: { PATH: '/bin', MINDAL_X: '1' } });
    expect(env).toEqual({ PATH: '/bin' });
  });
});
