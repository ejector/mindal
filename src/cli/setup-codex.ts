// `mindal setup codex`: installs Mindal's status hooks into OpenAI's Codex CLI, in its user hooks
// file `<codex home>/hooks.json` (`CODEX_HOME`, else `~/.codex`).
// Codex facts this relies on, verified against codex-cli 0.177.4 and its hooks documentation:
// - Hooks are stable and on by default. `hooks.json` has the shape of Claude Code's settings
//   hooks: `{"hooks": {"<Event>": [{"matcher"?: "…", "hooks": [{"type": "command", "command":
//   "…", "timeout": <seconds>}]}]}}`. Codex runs a command through a POSIX shell, as a child of
//   the `codex` process with its environment (so `MINDAL_SESSION_ID` of the session), with the
//   hook's JSON on stdin (`session_id`, `transcript_path`, `cwd`, `hook_event_name`, …).
// - Events and the mapping: UserPromptSubmit, PreToolUse, PostToolUse → working;
//   PermissionRequest → blocked; Stop → done; Interrupt (Esc in a turn; no Stop follows it) →
//   idle, with a 3 s timeout (Codex's maximum for it); SessionEnd → idle. No SessionStart: its
//   `compact` source fires in the middle of a turn, and a session starts idle anyway.
// - A hook's stdout is added to the context or is invalid, and exit 2 blocks: the command is
//   `setup claude`'s (`hookCommand`), silent and always exit 0, a no-op outside a Mindal session.
// - Codex runs a new or changed hook only after the user trusts it (`/hooks` in Codex: "N hooks
//   need review before they can run"). It keeps the trust in `config.toml` keyed by the hook's
//   file, event, group index and handler index, with a hash of the hook. So Mindal's handlers
//   (duplicates too) are rewritten in place (another shim path or state), a missing one is
//   appended at the end of its event, and nothing moves; Mindal never writes the trust itself.
// - `notify` (one program for the whole config, only at the end of a turn) is not used, and
//   `config.toml` is never written (Codex rewrites it itself): it is read only to note inline
//   hooks (`[[hooks.<Event>]]`, a `[hooks]` table's event keys, `hooks.<Event> = …`,
//   `hooks = { <Event> = … }`), which make Codex warn that it loads hooks from both files.
// - Hooks that Codex runs in its shared background app-server run outside Mindal's process tree,
//   where `status set --hook` reports nothing.
// Everything else in `hooks.json` is kept; the file is written atomically (through a symlink to
// its target), and the original is copied once to `hooks.json.mindal-backup`.
import { constants, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWrite } from '../core/atomic-write';
import { claudeHome } from '../core/config-dirs';
import { isObject } from '../core/protocol';
import type { EnvVars } from '../core/shell-env';
import { type HookState, hookCommand, isMindalHandler, readIfExists, SettingsError, shimPath, writeTarget } from './setup-claude';

export interface CodexHookSpec {
  event: string;
  state: HookState;
  /** Seconds Codex waits for the hook. */
  timeout: number;
}

/** The hooks `setup codex` installs, one per event (see the mapping above). */
export const CODEX_HOOKS: readonly CodexHookSpec[] = [
  { event: 'UserPromptSubmit', state: 'working', timeout: 10 },
  { event: 'PreToolUse', state: 'working', timeout: 10 },
  { event: 'PostToolUse', state: 'working', timeout: 10 },
  { event: 'PermissionRequest', state: 'blocked', timeout: 10 },
  { event: 'Stop', state: 'done', timeout: 10 },
  { event: 'Interrupt', state: 'idle', timeout: 3 },
  { event: 'SessionEnd', state: 'idle', timeout: 10 },
];

const BACKUP_SUFFIX = '.mindal-backup';

/**
 * A Codex hook event name (CamelCase: `Stop`, `PreToolUse`), bare or quoted. Codex's trust
 * (`state`) and other lowercase keys (`enabled`) are no events.
 */
