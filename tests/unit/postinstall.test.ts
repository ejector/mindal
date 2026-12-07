// The postinstall script makes node-pty's spawn-helper executable.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sanitizedEnv } from '../test-env';

const script = join(import.meta.dirname, '..', '..', 'scripts', 'postinstall.mjs');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('postinstall', () => {
  it('sets the exec bit on spawn-helper in prebuilds and build folders', () => {
    const root = mkdtempSync(join(tmpdir(), 'mindal-postinstall-'));
    dirs.push(root);
    const helpers = [join(root, 'prebuilds', 'darwin-arm64'), join(root, 'build', 'Release')].map((dir) => {
      mkdirSync(dir, { recursive: true });
      const helper = join(dir, 'spawn-helper');
      writeFileSync(helper, '');
      chmodSync(helper, 0o644);
      return helper;
    });

    const result = spawnSync(process.execPath, [script, root], { encoding: 'utf8', env: sanitizedEnv() });
    expect(result.status, result.stderr).toBe(0);
    for (const helper of helpers) expect(statSync(helper).mode & 0o777).toBe(0o755);

    const again = spawnSync(process.execPath, [script, root], { encoding: 'utf8', env: sanitizedEnv() });
    expect(again.status).toBe(0);
    expect(again.stdout).toBe('');
  });

  it('does nothing when node-pty is missing', () => {
    const parent = mkdtempSync(join(tmpdir(), 'mindal-postinstall-'));
    dirs.push(parent);
    const root = join(parent, 'missing'); // never created
    const result = spawnSync(process.execPath, [script, root], { encoding: 'utf8', env: sanitizedEnv() });
    expect(result.status).toBe(0);
  });
});
