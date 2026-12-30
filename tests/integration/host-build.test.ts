// scripts/build-host.mjs: the binary and the licence notices it made (global-setup.ts runs it), and
// what it says when a tool is missing or a download is not the expected file. The failing runs use a
// copy of the script in an empty folder, so they build and download nothing.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtIn, crateNotice } from '../../scripts/host-notices.mjs';
import { sanitizedEnv } from '../test-env';

const root = join(import.meta.dirname, '..', '..');
const windows = process.platform === 'win32';

describe('build-host', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mindal-build-host-'));
    mkdirSync(join(dir, 'scripts'));
    for (const name of ['build-host.mjs', 'host-notices.mjs']) copyFileSync(join(root, 'scripts', name), join(dir, 'scripts', name));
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

describe('the licence notices of mindal-host', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mindal-notices-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A crate as `cargo metadata` gives it, with these files in its folder. */
  const crate = (name: string, license: string | null, files: Record<string, string>, kind = 'lib') => {
    mkdirSync(join(dir, name));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, name, file), text);
    return { id: name, name, version: '1.0.0', license, authors: ['Somebody'], manifest_path: join(dir, name, 'Cargo.toml'), targets: [{ kind: [kind] }] };
  };

  it('are there for all that is built in, on this system', () => {
    const text = readFileSync(join(root, 'out', 'host', 'mindal-host-licenses.txt'), 'utf8');
    const titles = [...text.matchAll(/^={80}\n(.+)\n={80}\n\n(?=\S)/gm)].map((match) => match[1]!.replace(/ \d.*$/, ''));
    const system = { darwin: ['libc'], win32: ['windows-link', 'windows-sys'], linux: ['libc', 'musl'] }[process.platform as string]!;
    const bundled = ['Highway', 'Wuffs', 'Zig', 'simdutf', 'uucode'].map((name) => `${name} (in libghostty-vt)`);
    const crates = ['cfg-if', 'getrandom', 'itoa', 'memchr', 'serde', 'serde_core', 'serde_json', 'zmij'];
    expect(titles.sort()).toEqual(['libghostty-vt', "Rust's standard library", ...bundled, ...crates, ...system].sort());
    expect(text).toContain('Mitchell Hashimoto');
  });

  it('name every crate in the library of the Rust that builds it', () => {
    const cargoBin = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin');
    const env = { ...process.env, PATH: `${cargoBin}${delimiter}${process.env.PATH}` };
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8', env, cwd: join(root, 'host') }).trim();
    const target = { darwin: `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`, win32: 'x86_64-pc-windows-msvc', linux: 'x86_64-unknown-linux-musl' }[process.platform as string]!;
    const libraries = readdirSync(join(sysroot, 'lib', 'rustlib', target, 'lib')).flatMap((name) => /^lib(\w+)-[0-9a-f]+\.rlib$/.exec(name)?.[1] ?? []);
    // Rust's own, and what only tests use.
    const own = /^(core|alloc|std|std_detect|proc_macro|test|getopts|unwind|sysroot|panic_\w+|profiler_builtins|rustc_std_workspace_\w+)$/;
    const text = readFileSync(join(root, 'host', 'licenses', 'rust.txt'), 'utf8');
    const named = [...text.matchAll(/^--- (\S+) ---$/gm)].map((match) => match[1]!.replaceAll('-', '_'));
    expect(libraries).toContain('std');
    expect(libraries.filter((name) => !own.test(name) && !named.includes(name))).toEqual([]);
  });

  it('cannot be made when a crate brings none', () => {
    const files = { 'LICENSE-MIT': 'MIT text', 'LICENSE-APACHE': 'Apache text', 'src.rs': '' };
    expect(crateNotice(crate('both', 'MIT OR Apache-2.0', files))).toEqual({ title: 'both 1.0.0', text: 'Authors: Somebody\n\nMIT text' });
    expect(crateNotice(crate('and', 'MIT AND Apache-2.0', files)).text).toContain('Apache text\n\nMIT text');
    expect(crateNotice(crate('one', 'Zlib', { COPYING: 'Zlib text' })).text).toContain('Zlib text');
    expect(() => crateNotice(crate('none', 'MIT', { 'README.md': 'MIT' }))).toThrow(/the crate none 1\.0\.0 \(MIT\) brings no licence file/);
  });

  it('leave out what only runs during the build', () => {
    const dep = (pkg: string, kind: string | null = null) => ({ pkg, dep_kinds: [{ kind }] });
    const packages = [crate('root', null, {}), crate('lib', 'MIT', {}), crate('deep', 'MIT', {}), crate('macro', 'MIT', {}, 'proc-macro'), crate('syn', 'MIT', {}), crate('build', 'MIT', {})];
    const deps: Record<string, object[]> = { root: [dep('lib'), dep('macro'), dep('build', 'build')], lib: [dep('deep'), dep('build', 'dev')], macro: [dep('syn')] };
    const resolve = { root: 'root', nodes: packages.map(({ id }) => ({ id, deps: deps[id] ?? [] })) };
    expect(builtIn({ packages, resolve }).map(({ name }: { name: string }) => name)).toEqual(['deep', 'lib']);
  });
});
