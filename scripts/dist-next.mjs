// Packages the present sources once more as the next patch version, with a `mindal-host` of that
// version, into release/next/: what the update tests (tests/packaged/update.spec.ts) install over
// the version in release/. For tests only, never released.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const run = (args, env = {}) => execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// Of a prerelease (0.4.0-beta.1) as well.
const [, major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? [];
if (patch === undefined) {
  console.error(`dist-next: the version ${version} in package.json does not begin with three numbers`);
  process.exit(1);
}
const next = `${major}.${minor}.${Number(patch) + 1}`;

try {
  run(['scripts/build-host.mjs'], { MINDAL_VERSION: next });
  run(['node_modules/electron-builder/cli.js', '--publish', 'never', `-c.extraMetadata.version=${next}`, '-c.directories.output=release/next']);
} finally {
  run(['scripts/build-host.mjs']);
}
