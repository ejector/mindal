// Bundles the CLI and the headless core runner (`out/cli/mindal.js`, `out/core/run-core.js`) and
// builds `mindal-host` (`out/host/`) and `screen-check` (`host/target/`) before the integration
// tests, so tests that start them run the current sources. Fails when a test left something running.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import startTestRun from '../leftovers';

export default function setup(project: TestProject): () => Promise<void> {
  const root = join(import.meta.dirname, '..', '..');
  for (const [script, ...args] of [['build-cli.mjs'], ['build-host.mjs', '--check']] as const) {
    execFileSync(process.execPath, [join(root, 'scripts', script), ...args], { cwd: root, stdio: 'inherit' });
  }
  // The real `claude` finds its login only in the real home folder.
  return startTestRun({ keepHome: project.name === 'real-claude' });
}
