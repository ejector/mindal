// The folders that the environment names: Mindal's data folder and Claude Code's config folder.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { EnvVars } from './shell-env';

/** The app's name: Electron's default `userData` is `<appData>/<name>`. */
const APP_NAME = 'mindal';

/**
 * The app's default data folder without Electron: Electron's `appData` per OS plus the app name
 * (macOS `~/Library/Application Support`, Windows `%APPDATA%`, Linux `$XDG_CONFIG_HOME` or
 * `~/.config`).
 */
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: EnvVars = process.env, home = homedir()): string {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), APP_NAME);
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), APP_NAME);
}

/** The data folder the CLI talks to: `MINDAL_DATA_DIR` (resolved against `cwd`) or the default. */
export function dataDirFrom(env: EnvVars = process.env, cwd = process.cwd()): string {
  return env.MINDAL_DATA_DIR ? resolve(cwd, env.MINDAL_DATA_DIR) : defaultDataDir(process.platform, env);
}

/**
 * The home folder Claude Code uses, by `os.homedir()`'s rule: `USERPROFILE` on Windows, `HOME`
 * elsewhere, else this process's home.
 */
export function claudeHome(env: EnvVars = process.env, platform: NodeJS.Platform = process.platform): string {
  return (platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
}

/**
 * The Claude Code config folder: `CLAUDE_CONFIG_DIR` (resolved against `cwd`, default the
 * process's folder, read only then) or `<home>/.claude`.
 */
export function claudeConfigDir(env: EnvVars = process.env, cwd?: string, platform: NodeJS.Platform = process.platform): string {
  if (env.CLAUDE_CONFIG_DIR) return resolve(cwd ?? process.cwd(), env.CLAUDE_CONFIG_DIR);
  return join(claudeHome(env, platform), '.claude');
}
