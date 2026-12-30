// The wire shapes of the model, event names, error codes and `MindalError`. Pure
// TypeScript without Node APIs, so the renderer can use these types too; `protocol.ts` re-exports
// everything here.
import type { TerminalTheme } from './terminal-theme';

// ---------------------------------------------------------------------------------------------
// Model shapes (as they appear on the wire and in events)

export type WorkspaceId = string;
export type SessionId = string;
export type SplitId = string;

/** A recent Claude Code session of a folder, as the context menu lists it. */
export interface ClaudeSessionRow {
  /** Claude's session id (a UUID, the name of its `.jsonl` file). */
  id: string;
  title: string;
  /** The session's activity time, ms since the epoch: the last in-file timestamp capped at the file's mtime (the mtime when there is none). Not the file's mtime. */
  mtime: number;
}

/** A row and the Mindal session that runs that Claude session now, or null. */
export interface ClaudeSessionOffer extends ClaudeSessionRow {
  open: SessionId | null;
}

/** A conversation found by the search in Claude conversations. */
export interface ClaudeSearchRow extends ClaudeSessionRow {
  /** The conversation's project folder as shown (`~` for the home folder); null when it is unknown. */
  folder: string | null;
  /** Whether that folder no longer exists. */
  deleted: boolean;
  /** Who said the text of the snippet. */
  who: 'user' | 'claude';
  /** One line of text around the found words. */
  snippet: string;
  /** The found words in `snippet`: sorted disjoint `[start, end)` offsets. */
  marks: [number, number][];
}

/** How far a search in Claude conversations is: the rows to show so far, not only the new ones. */
export interface ClaudeSearchUpdate {
  /** Conversations with all the words in one message first, each group newest first; at most 200. */
  rows: ClaudeSearchRow[];
  /** All the conversations found, also those past the 200 rows. */
  found: number;
  /** Conversations searched so far, of `total` (0 until they are listed). */
  read: number;
  total: number;
  /** Whether this is the search's last update. */
  done: boolean;
}

export const STATUS_STATES = ['working', 'blocked', 'done', 'error', 'idle'] as const;
export type StatusState = (typeof STATUS_STATES)[number];

export interface SessionStatus {
  state: StatusState;
  msg: string | null;
  /** Unix time in seconds of the last change. */
  at: number;
}

export interface Workspace {
  id: WorkspaceId;
  name: string;
  cwd: string;
  /** The sessions in display order: pre-order, each session followed by its descendants. */
  sessions: SessionId[];
  /** The workspace's splits; a session is in at most one. */
  splits: Split[];
}

/**
 * Sessions of one workspace shown side by side in the terminal area: 2 or more, left to right, and
 * their widths as fractions (each > 0, summing to 1). Its own order: moving sidebar rows never
 * reorders panes.
 */
export interface Split {
  id: SplitId;
  sessions: SessionId[];
  sizes: number[];
}

export type SessionMode = 'shell' | 'exec';
export type UserInput = 'locked' | 'unlocked';
export type SessionState = 'running' | 'exited';

export interface Session {
  id: SessionId;
  workspace: WorkspaceId;
  name: string;
  cwd: string;
  mode: SessionMode;
  exec: string | null;
  /**
   * The session's own shell (`session new --shell`, or that of the session a split was made of):
   * a value as `terminal.shell` takes it. Null when it follows the setting, and for exec sessions.
   */
  shell: string | null;
  owner: 'user' | SessionId;
  /**
   * The session it was started under (a live session of the same workspace), or null for a
   * top-level session. Separate from `owner`, which drives the input lock.
   */
  parent: SessionId | null;
  /** Whether the sidebar hides its descendants (saved). */
  folded: boolean;
  userInput: UserInput;
  state: SessionState;
  exitCode: number | null;
  title: string;
  status: SessionStatus;
  /** The session's bar (`session.setBar`): empty when it has none. Never saved. */
  bar: BarItem[];
  /** The split it is a pane of (`sp_…`), or null. Derived from its workspace's `splits`, never saved. */
  split: SplitId | null;
  /** Its 1-based place in that split, left to right, or null. Derived, never saved. */
  splitPlace: number | null;
  /**
   * The page shown over its terminal (`mindal view open`, a clicked path), or null. Live only:
   * never saved, gone when the session closes, not brought back by a reopen.
   */
  viewer: Viewer | null;
}

/**
 * What a viewer shows: a markdown file (rendered), an HTML file, any other text file (`text`: code,
 * config, a log, in the viewer's text page), an http(s) URL, a picture, sound or video whose path
 * was clicked in a terminal (`file`; `mindal view open` refuses those), or a diff given as text
 * (`view.diff`).
 */
