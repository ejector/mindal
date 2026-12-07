// `mindal setup claude`: installs the Mindal skill and the status hooks into the Claude Code
// config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`).
// - `skills/mindal/SKILL.md` tells the agent to load its instructions with `mindal skill show`.
// - `settings.json` gets one hook per event that sets the session's status through the `mindal`
//   shim. Everything else in the file is kept; Mindal's entries are recognized by the exact shape
//   of the command it writes (`…/mindal' status set "$MINDAL_SESSION_ID" <state> --hook; } …`),
//   so a second run changes nothing, an entry for another shim path is replaced, and the user's
//   own `mindal status set` hooks (without `--hook`) are left alone. The file is written
//   atomically (through a symlink to its target), and the original is copied once to
//   `settings.json.mindal-backup`.
// Hook mapping, verified against Claude Code 2.1.337 and its hooks reference
// (https://code.claude.com/docs/en/hooks):
//   UserPromptSubmit, PostToolUse → working; Notification (matcher permission_prompt) and
//   PermissionRequest → blocked; Stop → done; SessionEnd → idle.
// `idle_prompt` notifications are left out: they fire ~60 s after Stop and would turn every
// `done` into `blocked`. The hooks are synchronous (an async hook could deliver `working` after
// `done`), and each is silent and always exits 0: a UserPromptSubmit hook's stdout is added to
// Claude's context, and exit 2 would block the prompt or keep Claude from stopping. The hooks fire
// in every Claude Code session on the machine; outside Mindal `MINDAL_SESSION_ID` is empty and
// they do nothing.
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { atomicWrite } from '../core/atomic-write';
import { isObject } from '../core/protocol';
import { shQuote } from '../core/shell';
import type { EnvVars } from '../core/shell-env';
import { dataDirFrom } from './client';

export type HookState = 'working' | 'blocked' | 'done' | 'idle';

export interface HookSpec {
  event: string;
  matcher?: string;
  state: HookState;
}

/** The hooks `setup claude` installs (see the mapping above). */
export const HOOKS: readonly HookSpec[] = [
  { event: 'UserPromptSubmit', state: 'working' },
  { event: 'PostToolUse', state: 'working' },
  { event: 'Notification', matcher: 'permission_prompt', state: 'blocked' },
  { event: 'PermissionRequest', state: 'blocked' },
  { event: 'Stop', state: 'done' },
  { event: 'SessionEnd', state: 'idle' },
];

/** Seconds Claude Code waits for a hook (its default is 600); `status set` takes well under one. */
export const HOOK_TIMEOUT_SECONDS = 10;

/**
 * How Mindal recognizes its own hook commands: the end of what `hookCommand` writes, for any shim
 * path and state. A user's own `mindal status set "$MINDAL_SESSION_ID" …` hook does not match.
 */
const MINDAL_HOOK = /\/mindal' status set "\$MINDAL_SESSION_ID" [a-z]+ --hook; \} >\/dev\/null 2>&1; exit 0$/;

const SKILL_NAME = 'mindal';
const BACKUP_SUFFIX = '.mindal-backup';

/**
 * The hook command for `state`: silent, always exit 0, and a no-op outside a Mindal session.
 * `--hook` makes `status set` ignore a `claude` started by another Claude Code in the session.
 */
export function hookCommand(shim: string, state: HookState): string {
  return `{ [ -z "$MINDAL_SESSION_ID" ] || ${shQuote(shim)} status set "$MINDAL_SESSION_ID" ${state} --hook; } >/dev/null 2>&1; exit 0`;
}

/** Whether a hook handler is one of Mindal's. */
export function isMindalHandler(handler: unknown): boolean {
  return isObject(handler) && typeof handler.command === 'string' && MINDAL_HOOK.test(handler.command);
}

/**
 * The `SKILL.md` text. Claude Code's `!`command`` injection would run `mindal skill show` when the
 * skill loads, but a command that fails (outside a Mindal session) or is not allowed by the
 * permission rules aborts the whole skill, so the skill tells the agent to run it instead; both
 * forms of that command (inside a session and by the shim's path) are pre-approved.
 */
