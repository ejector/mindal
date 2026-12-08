// Environment sanitizer shared by every test that starts a process (E2E app launches,
// integration child processes): no variables leaked from a parent Mindal, Claude Code or
// Electron dev server. See AGENTS.md "Test isolation rules".
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeEnv } from '../src/core/shell-env';

/** A copy of `process.env` without leaked variables (the same ones sessions never get). */
export function sanitizedEnv(): Record<string, string> {
  return sanitizeEnv(process.env);
}

/**
 * The environment of a Claude Code hook or status line command (`mindal bar report`,
 * `status set --hook`) in a test: `sanitizedEnv()` with `CLAUDE_CONFIG_DIR` = `<tempRoot>/claude`
 * (holding `claudeJson` as its `.claude.json` when given), `HOME` and `USERPROFILE` =
 * `<tempRoot>/home`, no API key or token (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` empty), no
 * `CLAUDE_CODE_USE_*` (`sanitizedEnv()` drops `CLAUDE_CODE_*`), no shell startup files, and
 * `MINDAL_APP_PID` = this test's PID (the nested-claude walk stops here). `extra` is added last,
 * so a test about the API key sets it there. The developer's real Claude setup is never read.
 */
export function claudeEnv(tempRoot: string, extra: Record<string, string> = {}, claudeJson?: unknown): Record<string, string> {
  const configDir = join(tempRoot, 'claude');
  const home = join(tempRoot, 'home');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (claudeJson !== undefined) writeFileSync(join(configDir, '.claude.json'), JSON.stringify(claudeJson));
  const env: Record<string, string> = {
    ...sanitizedEnv(),
    CLAUDE_CONFIG_DIR: configDir,
    HOME: home,
    USERPROFILE: home,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    MINDAL_APP_PID: String(process.pid),
  };
  delete env.ZDOTDIR;
  delete env.BASH_ENV;
  delete env.ENV;
  return { ...env, ...extra };
}