export const VIEWER_KINDS = ['markdown', 'html', 'text', 'url', 'file', 'diff'] as const;
export type ViewerKind = (typeof VIEWER_KINDS)[number];

/**
 * A page shown over a session's terminal. `target` is the file's absolute path, the URL, or a
 * diff's title (its text is never part of the viewer). `js`: whether an HTML file page's own
 * scripts run (`--js`; always false for markdown and URLs).
 * `revision` grows when the page should be loaded again (its file changed, the same target was
 * opened again); a `text` viewer's grows only when it is opened again (its page follows the file
 * itself) and is loaded again only to go to a line or after a failed load; a `diff` viewer's with
 * every new diff, which its page takes itself. The random token of its URLs is never part of it.
 * `line` and `column` (1-based): the position it was opened at, by `--line` or a click on
 * `src/a.ts:42:7` in a terminal; null without one.
 */
export interface Viewer {
  kind: ViewerKind;
  target: string;
  js: boolean;
  revision: number;
  line: number | null;
  column: number | null;
}

/** The colours a bar item may name; the window maps them to its palette. */
export const BAR_COLORS = ['default', 'dim', 'green', 'yellow', 'red', 'blue'] as const;
export type BarColorName = (typeof BAR_COLORS)[number];
/** A bar item's colour: one of the names, or a hex colour `#rgb` / `#rrggbb` (stored lower-case). */
export type BarColor = BarColorName | `#${string}`;

/** Whether `value` is a hex colour `#rgb` / `#rrggbb`, in any case. */
export function isHexColor(value: unknown): value is `#${string}` {
  return typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
}

/** Whether `value` is a colour a bar item may have: a name, or `#rgb` / `#rrggbb` in any case. */
export function isBarColor(value: unknown): value is BarColor {
  return typeof value === 'string' && ((BAR_COLORS as readonly string[]).includes(value) || isHexColor(value));
}

/** What a time item shows besides `HH:MM`: the weekday when the time is not today, or never. */
export const BAR_TIME_DAYS = ['auto', 'never'] as const;
export type BarTimeDay = (typeof BAR_TIME_DAYS)[number];

/** How the window draws a meter: with `▰▱` characters (`text`, the default) or as a rounded bar (`graphic`). */
export const BAR_METER_STYLES = ['text', 'graphic'] as const;
export type BarMeterStyle = (typeof BAR_METER_STYLES)[number];

/**
 * The fields every drawn item may carry: `color`, `title` (the tooltip), and the times (Unix
 * seconds) between which it is shown: from `from` (missing: always before) until just before
 * `until` (missing: for ever), so the window can switch the line at a given time without a new
 * report.
 */
export interface BarItemStyle {
  color?: BarColor;
  title?: string;
  from?: number;
  until?: number;
}

/**
 * One item of a session's bar, the line the window draws under the selected session's terminal.
 * Items are drawn back to back on one line; only those shown at the time (`from ≤ now < until`).
 * - `text`: the text as it is, spaces kept.
 * - `meter`: a part 0–1 in `width` cells (1–20, default 6), drawn with `▰▱` (`style` `text`, the
 *   default) or as a rounded bar of the same length filled to the part (`graphic`); as text
 *   (`mindal bar show`) both are `▰▱`.
 * - `countdown`: the time left to `to` (Unix seconds) in whole minutes (`2h 15m`, `0m` under a
 *   minute), redrawn when the shown minute changes; `done` (default `—`) once it is reached. With
 *   `repeat` (seconds, 60 – one year) it never is: past `to` it counts to the next
 *   `to + k·repeat`.
 * - `time`: `at` (Unix seconds) as `HH:MM` in the window's local time, 24-hour, prefixed with the
 *   weekday (`Fri 18:40`) when `day` is `auto` (the default) and `at` is not today; `repeat` as
 *   for a countdown (past `at`, the next `at + k·repeat`).
 * - `separator`: `│` (dim).
 * - `spacer`: empty space that takes the line's free width; several spacers share it equally,
 *   and they shrink to nothing first when the line is too narrow. No other fields (like a
 *   separator). `mindal bar show` prints it as two spaces between items.
 */
export type BarItem =
  | ({ type: 'text'; text: string } & BarItemStyle)
  | ({ type: 'meter'; value: number; width?: number; style?: BarMeterStyle } & BarItemStyle)
  | ({ type: 'countdown'; to: number; done?: string; repeat?: number } & BarItemStyle)
  | ({ type: 'time'; at: number; day?: BarTimeDay; repeat?: number } & BarItemStyle)
  | { type: 'separator' }
  | { type: 'spacer' };

// ---------------------------------------------------------------------------------------------
// App settings (`<data folder>/settings.yaml`, see `src/core/settings.ts`)