export function skillFile(shim: string): string {
  const showOutside = `${shQuote(shim)} skill show`;
  return [
    '---',
    `name: ${SKILL_NAME}`,
    'description: Drive Mindal, the terminal for agents, through the `mindal` CLI - create workspaces and sessions, start other Claude Code agents in them, type into sessions, press keys, read their output and wait for their statuses (working, blocked, done). Use when running inside a Mindal session (MINDAL_SESSION_ID is set) and the task needs another terminal session or another agent, or when the user mentions Mindal or mindal.',
    'allowed-tools:',
    '  - Bash(mindal skill show)',
    `  - ${JSON.stringify(`Bash(${showOutside})`)}`,
    '---',
    '',
    '# Mindal',
    '',
    'Load the instructions first: run `mindal skill show` and follow its output.',
    '',
    `Inside a Mindal session \`mindal\` is on PATH. Outside one, run \`${showOutside}\` instead;`,
    `the CLI is \`${shim}\`, and the commands only work while the Mindal app is running.`,
    '',
  ].join('\n');
}

export interface SetupClaudeOptions {
  env?: EnvVars;
  cwd?: string;
  platform?: NodeJS.Platform;
}

export interface SetupClaudeResult {
  installed: true;
  /** Whether anything was written. */
  changed: boolean;
  configDir: string;
  /** The `mindal` shim the hooks call. */
  shim: string;
  skill: { path: string; changed: boolean };
  settings: { path: string; changed: boolean; backup: string | null };
  message: string;
}

/** The Claude Code config folder: `CLAUDE_CONFIG_DIR` (resolved against `cwd`) or `~/.claude`. */
export function claudeConfigDir(env: EnvVars = process.env, cwd = process.cwd()): string {
  if (env.CLAUDE_CONFIG_DIR) return resolve(cwd, env.CLAUDE_CONFIG_DIR);
  return join(env.HOME || homedir(), '.claude');
}

/** The shim the hooks call: `$MINDAL_BIN/mindal` in a session, else `<dataDir>/bin/mindal`. */
export function shimPath(env: EnvVars = process.env, cwd = process.cwd(), platform: NodeJS.Platform = process.platform): string {
  const { join } = platform === 'win32' ? win32 : posix;
  const path = env.MINDAL_BIN ? join(env.MINDAL_BIN, 'mindal') : join(dataDirFrom(env, cwd), 'bin', 'mindal');
  // Claude Code runs hook commands with Git Bash on Windows, which takes forward slashes (unverified).
  return platform === 'win32' ? path.replace(/\\/g, '/') : path;
}

/** A settings file that cannot be merged safely; nothing is written. */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

/**
 * `settings` with Mindal's hooks merged in: existing Mindal handlers that are not wanted (another
 * shim path, a duplicate) are removed, missing ones are added as new matcher groups, everything
 * else stays as it was. Returns a new object; throws `SettingsError` for a shape it cannot merge.
 */
export function mergeHooks(settings: Record<string, unknown>, shim: string): Record<string, unknown> {
  const hooks = settings.hooks ?? {};
  if (!isObject(hooks)) throw new SettingsError('"hooks" in settings.json is not an object');
  const merged: Record<string, unknown> = { ...hooks };

  for (const event of new Set(HOOKS.map((h) => h.event))) {
    const wanted = HOOKS.filter((h) => h.event === event).map((h) => ({ matcher: h.matcher, command: hookCommand(shim, h.state) }));
    const groups = merged[event] ?? [];
    if (!Array.isArray(groups)) throw new SettingsError(`"hooks.${event}" in settings.json is not a list`);
    const found = new Set<string>();
    const kept: unknown[] = [];
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const matcher = typeof group.matcher === 'string' && group.matcher !== '' ? group.matcher : undefined;
      const handlers = group.hooks.filter((handler) => {
        if (!isMindalHandler(handler)) return true;
        const command = (handler as { command: string }).command;
        const want = wanted.find((w) => w.matcher === matcher && w.command === command);
        const key = `${matcher ?? ''}\n${command}`;
        if (!want || found.has(key)) return false;
        found.add(key);
        return true;
      });
      if (handlers.length === group.hooks.length) kept.push(group);
      else if (handlers.length > 0) kept.push({ ...group, hooks: handlers });
    }
    for (const want of wanted) {
      if (found.has(`${want.matcher ?? ''}\n${want.command}`)) continue;
      const handler = { type: 'command', command: want.command, timeout: HOOK_TIMEOUT_SECONDS };
      kept.push(want.matcher === undefined ? { hooks: [handler] } : { matcher: want.matcher, hooks: [handler] });
    }
    merged[event] = kept;
  }
  return { ...settings, hooks: merged };
}

