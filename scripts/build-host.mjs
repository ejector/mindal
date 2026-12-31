// Builds `mindal-host` (host/, Rust) into `out/host/`, with the licence notices of what is in it; with `--test`, runs its tests instead; with
// `--check`, builds `screen-check` as well, which only tests use, into `host/target/`.
// The first run puts libghostty-vt into host/vendor/ghostty-vt: the prebuilt library on macOS and
// Windows; on Linux, where none is published, one built from source with Zig.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { hostNotices, NOTICES_FILE } from './host-notices.mjs';

const VERSION = '1.1.0'; // of libghostty-vt
const BASE_URL = `https://release.files.ghostty.org/libghostty-vt/${VERSION}`;
/** The Zig that libghostty-vt needs: any patch release of it. CI pins one (.github/actions/host-toolchain). */
const ZIG = '0.17';

/**
 * Per OS: the files to download with their SHA-256, where the static library is in them or the
 * `zig build` options that make it, and the Rust target (null: the one that this Rust is for).
 */
const PLATFORMS = {
  darwin: {
    files: { [`ghostty-vt-${VERSION}.xcframework.zip`]: 'b5f38b438b152a9814ecb17b97b8303e61a56533613034f4486af4395def236a' },
    library: ['ghostty-vt.xcframework', 'macos-arm64_x86_64', 'libghostty-vt.a'],
    target: null,
  },
  win32: {
    files: { [`ghostty-vt-${VERSION}-x86_64-windows-gnu.zip`]: '60682358c929102311e06f73581359bbf2f14deeb6aa146ceb56d013755a2d7c' },
    library: [`ghostty-vt-${VERSION}-x86_64-windows-gnu`, 'lib', 'ghostty-vt-static.lib'],
    target: 'x86_64-pc-windows-msvc',
  },
  linux: {
    files: {
      [`libghostty-vt-${VERSION}.tar.gz`]: 'e6bc7f1299b57c74c61fbf8d8a05cc102974d0a848731dae568bb7a362eee570',
      [`libghostty-vt-${VERSION}-deps.tar.gz`]: 'a4165a3ad16193a0740eb77d1b1379d43cfd90f42d42a89bf74ce21794eb5ac8',
    },
    options: ['-Doptimize=ReleaseFast', '-Dcpu=baseline', '-Dtarget=x86_64-linux-musl'],
    target: 'x86_64-unknown-linux-musl',
  },
};

const windows = process.platform === 'win32';
const root = join(import.meta.dirname, '..');
const host = join(root, 'host');
const vendor = join(host, 'vendor');

class BuildError extends Error {}

/** The full path of a program on PATH or in one of the `extra` folders. */
function find(name, extra = []) {
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...extra]) {
    if (!dir) continue;
    const path = join(dir, windows ? `${name}.exe` : name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Not here.
    }
  }
  return null;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw new BuildError(`${command} did not start: ${result.error.message}`);
  if (result.status !== 0) throw new BuildError(`${command} ${args.join(' ')} failed (${result.signal ?? `exit code ${result.status}`})`);
}

function findCargo() {
  const cargo = find('cargo', [join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin')]);
  if (!cargo) throw new BuildError('Rust is missing: building mindal-host needs cargo. Install Rust from https://rustup.rs and try again.');
  return cargo;
}

/** The target that the Rust beside cargo is for. */
function rustTarget(env) {
  const { stdout, error } = spawnSync('rustc', ['-vV'], { cwd: host, env, encoding: 'utf8' });
  const target = /^host: (\S+)$/m.exec(stdout ?? '')?.[1];
  if (!target) throw new BuildError(`rustc does not say what it builds for${error ? `: ${error.message}` : ''}`);
  return target;
}

/** The path and the version of the Zig on PATH. */
function findZig() {
  const zig = find('zig');
  const version = zig && spawnSync(zig, ['version'], { encoding: 'utf8' }).stdout?.trim();
  if (version?.startsWith(`${ZIG}.`)) return { zig, version };
  throw new BuildError(
    `${zig ? `Zig ${ZIG}.x is needed, ${zig} is ${version || 'of an unknown version'}` : 'Zig is missing'}: on Linux libghostty-vt is built from source. ` +
      `Put Zig ${ZIG}.x from https://ziglang.org/download/ on PATH and try again.`,
  );
}

async function download(file, sha256, folder) {
  const url = `${BASE_URL}/${file}`;
  let bytes;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      bytes = Buffer.from(await response.arrayBuffer());
      break;
    } catch (error) {
      if (attempt === 3) throw new BuildError(`${url} could not be downloaded: ${error.cause?.message ?? error.message}`);
    }
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) throw new BuildError(`${url} has the SHA-256 ${actual}, expected ${sha256}`);
  writeFileSync(join(folder, file), bytes);
}

