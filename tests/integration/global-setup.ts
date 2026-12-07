// Bundles the CLI and the headless core runner (`out/cli/mindal.js`, `out/core/run-core.js`)
// before the integration tests, so tests that start them run the current sources.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export default function setup(): void {
  const root = join(import.meta.dirname, '..', '..');
  execFileSync(process.execPath, [join(root, 'scripts', 'build-cli.mjs')], { cwd: root, stdio: 'inherit' });
}