/**
 * The file to write for `path`: the end of its symlink chain when it is a symlink (whether or not
 * that target exists), else `path` itself.
 */
function writeTarget(path: string): string {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    let link: string;
    try {
      if (!lstatSync(current).isSymbolicLink()) return current;
      link = readlinkSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return current;
      throw error;
    }
    current = resolve(dirname(current), link);
  }
  throw new SettingsError(`${path}: too many levels of symbolic links`);
}

function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Installs the skill and the hooks; idempotent. Throws `SettingsError` for an unreadable settings file. */
export async function setupClaude(options: SetupClaudeOptions = {}): Promise<SetupClaudeResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const configDir = claudeConfigDir(env, cwd);
  const shim = shimPath(env, cwd, options.platform);

  // Settings first: a file that cannot be merged must stop the setup before anything is written.
  const settingsPath = join(configDir, 'settings.json');
  const original = readIfExists(settingsPath);
  let settings: unknown = {};
  if (original !== null && original.trim() !== '') {
    try {
      settings = JSON.parse(original);
    } catch (error) {
      throw new SettingsError(`${settingsPath} is not valid JSON (${(error as Error).message}); nothing was changed`);
    }
  }
  if (!isObject(settings)) throw new SettingsError(`${settingsPath} does not hold a JSON object; nothing was changed`);
  let merged: Record<string, unknown>;
  try {
    merged = mergeHooks(settings, shim);
  } catch (error) {
    if (error instanceof SettingsError) throw new SettingsError(`${error.message} (${settingsPath}); nothing was changed`);
    throw error;
  }
  const settingsChanged = JSON.stringify(merged) !== JSON.stringify(settings);

  const skillPath = join(configDir, 'skills', SKILL_NAME, 'SKILL.md');
  const skillText = skillFile(shim);
  const skillChanged = readIfExists(skillPath) !== skillText;
  if (skillChanged) {
    mkdirSync(dirname(skillPath), { recursive: true });
    atomicWrite(skillPath, skillText, 0o644);
  }

  let backup: string | null = null;
  if (settingsChanged) {
    // A symlinked settings.json (a dotfiles repo) is written at its target and stays a symlink,
    // also when the target does not exist yet.
    const target = writeTarget(settingsPath);
    const backupPath = `${settingsPath}${BACKUP_SUFFIX}`;
    if (original !== null) {
      try {
        // EXCL: never over an existing backup, nor through a symlink at the backup path.
        copyFileSync(target, backupPath, constants.COPYFILE_EXCL);
        backup = backupPath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; // backed up before
      }
    }
    const mode = original !== null ? statSync(target).mode & 0o777 : 0o600;
    mkdirSync(dirname(target), { recursive: true });
    atomicWrite(target, `${JSON.stringify(merged, null, 2)}\n`, mode);
  }

  const changed = skillChanged || settingsChanged;
  const lines = changed
    ? [
        `Installed Mindal into Claude Code (${configDir}):`,
        `  skill: ${skillPath}${skillChanged ? '' : ' (unchanged)'}`,
        `  hooks: ${settingsPath}${settingsChanged ? '' : ' (unchanged)'}`,
        ...(backup ? [`  the previous settings were copied to ${backup}`] : []),
        'Claude Code sessions started from now on report their status to Mindal.',
      ]
    : [`Mindal is already set up in Claude Code (${configDir}); nothing was changed.`];
  if (!existsSync(shim)) lines.push(`Note: ${shim} does not exist yet; Mindal writes it when it starts.`);
  return {
    installed: true,
    changed,
    configDir,
    shim,
    skill: { path: skillPath, changed: skillChanged },
    settings: { path: settingsPath, changed: settingsChanged, backup },
    message: lines.join('\n'),
  };
}
