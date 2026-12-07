// node-pty smoke test: the native module loads and spawns under plain Node and under
// Electron as Node. This is the only test that imports node-pty directly; everything
// else goes through `src/core/pty-backend.ts`.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as pty from 'node-pty';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const fixture = join(import.meta.dirname, 'fixtures', 'pty-smoke.cjs');
const isWindows = process.platform === 'win32';

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

describe('node-pty smoke', () => {
  it('spawns a command under plain Node (in-process)', async () => {
    const file = isWindows ? 'cmd.exe' : '/bin/sh';
    const args = isWindows ? ['/d', '/c', 'echo ok'] : ['-c', 'echo ok'];
    const child = pty.spawn(file, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: cleanEnv() });
    let output = '';
    child.onData((data) => {
      output += data;
    });
    const exitCode = await new Promise<number>((resolve) => child.onExit((e) => resolve(e.exitCode)));
    expect(exitCode).toBe(0);
    expect(output).toContain('ok');
  });

  it('spawns a command under plain Node (child process)', () => {
    const result = spawnSync(process.execPath, [fixture], { encoding: 'utf8', env: cleanEnv(), timeout: 20_000 });
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as { output: string; exitCode: number };
    expect(parsed.exitCode).toBe(0);
    expect(parsed.output).toContain('ok');
  });

  it('spawns a command under Electron as Node (ELECTRON_RUN_AS_NODE=1)', () => {
    const electronPath = require('electron') as string;
    const result = spawnSync(electronPath, [fixture], {
      encoding: 'utf8',
      env: { ...cleanEnv(), ELECTRON_RUN_AS_NODE: '1' },
      timeout: 20_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as { output: string; exitCode: number; versions: Record<string, string> };
    expect(parsed.versions.electron).toBeTruthy();
    expect(parsed.exitCode).toBe(0);
    expect(parsed.output).toContain('ok');
  });
});
