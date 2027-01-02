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
// - `settings.json` also gets a `statusLine` (`mindal bar report` when `MINDAL_SESSION_ID` is set,
//   prints nothing): Claude Code runs it after each answer with the status line JSON, and it draws
//   the plan, limits or cost in the session bar. A status line of the user's own is kept (Claude
//   Code has one status line command), and the message gives a command that runs both; Mindal's
//   is recognized by its command (also the older ones without the guard and PR #1's
//   `usage report`) and rewritten for another shim path.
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

/** A shim path as `shQuote` quotes it, for any path ending in `/mindal`. */
const QUOTED_SHIM = String.raw`'(?:[^']|'\\'')*\/mindal'`;

/**
 * How Mindal recognizes its own status line command: the whole command, as `statusLineCommand`
 * writes it, for any shim path; also the older whole commands without the `MINDAL_SESSION_ID`
 * guard (`bar report`, and PR #1's `usage report`), which are rewritten to the current command. A
 * command of the user's own that only ends like Mindal's does not match.
 */
const MINDAL_STATUS_LINE = new RegExp(
  String.raw`^(?:\{ \[ -z "\$MINDAL_SESSION_ID" \] \|\| ${QUOTED_SHIM} bar report; \}|${QUOTED_SHIM} (?:bar|usage) report) >\/dev\/null 2>&1; exit 0$`,
);

/**
 * The recipe `feedingStatusLineCommand` gives, for any shim path: the user's own command is group 1.
 */
const FEEDING_RECIPE = new RegExp(
  String.raw`^input=\$\(cat\); \{ \[ -z "\$MINDAL_SESSION_ID" \] \|\| printf '%s' "\$input" \| ${QUOTED_SHIM} bar report; \} >\/dev\/null 2>&1; printf '%s' "\$input" \| \{ ([\s\S]*)\n\}$`,
);

/**
 * The status line command: feeds the session bar, prints nothing (the status line stays empty),
 * always exits 0. Outside a Mindal session it starts nothing, like `hookCommand`: Claude Code runs
 * the status line after every message, in every session on the machine.
 */
export function statusLineCommand(shim: string): string {
  return `{ [ -z "$MINDAL_SESSION_ID" ] || ${shQuote(shim)} bar report; } >/dev/null 2>&1; exit 0`;
}

/**
 * A status line command that feeds the session bar and keeps the output of the user's own
 * `command`: both get the status line JSON (read once), `bar report` only inside a Mindal session,
 * so the user's line does not wait for the CLI elsewhere; the braces give a command with `;` or
 * `&&` the JSON whole. The command ends with a newline before `}`, so one ending in a `#` comment,
 * `&` or `;` still parses; its trailing spaces are dropped.
 */
export function feedingStatusLineCommand(shim: string, command: string): string {
  const own = command.replace(/\s+$/, '');
  return `input=$(cat); { [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | ${shQuote(shim)} bar report; } >/dev/null 2>&1; printf '%s' "$input" | { ${own}\n}`;
}

/** Whether a status line command of the user's own already feeds the session bar of this shim. */
function feedsBar(command: string, shim: string): boolean {
  return command.includes(`${shQuote(shim)} bar report`);
}

/** Whether a `statusLine` setting is Mindal's. */
export function isMindalStatusLine(value: unknown): boolean {
  return isObject(value) && typeof value.command === 'string' && MINDAL_STATUS_LINE.test(value.command);
}

/** What `setup claude` did with the status line: installed (or already there), or kept the user's own. */
export type StatusLineOutcome = 'installed' | 'kept';

/**
 * `settings` with Mindal's status line: added when there is none, rewritten when Mindal's names
 * another shim, left alone when it is the user's own. Returns a new object.
 */
