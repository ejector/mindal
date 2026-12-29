// What the tests against the real `claude` share: when they run, and what keeps them away from the
// developer's own Claude Code.
import type { ProcessResult } from '../run-core-process';

export const enabled = process.env.MINDAL_REAL_CLAUDE === '1';
export const posix = process.platform !== 'win32';

/** Variables of the developer's Claude session that must not reach the test's `claude`. */
export const leaked = (name: string) =>
  name === 'CLAUDE_CONFIG_DIR' || name === 'CLAUDE_EFFORT' || name === 'CLAUDE_PID' || name === 'AI_AGENT' || name.startsWith('npm_');

/**
 * Whether a Claude supervisor runs, from the result of `claude daemon status`: exit 1 with "not
 * running", or exit 0 with its `pid:`. Throws with the output on anything else.
 */
export function supervisorRuns(result: ProcessResult): boolean {
  const output = result.stdout + result.stderr;
  if (result.code === 1 && /^\s*(pid:\s*)?not running\b/m.test(output)) return false;
  if (result.code === 0 && /^\s*pid:\s*\d+/m.test(output)) return true;
  throw new Error(`unrecognized \`claude daemon status\` (exit ${result.code}):\n${output}`);
}