/** The settings in use: the file's values, a setting's default where the file has none or a wrong one. */
export interface AppSettings {
  bar: {
    /** The session bar's height in CSS pixels (20–48). */
    height: number;
    /** The session bar's text size in CSS pixels (9–20). */
    'font-size': number;
    /** The colour of the session bar's text without a colour of its own: `#rgb` / `#rrggbb`, lower-case. */
    color: string;
  };
  restore: {
    /** Whether the commands saved when Mindal quit are typed into the new shells after a restart. */
    enabled: boolean;
    /** The programs whose command lines are saved (`claude`). */
    commands: string[];
  };
  notifications: {
    /** The statuses a session not looked at raises a system notification for. */
    statuses: ('blocked' | 'done')[];
    /** Whether a notification plays a sound. */
    sound: boolean;
  };
  terminal: {
    /** The terminal's font list (CSS `font-family`). */
    'font-family': string;
    /** The terminal's text size in CSS pixels (6–48). */
    'font-size': number;
    /** `dark`, `light` or the name of `<data folder>/themes/<name>.json`. */
    theme: string;
    /**
     * The shell of new sessions that follow the setting: `default`, a named choice (`pwsh`,
     * `powershell`, `cmd`, `git-bash`, `wsl`) or a shell's path or command line.
     */
    shell: string;
  };
}

/** The settings in use and the file's problems (each naming the file, the key and the value used). */
export interface SettingsState {
  values: AppSettings;
  errors: string[];
  /**
   * The colours `terminal.theme` names: a built-in theme, or its theme file's (`dark` when the
   * file is missing or invalid, with the problem in `errors`).
   */
  terminalTheme: TerminalTheme;
}

/** A problem of the settings and the setting it is about (null: the file as a whole). */
export interface SettingsProblem {
  key: string | null;
  text: string;
}

// ---------------------------------------------------------------------------------------------
// Events

export const EVENTS = [
  'workspace.created',
  'workspace.updated',
  'workspace.closed',
  'workspaces.reordered',
  'session.created',
  'session.updated',
  'session.exited',
  'session.closed',
  'session.status',
  'session.bar',
  'session.viewer',
  'settings.changed',
] as const;
export type EventName = (typeof EVENTS)[number];

/**
 * Events about a workspace carry the workspace, `workspaces.reordered` the full list of workspace
 * IDs in their new order, `settings.changed` the settings in use, all others the session (full
 * object after the change). (`workspaces.` does not match `workspace.`.)
 */
export type EventData<E extends EventName> = E extends `workspace.${string}`
  ? Workspace
  : E extends 'workspaces.reordered'
    ? { order: WorkspaceId[] }
    : E extends 'settings.changed'
      ? SettingsState
      : Session;

/** Longest `timeoutMs` a request accepts (Node's timers run anything longer after 1 ms). */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// ---------------------------------------------------------------------------------------------
// Errors

export const ERROR_CODES = ['invalid_params', 'not_found', 'ambiguous', 'timeout', 'exited', 'no_window', 'internal'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
}

/** An error with a protocol error code; thrown by the model and the core, sent as `{id, error}`. */
export class MindalError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MindalError';
  }

  toPayload(): ErrorPayload {
    return { code: this.code, message: this.message };
  }
}

/**
 * The `invalid_params` message for a session of another workspace given to a parameter: the
 * Model builds it with the parameter's name (`splitOf`), the CLI matches it and builds its own
 * with the option's name (`--split-of`).
 */
export function foreignSessionMessage(param: string, ref: string): string {
  return `${param} names a session of another workspace: ${ref}`;
}

// ---------------------------------------------------------------------------------------------
// Split widths (the Model, persistence and the window share these rules)

/** Equal widths for `count` panes. */
export function equalSizes(count: number): number[] {
  return Array.from({ length: count }, () => 1 / count);
}

/**
 * `sizes` as fractions summing to 1, or null when they are not all finite numbers above 0 (also
 * when one would round down to 0). Callers fall back to `equalSizes`.
 */
export function normalizeSizes(sizes: readonly unknown[]): number[] | null {
  if (sizes.length === 0 || !sizes.every((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0)) return null;
  const max = Math.max(...sizes);
  const scaled = sizes.map((x) => x / max);
  const sum = scaled.reduce((a, b) => a + b, 0);
  const result = scaled.map((x) => x / sum);
  return result.every((x) => Number.isFinite(x) && x > 0) ? result : null;
}

/** Any thrown value as an error payload; unknown errors become `internal`. */
export function toErrorPayload(err: unknown): ErrorPayload {
  if (err instanceof MindalError) return err.toPayload();
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'internal', message };
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/** An event and its data; a union over the event names, so checking `event` narrows `data`. */
export type EventMessage<E extends EventName = EventName> = { [K in E]: { event: K; data: EventData<K> } }[E];
