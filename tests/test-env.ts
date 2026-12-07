// Environment sanitizer shared by every test that starts a process (E2E app launches,
// integration child processes): no variables leaked from a parent Mindal, Claude Code or
// Electron dev server. See AGENTS.md "Test isolation rules".
import { sanitizeEnv } from '../src/core/shell-env';

/** A copy of `process.env` without leaked variables (the same ones sessions never get). */
export function sanitizedEnv(): Record<string, string> {
  return sanitizeEnv(process.env);
}
