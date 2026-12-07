// Makes node-pty's macOS/Linux `spawn-helper` executable.
// Some node-pty builds ship it without the exec bit, and then every spawn
// fails with "posix_spawnp failed".
// Usage: node scripts/postinstall.mjs [<node-pty folder>]
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

if (process.platform === 'win32') process.exit(0);

const root = process.argv[2] ?? join(import.meta.dirname, '..', 'node_modules', 'node-pty');
const dirs = [join(root, 'build', 'Release'), join(root, 'build', 'Debug')];
const prebuilds = join(root, 'prebuilds');
if (existsSync(prebuilds)) {
  for (const name of readdirSync(prebuilds)) dirs.push(join(prebuilds, name));
}

for (const dir of dirs) {
  const helper = join(dir, 'spawn-helper');
  if (!existsSync(helper)) continue;
  const mode = statSync(helper).mode;
  if ((mode & 0o111) !== 0o111) {
    chmodSync(helper, mode | 0o755);
    console.log(`postinstall: made ${helper} executable`);
  }
}
