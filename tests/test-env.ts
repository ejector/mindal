// Environment sanitizer shared by every test that starts a process (E2E app launches,
// integration child processes): no variables leaked from a parent Mindal, Claude Code or
// Electron dev server. See AGENTS.md "Test isolation rules".

/** Whether a variable from the test runner's environment must not reach a process a test starts. */
export function isLeakedVariable(key: string): boolean {
  return (
    key === 'ELECTRON_RUN_AS_NODE' ||
    key === 'ELECTRON_RENDERER_URL' ||
    key === 'CLAUDECODE' ||
    key.startsWith('CLAUDE_CODE_') ||
    key.startsWith('MINDAL_')
  );
}

/** A copy of `process.env` without leaked variables. */
export function sanitizedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || isLeakedVariable(key)) continue;
    env[key] = value;
  }
  return env;
}
