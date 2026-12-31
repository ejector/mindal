// Environment sanitizer shared by every test that starts a process (E2E app launches,
// integration child processes): no variables leaked from a parent Mindal, Claude Code or
// Electron dev server. See AGENTS.md "Test isolation rules".
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeEnv } from '../src/core/shell-env';

/**
 * A copy of `process.env` without leaked variables (the same ones sessions never get), and
 * without the developer's Codex setup (`CODEX_HOME` and every other `CODEX_*`), so nothing a test
 * starts reads or writes the real `~/.codex` through it. A bash in it keeps no history file.
 */
export function sanitizedEnv(): Record<string, string> {
  const env = sanitizeEnv(process.env);
  for (const key of Object.keys(env)) if (key.startsWith('CODEX_')) delete env[key];
  return { ...env, HISTFILE: '' };
}

/**
 * The environment for whatever starts a shell: `sanitizedEnv()` with this home folder, which is made,
 * and none of the variables that lead a shell to the user's startup files and histories.
 */
export function homeEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  mkdirSync(home, { recursive: true });
  const env = { ...sanitizedEnv(), HOME: home };
  // `os.homedir()` reads this one on Windows.
  if (process.platform === 'win32') Object.assign(env, { USERPROFILE: home });
  for (const name of ['ZDOTDIR', 'BASH_ENV', 'ENV', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete (env as Record<string, string>)[name];
  return { ...env, ...extra };
}

/**
 * The environment of a Claude Code or Codex hook or status line command (`mindal bar report`,
 * `status set --hook`) in a test: `sanitizedEnv()` with `CLAUDE_CONFIG_DIR` = `<tempRoot>/claude`
 * (holding `claudeJson` as its `.claude.json` when given), `CODEX_HOME` = `<tempRoot>/codex`,
 * `HOME` and `USERPROFILE` = `<tempRoot>/home` (`homeEnv`), no API key or token (`ANTHROPIC_API_KEY`,
 * `ANTHROPIC_AUTH_TOKEN` empty), no `CLAUDE_CODE_USE_*` (`sanitizedEnv()` drops
 * `CLAUDE_CODE_*`), no shell startup files, and
 * `MINDAL_APP_PID` = this test's PID (the nested-agent walk stops here). `extra` is added last,
 * so a test about the API key sets it there. The developer's real Claude and Codex setups are
 * never read.
 */
export function claudeEnv(tempRoot: string, extra: Record<string, string> = {}, claudeJson?: unknown): Record<string, string> {
  const configDir = join(tempRoot, 'claude');
  const home = join(tempRoot, 'home');
  const codexHome = join(tempRoot, 'codex');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  if (claudeJson !== undefined) writeFileSync(join(configDir, '.claude.json'), JSON.stringify(claudeJson));
  return homeEnv(home, {
    CLAUDE_CONFIG_DIR: configDir,
    CODEX_HOME: codexHome,
    USERPROFILE: home,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    MINDAL_APP_PID: String(process.pid),
    ...extra,
  });
}