const EVENT = String.raw`(?:"([A-Z][A-Za-z]*)"|([A-Z][A-Za-z]*))`;
const ARRAY_TABLE = new RegExp(String.raw`^\[\[\s*hooks\s*\.\s*${EVENT}`);
const HOOKS_TABLE = /^\[\s*hooks\s*\]/;
const TABLE_KEY = new RegExp(String.raw`^${EVENT}\s*[.=]`);
const DOTTED_KEY = new RegExp(String.raw`^hooks\s*\.\s*${EVENT}\s*[.=]`);
/** A top-level `hooks = { Stop = […] }`: an event key inside the inline table. */
const INLINE_TABLE = new RegExp(String.raw`^hooks\s*=\s*\{(?:.*[{,])?\s*${EVENT}\s*[.=]`);

/**
 * Whether `config.toml` has hooks of its own: `[[hooks.Stop]]`, an event key in a `[hooks]`
 * table, a top-level `hooks.Stop = …`, or a top-level inline table `hooks = { Stop = … }`, with
 * bare or quoted event names. Only Codex's event names (CamelCase) count: Codex's trust
 * (`[hooks.state]`, `[hooks.state."…"]`, `state` in `[hooks]`) and other lowercase keys do not.
 * A line scan, not a TOML parser.
 */
export function hasInlineHooks(toml: string): boolean {
  let table: 'top' | 'hooks' | 'other' = 'top';
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (ARRAY_TABLE.test(line)) return true;
      table = HOOKS_TABLE.test(line) ? 'hooks' : 'other';
    } else if (table === 'hooks' ? TABLE_KEY.test(line) : table === 'top' && (DOTTED_KEY.test(line) || INLINE_TABLE.test(line))) {
      return true;
    }
  }
  return false;
}

/**
 * Codex's home folder: `CODEX_HOME` (resolved against `cwd`, default the process's folder, read
 * only then) or `<home>/.codex`, the home found as `setup claude` finds it.
 */
export function codexHome(env: EnvVars = process.env, cwd?: string, platform: NodeJS.Platform = process.platform): string {
  if (env.CODEX_HOME) return resolve(cwd ?? process.cwd(), env.CODEX_HOME);
  return join(claudeHome(env, platform), '.codex');
}

/** What `mergeCodexHooks` did. */
export interface CodexMerge {
  file: Record<string, unknown>;
  /** Mindal handlers added or rewritten: Codex asks to trust these again. */
  review: number;
}

/**
 * `file` (the parsed `hooks.json`) with Mindal's hooks merged in. Per event: every Mindal handler
 * (the first and any duplicates alike) is rewritten in place when it differs (same group, same
 * index), so no group or handler moves; when the event has none, one is appended as a group
 * without a matcher at the end of the event's list. Everything else stays where it was. Returns
 * a new object; throws `SettingsError` for a shape it cannot merge.
 */
export function mergeCodexHooks(file: Record<string, unknown>, shim: string): CodexMerge {
  const hooks = file.hooks ?? {};
  if (!isObject(hooks)) throw new SettingsError('"hooks" in hooks.json is not an object');
  const merged: Record<string, unknown> = { ...hooks };
  let review = 0;

  for (const spec of CODEX_HOOKS) {
    const groups = merged[spec.event] ?? [];
    if (!Array.isArray(groups)) throw new SettingsError(`"hooks.${spec.event}" in hooks.json is not a list`);
    const command = hookCommand(shim, spec.state);
    let found = false;
    const kept = groups.map((group: unknown) => {
      if (!isObject(group) || !Array.isArray(group.hooks)) return group;
      let touched = false;
      const handlers = group.hooks.map((handler: unknown) => {
        if (!isMindalHandler(handler)) return handler;
        found = true;
        const current = handler as Record<string, unknown>;
        if (current.type === 'command' && current.command === command && current.timeout === spec.timeout) return handler;
        touched = true;
        review++;
        return { ...current, type: 'command', command, timeout: spec.timeout };
      });
      return touched ? { ...group, hooks: handlers } : group;
    });
    if (!found) {
      kept.push({ hooks: [{ type: 'command', command, timeout: spec.timeout }] });
      review++;
    }
    merged[spec.event] = kept;
  }
  return { file: { ...file, hooks: merged }, review };
}

