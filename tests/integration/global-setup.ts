// Bundles the CLI and the headless core runner (`out/cli/mindal.js`, `out/core/run-core.js`) and
// builds `mindal-host` (`out/host/`) before the integration tests, so tests that start them run the current sources.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export default function setup(): void {
  const root = join(import.meta.dirname, '..', '..');
  for (const script of ['build-cli.mjs', 'build-host.mjs']) {
    execFileSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, stdio: 'inherit' });
  }
}
