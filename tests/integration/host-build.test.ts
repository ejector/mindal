// scripts/build-host.mjs: the binary it built (global-setup.ts runs it), and what it says when a
// tool is missing or a download is not the expected file. The failing runs use a copy of the script
// in an empty folder, so they build and download nothing.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sanitizedEnv } from '../test-env';

const root = join(import.meta.dirname, '..', '..');
const windows = process.platform === 'win32';

describe('build-host', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mindal-build-host-'));
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(root, 'scripts', 'build-host.mjs'), join(dir, 'scripts', 'build-host.mjs'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the copied script with only `<dir>/bin` on PATH; `nodeArgs` go before the script. */
  const build = (...nodeArgs: string[]) => {
    const env = sanitizedEnv();
    for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
    return spawnSync(process.execPath, [...nodeArgs, join(dir, 'scripts', 'build-host.mjs')], {
      encoding: 'utf8',
      env: { ...env, PATH: join(dir, 'bin'), HOME: dir, USERPROFILE: dir, CARGO_HOME: join(dir, 'cargo') },
    });
  };
  const tool = (name: string, script: string) => {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'bin', windows ? `${name}.exe` : name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };

  it('puts a binary with libghostty-vt into out/host', () => {
    const binary = join(root, 'out', 'host', windows ? 'mindal-host.exe' : 'mindal-host');
    expect(execFileSync(binary, ['--version'], { encoding: 'utf8', env: sanitizedEnv() })).toMatch(/^mindal-host \S+ \(libghostty-vt 1\.1\.0\)\n$/);
  });

  it.runIf(windows)('needs no Visual C++ runtime installed', () => {
    // The names of the DLLs a program imports are plain text in it.
    const binary = readFileSync(join(root, 'out', 'host', 'mindal-host.exe'), 'latin1');
    expect(binary).toMatch(/kernel32\.dll/i);
    expect(binary).not.toMatch(/vcruntime\d+\.dll|api-ms-win-crt/i);
  });

  it('says that Rust is missing', () => {
    const result = build();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Rust is missing');
    expect(result.stderr).toContain('https://rustup.rs');
  });

  it.runIf(process.platform === 'linux')('says that Zig is missing or of another version', () => {
    tool('cargo', 'exit 1');
    expect(build().stderr).toMatch(/Zig is missing.*https:\/\/ziglang\.org\/download/);
    tool('zig', 'echo 0.16.0');
    const result = build();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Zig 0\.17\.x is needed, .* is 0\.16\.0/);
  });

  it('refuses a download with another checksum', () => {
    tool('cargo', 'exit 1');
    tool('zig', 'echo 0.17.1');
    const fetchWrongBytes = join(dir, 'fetch-wrong-bytes.mjs');
    writeFileSync(fetchWrongBytes, "globalThis.fetch = async () => new Response('something else');\n");
    // Left by a run that was interrupted, and by one that still goes on.
    const { pid: ended } = spawnSync(process.execPath, ['--version']);
    const running = `work-${process.pid}`;
    for (const name of [`work-${ended}`, running]) mkdirSync(join(dir, 'host', 'vendor', name), { recursive: true });

    const result = build('--import', pathToFileURL(fetchWrongBytes).href);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/libghostty-vt\/1\.1\.0\/\S+ has the SHA-256 [0-9a-f]{64}, expected [0-9a-f]{64}/);
    expect(readdirSync(join(dir, 'host', 'vendor'))).toEqual([running]);
  });
});