/** Builds the static library in the unpacked sources; returns its path. */
function buildLibrary(zig, folder, options) {
  const prefix = join(folder, 'built');
  run(
    zig,
    ['build', '--prefix', prefix, '--system', join(folder, `libghostty-vt-${VERSION}-deps`), ...options],
    {
      cwd: join(folder, `libghostty-vt-${VERSION}`),
      // Zig 0.17 crashes with `--system` when its global cache is not a new one.
      env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: join(folder, 'zig-global'), ZIG_LOCAL_CACHE_DIR: join(folder, 'zig-local') },
    },
  );
  return join(prefix, 'lib', 'libghostty-vt.a');
}

/** Removes the work folders that interrupted runs left in host/vendor. */
function removeStaleWork() {
  for (const name of existsSync(vendor) ? readdirSync(vendor) : []) {
    const pid = Number(/^work-(\d+)$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      // Any other error means that the process is there.
      if (error.code === 'ESRCH') rmSync(join(vendor, name), { recursive: true, force: true });
    }
  }
}

/** Puts the static library into host/vendor/ghostty-vt, where host/build.rs links it from. */
async function prepareLibrary({ files, library, options }) {
  const target = join(vendor, 'ghostty-vt');
  const stamp = join(target, 'source.txt');
  removeStaleWork();
  const { zig, version } = library ? {} : findZig();
  const made = library ? library.join('/') : `Zig ${version} ${options.join(' ')}`;
  const source = `${[...Object.entries(files).map(([file, sha256]) => `${sha256}  ${file}`), made].join('\n')}\n`;
  const upToDate = () => existsSync(stamp) && readFileSync(stamp, 'utf8') === source;
  if (upToDate()) return;

  const work = join(vendor, `work-${process.pid}`);
  mkdirSync(work, { recursive: true });
  try {
    // Windows' own tar unpacks a zip; the one of Git for Windows, often first on PATH, does not.
    const tar = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    for (const [file, sha256] of Object.entries(files)) {
      console.log(`Downloading ${file}`);
      await download(file, sha256, work);
      run(tar, ['-xf', file], { cwd: work });
    }
    const built = library ? join(work, ...library) : buildLibrary(zig, work, options);
    const ready = join(work, 'ready');
    mkdirSync(ready);
    copyFileSync(built, join(ready, windows ? 'ghostty-vt.lib' : 'libghostty-vt.a'));
    writeFileSync(join(ready, 'source.txt'), source);
    // Another build may have put the same library there meanwhile: that one stays.
    if (upToDate()) return;
    rmSync(target, { recursive: true, force: true });
    try {
      renameSync(ready, target);
    } catch (error) {
      if (!upToDate()) throw error;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const platform = PLATFORMS[process.platform];
  if (!platform || (process.platform !== 'darwin' && process.arch !== 'x64')) {
    throw new BuildError(`mindal-host is not built for ${process.platform} on ${process.arch}: only for macOS, and for Linux and Windows on x64.`);
  }
  const cargo = findCargo();
  await prepareLibrary(platform);

  // cargo runs in host/: it reads host/.cargo/config.toml from its working folder. `MINDAL_VERSION`:
  // scripts/dist-next.mjs builds a later version.
  const version = process.env.MINDAL_VERSION || JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const env = { ...process.env, PATH: `${dirname(cargo)}${delimiter}${process.env.PATH ?? ''}`, MINDAL_VERSION: version };
  // Always named: a setting of the user's for cargo (`CARGO_BUILD_TARGET`) would build for another one, into another folder.
  const target = platform.target ?? rustTarget(env);
  if (process.argv.includes('--test')) {
    run(cargo, ['test', '--locked', '--target', target], { cwd: host, env });
    return;
  }
  const programs = { 'mindal-host': join(root, 'out', 'host') };
  if (process.argv.includes('--check')) programs['screen-check'] = join(host, 'target');
  run(cargo, ['build', '--release', '--locked', ...Object.keys(programs).flatMap((name) => ['--bin', name]), '--target', target], { cwd: host, env });
  const built = join(resolve(host, process.env.CARGO_TARGET_DIR || 'target'), target, 'release');
  for (const [name, folder] of Object.entries(programs)) install(join(built, windows ? `${name}.exe` : name), folder);
  let notices;
  try {
    notices = hostNotices({ host, cargo, env, target, library: VERSION, version });
  } catch (error) {
    throw new BuildError(error.message);
  }
  writeFileSync(join(root, 'out', 'host', NOTICES_FILE), notices);
}

/** Copies a program as a new file: macOS kills one whose signed file was written over in place. */
function install(program, folder) {
  mkdirSync(folder, { recursive: true });
  const fresh = join(folder, `${basename(program)}.${process.pid}.new`);
  try {
    copyFileSync(program, fresh);
    renameSync(fresh, join(folder, basename(program)));
  } finally {
    rmSync(fresh, { force: true });
  }
}

try {
  await main();
} catch (error) {
  if (!(error instanceof BuildError)) throw error;
  console.error(`build-host: ${error.message}`);
  process.exitCode = 1;
}