export interface SetupCodexOptions {
  env?: EnvVars;
  cwd?: string;
  platform?: NodeJS.Platform;
}

export interface SetupCodexResult {
  installed: true;
  /** Whether anything was written. */
  changed: boolean;
  codexHome: string;
  /** The `mindal` shim the hooks call. */
  shim: string;
  hooks: { path: string; changed: boolean; backup: string | null };
  /** Whether `config.toml` has inline hook tables too (Codex warns about two hook files). */
  inlineHooks: boolean;
  message: string;
}

const UNTRUSTED_HINT = "If Codex sessions show no status, open /hooks in Codex and trust Mindal's hooks.";

/**
 * "7 hooks (they are among those Codex lists as needing review)", for `count` hooks. Codex's own
 * count covers every untrusted hook, the user's too, so the message does not quote its number.
 */
function trustCount(count: number): string {
  const one = count === 1;
  return `${count} hook${one ? ' (it is' : 's (they are'} among those Codex lists as needing review)`;
}

/** Installs the hooks into `hooks.json`; idempotent. Throws `SettingsError` for a file it cannot merge. */
export async function setupCodex(options: SetupCodexOptions = {}): Promise<SetupCodexResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const home = codexHome(env, cwd, platform);
  const shim = shimPath(env, cwd, platform);

  const hooksPath = join(home, 'hooks.json');
  const original = readIfExists(hooksPath);
  let file: unknown = {};
  if (original !== null && original.trim() !== '') {
    try {
      file = JSON.parse(original);
    } catch (error) {
      throw new SettingsError(`${hooksPath} is not valid JSON (${(error as Error).message}); nothing was changed`);
    }
  }
  if (!isObject(file)) throw new SettingsError(`${hooksPath} does not hold a JSON object; nothing was changed`);
  let merge: CodexMerge;
  try {
    merge = mergeCodexHooks(file, shim);
  } catch (error) {
    if (error instanceof SettingsError) throw new SettingsError(`${error.message} (${hooksPath}); nothing was changed`);
    throw error;
  }
  const changed = JSON.stringify(merge.file) !== JSON.stringify(file);

  let backup: string | null = null;
  if (changed) {
    // A symlinked hooks.json (a dotfiles repo) is written at its target and stays a symlink.
    const target = writeTarget(hooksPath);
    const backupPath = `${hooksPath}${BACKUP_SUFFIX}`;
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
    atomicWrite(target, `${JSON.stringify(merge.file, null, 2)}\n`, mode);
  }

  // config.toml is only read, for the note; Codex owns it.
  const configPath = join(home, 'config.toml');
  const inlineHooks = hasInlineHooks(readIfExists(configPath) ?? '');

  const count = merge.review;
  const lines = changed
    ? [
        `Installed Mindal's status hooks into Codex (${home}):`,
        `  hooks: ${hooksPath}`,
        ...(backup ? [`  the previous hooks were copied to ${backup}`] : []),
        ...(count > 0
          ? [
              'Codex runs new or changed hooks only after you trust them: start codex, open /hooks and',
              `trust Mindal's ${trustCount(count)}.`,
              'Then Codex sessions in Mindal report their status (working, blocked, done) to Mindal.',
            ]
          : [UNTRUSTED_HINT]),
      ]
    : [`Mindal's status hooks are already in Codex (${hooksPath}); nothing was changed.`, UNTRUSTED_HINT];
  if (inlineHooks) lines.push(`Note: ${configPath} has hooks of its own: Codex warns that it loads hooks from both files; that is harmless.`);
  if (!existsSync(shim)) lines.push(`Note: ${shim} does not exist yet; Mindal writes it when it starts.`);
  if (platform === 'win32') lines.push('Note: Codex hooks on Windows are not verified; the hooks use POSIX shell syntax.');
  return {
    installed: true,
    changed,
    codexHome: home,
    shim,
    hooks: { path: hooksPath, changed, backup },
    inlineHooks,
    message: lines.join('\n'),
  };
}