export function mergeStatusLine(settings: Record<string, unknown>, shim: string): { settings: Record<string, unknown>; outcome: StatusLineOutcome } {
  const current = settings.statusLine;
  if (current !== undefined && current !== null && !isMindalStatusLine(current)) return { settings, outcome: 'kept' };
  const command = statusLineCommand(shim);
  if (isObject(current) && current.command === command) return { settings, outcome: 'installed' };
  const base = isObject(current) ? current : {};
  return { settings: { ...settings, statusLine: { ...base, type: 'command', command } }, outcome: 'installed' };
}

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
 * forms of that command (inside a session and by the shim's path) are pre-approved, and so is
 * `status set` in both forms: the skill asks for a status message at each step, which must not
 * raise a permission prompt (that would mark the session `blocked`).
 */
export function skillFile(shim: string): string {
  const showOutside = `${shQuote(shim)} skill show`;
  const statusOutside = `${shQuote(shim)} status set`;
  return [
    '---',
    `name: ${SKILL_NAME}`,
    'description: Drive Mindal, the terminal for agents, through the `mindal` CLI - create workspaces and sessions, start other Claude Code (or Codex) agents in them, type into sessions, press keys, read their output and wait for their statuses (working, blocked, done), open sessions side by side in a split, show the user a markdown file, an HTML report, a plan, code, a log or a dev server\'s page over the session\'s terminal (`mindal view open`), show the changes made as a diff (`mindal view diff`), and change the session bar (the line under the terminal with the Claude plan, limits or cost). Use when running inside a Mindal session (MINDAL_SESSION_ID is set) and the task needs another terminal session or another agent, or the user should see a report, a plan, the changes made, a diff, code or a page, or when the user asks to change the session bar or mentions Mindal or mindal.',
    'allowed-tools:',
    '  - Bash(mindal skill show)',
    `  - ${JSON.stringify(`Bash(${showOutside})`)}`,
    '  - Bash(mindal status set:*)',
    `  - ${JSON.stringify(`Bash(${statusOutside}:*)`)}`,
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
  /** `kept`: the user's own status line stays. */
  statusLine: StatusLineOutcome;
  message: string;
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
export function writeTarget(path: string): string {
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

/** A file's text, or null when it does not exist. */
export function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The note about a status line of the user's own: it was kept; unless it already runs this shim's
 * `bar report`, the command to paste as its `command` so that it feeds the session bar too. A
 * recipe pasted for another shim (a moved data folder) is given again with this shim around the
 * same own command.
 */
function keptStatusLineNote(statusLine: unknown, shim: string): string[] {
  const command = isObject(statusLine) && typeof statusLine.command === 'string' && statusLine.command.trim() !== '' ? statusLine.command : null;
  if (command !== null && feedsBar(command, shim)) return ['Note: settings.json has a status line of its own, which was kept; it feeds the session bar.'];
  const own = command === null ? '<your status line command>' : (FEEDING_RECIPE.exec(command)?.[1] ?? command);
  return [
    'Note: settings.json has a status line of its own, which was kept, so the session bar stays empty.',
    'To keep its output and feed the session bar too, make this its "command" (JSON-encoded, as settings.json holds it):',
    `  "command": ${JSON.stringify(feedingStatusLineCommand(shim, own))}`,
  ];
}

/** Installs the skill and the hooks; idempotent. Throws `SettingsError` for an unreadable settings file. */
export async function setupClaude(options: SetupClaudeOptions = {}): Promise<SetupClaudeResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const configDir = claudeConfigDir(env, cwd, options.platform);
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
  let statusLine: StatusLineOutcome;
  try {
    ({ settings: merged, outcome: statusLine } = mergeStatusLine(mergeHooks(settings, shim), shim));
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
  const keptCommand = isObject(merged.statusLine) && typeof merged.statusLine.command === 'string' ? merged.statusLine.command : '';
  const reportsBar = statusLine !== 'kept' || feedsBar(keptCommand, shim);
  const lines = changed
    ? [
        `Installed Mindal into Claude Code (${configDir}):`,
        `  skill: ${skillPath}${skillChanged ? '' : ' (unchanged)'}`,
        `  hooks and status line: ${settingsPath}${settingsChanged ? '' : ' (unchanged)'}`,
        ...(backup ? [`  the previous settings were copied to ${backup}`] : []),
        reportsBar
          ? 'Claude Code sessions started from now on report their status and their session bar to Mindal.'
          : 'Claude Code sessions started from now on report their status to Mindal.',
      ]
    : [`Mindal is already set up in Claude Code (${configDir}); nothing was changed.`];
  if (statusLine === 'kept') lines.push(...keptStatusLineNote(merged.statusLine, shim));
  if (!existsSync(shim)) lines.push(`Note: ${shim} does not exist yet; Mindal writes it when it starts.`);
  return {
    installed: true,
    changed,
    configDir,
    shim,
    skill: { path: skillPath, changed: skillChanged },
    settings: { path: settingsPath, changed: settingsChanged, backup },
    statusLine,
    message: lines.join('\n'),
  };
}
