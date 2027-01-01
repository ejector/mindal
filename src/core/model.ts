// Model: workspaces, sessions, operations, events and name resolution.
// The single source of truth shared by the window and the agent API. It holds state only:
// processes are the SessionHost's job, which follows the model's events (e.g. `session.closed`)
// and reports changes back (`setCwd`, `setTitle`, `setExited`).
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { isId, newId } from './ids';
import { splitShellWords } from './shell';
import { MAX_BAR_MEMO_BYTES, parseBarItems } from './bar';
import { isClaudeSessionId } from './claude-id';
import { defaultSettings } from './settings-table';
import { DARK_THEME } from './terminal-theme';
import {
  equalSizes,
  foreignSessionMessage,
  MindalError,
  normalizeSizes,
  STATUS_STATES,
  VIEWER_KINDS,
  type BarItem,
  type EventData,
  type EventMessage,
  type EventName,
  type Overlay,
  type Session,
  type SessionId,
  type SessionStatus,
  type SettingsState,
  type Split,
  type SplitId,
  type StatusState,
  type UserInput,
  type ViewerKind,
  type Workspace,
  type WorkspaceId,
} from './protocol';

export type Params = Record<string, unknown> | undefined;

/**
 * A command line kept for a restart (`restore.commands`): the line as typed and the folder it was
 * started in.
 */
export interface RestoreLine {
  line: string;
  cwd: string;
}

/** The line a close records for a reopen (`ModelOptions.reopenLine`) and the Claude id it resumes. */
export interface ReopenLine {
  line: RestoreLine;
  /** The Claude id the line's `--resume` names; null for a `claude attach` line. */
  claudeId: string | null;
}

/**
 * A session as it is saved: everything but its status, its bar (neither is persisted) and its
 * split fields (derived from its workspace's `splits`), with what a restart needs that is not in
 * the wire shape: the kept command line running in it and the Claude Code session id it last
 * reported (or its `claude` line named).
 */
export type SavedSession = Omit<Session, 'status' | 'bar' | 'split' | 'splitPlace' | 'viewer' | 'overlay'> & {
  restoreLine?: RestoreLine;
  claudeSession?: string;
};

/**
 * A session as a close left it (one of a `ClosedEntry`'s sessions): the session as it is saved
 * (with its restore line and Claude id), plus, for the entry's top session, where it stood among
 * its siblings when it closed (`prev` / `next`: the sibling before and after it, with the same
 * parent) and the children that moved up a level when it closed alone (`movedChildren`, in their
 * order). An entry's inner sessions (the helpers of a with-helpers close) have null, null and [].
 */
export type ClosedSession = SavedSession & {
  prev: SessionId | null;
  next: SessionId | null;
  movedChildren: SessionId[];
};

/** Where a close came from: the window, or the agent API / CLI. */
export type ClosedBy = 'window' | 'agent';

/**
 * One close in the list of recently closed sessions: the session, with the helpers closed with it
 * (`withHelpers`), in tree order (pre-order), the top session first. `at` in seconds.
 */
export interface ClosedEntry {
  by: ClosedBy;
  /**
   * When the close happened. Nothing reads it yet (the list's order gives recency): it is kept for
   * a later list of recent closes.
   */
  at: number;
  sessions: ClosedSession[];
}

/** How many entries of each kind (`window`, `agent`) the list of closed sessions keeps. */
export const MAX_CLOSED_PER_KIND = 20;

/** The model's persistent state: what `state.json` holds. */
export interface ModelState {
  /** Workspaces in sidebar order, each listing its sessions in order. */
  workspaces: Workspace[];
  /** Sessions in sidebar order. */
  sessions: SavedSession[];
  /** IDs of closed workspaces and sessions, never handed out again. */
  retiredIds: string[];
  /**
   * IDs of ended splits, never handed out again; only when there are some. Kept apart from
   * `retiredIds` so that an older Mindal still reads the file (it refuses IDs it does not know there).
   */
  retiredSplitIds?: string[];
  /**
   * The recently closed sessions that `reopenSession` can bring back, newest first; only when
   * there are some. Their IDs are in `retiredIds` too, so an older Mindal never hands them out.
   */
  closed?: ClosedEntry[];
  /**
   * The processes of closed sessions that were not certainly gone (`SessionBackend.runOf`), by
   * session; only when there are some. The next start ends these, also when the session was reopened
   * and is in the list, and no other process because of a close: the file may be older than a reopen.
   * The core keeps them, the Model does not know them.
   */
  closedRuns?: Record<SessionId, string>;
}

/** What the Model holds of a session and a session's process keeps for the next Mindal (`Model.kept`, `Model.adoptSession`). */
export interface KeptFields {
  /** Null: not known (it stays as it is). */
  status: SessionStatus | null;
  /** The last status that was reported since the agent's last input: what `session.wait` answers from. */
  reported: StatusState | null;
  keptMsg: string | null;
  bar: BarItem[];
  /** Undefined: none. */
  memo: unknown;
  /** Null: not known (it stays as it is). */
  userInput: UserInput | null;
  restoreLine: RestoreLine | null;
  claudeSession: string | null;
}

/**
 * A report that `mindal-host keep` had kept, made `at` (ms since 1970). `isLive`: this Mindal was
 * open by then, so it is as good as one that came the usual way.
 */
export interface KeptAt {
  at: number;
  isLive: boolean;
}

/** Why a status or a bar changes, when nobody asks for it now: a kept report, or the end of what had reported it. */
export type ChangeCause = KeptAt | 'ended';

/** A session whose process went on without Mindal, as it is now. */
export interface AdoptedSession extends KeptFields {
  state: Session['state'];
  exitCode: number | null;
  title: string;
  /** Its restore line and Claude id are still those of the run before the last restart (`Model.isLoaded`). */
  isLoaded: boolean;
}

export interface ModelOptions {
  /** Workspace cwd when the caller gives none (the window); defaults to the home folder. */
  defaultCwd?: string;
  /** Current time in seconds; overridable for tests. */
  now?: () => number;
  /** Current time in ms, for what is compared with the time of a kept report; overridable for tests. */
  nowMs?: () => number;
  /** IDs used by earlier, already closed workspaces and sessions: never handed out again. */
  retiredIds?: Iterable<string>;
  /**
   * Called when a saved field that sends no event changed (a session's restore line or Claude
   * session id): the core schedules a state save.
   */
  onSavedChange?: (id: SessionId) => void;
  /** Called when something changed, or may have, that `kept` gives for a session, or its name. */
  onKeptChange?: (id: SessionId) => void;
  /**
   * Called when entries leave the list of closed sessions without being reopened (past the cap
   * of their kind, or their workspace closed), with their sessions' IDs: the core deletes their
   * history snapshots.
   */
  onClosedDropped?: (ids: SessionId[]) => void;
  /**
   * The line a close records for a reopen to type again (the core's: the `claude` line running in
   * the session, as its resume line, whatever `restore.enabled` and `restore.commands` say), or
   * null for none, with the Claude id that line resumes (null for a `claude attach` line). The
   * entry keeps that id as its Claude id, so the reopen resumes the conversation the line was
   * recorded for. Without it a close records the session's restore line.
   */
  reopenLine?: (id: SessionId) => ReopenLine | null;
  /**
   * Called when an event listener throws. The error never reaches the operation's caller nor
   * stops the other listeners; defaults to `console.error`.
   */
  onListenerError?: (error: unknown, message: EventMessage) => void;
}

/**
 * An event listener. It must not throw to fail an operation: the change is already made when
 * events go out. A thrown error is reported through `onListenerError` and otherwise ignored
 * (e.g. the SessionHost reports a failed spawn with `setExited`).
 */
export type EventListener = (message: EventMessage) => void;

const SEEN_RESETS: ReadonlySet<StatusState> = new Set(['blocked', 'done']);

/**
 * The message a status report leaves (`session.setStatus`). A given `msg` wins (`''` included).
 * Without one, a plain report (`keepMsg` false) clears it. A hook-style report (`keepMsg` true,
 * `status set --hook`) keeps the activity going: `idle` clears it (the Claude session ended);
 * `done` keeps it only from `done` (a move to `done` ends the turn); `working`, `blocked` and
 * `error` keep the current message, none from `done` (its message is the result of what ended,
 * e.g. an agent's `done --msg "tests pass"` before one more tool call), or from `idle` bring back
 * `kept` (the message put aside when the user or an agent answered a `blocked` session, which
 * leaves it `idle`; a message stored with `idle` is not kept).
 */
export function nextStatusMsg(
  prev: SessionStatus,
  kept: string | null,
  state: StatusState,
  msg: string | undefined,
  keepMsg: boolean,
): string | null {
  if (msg !== undefined) return msg;
  if (!keepMsg) return null;
  switch (state) {
    case 'idle':
      return null;
    case 'done':
      return prev.state === 'done' ? prev.msg : null;
    default:
      // A message stored with `idle` (a plain `status set idle --msg`) is no activity to go on;
      // `kept` exists only while the session is `idle` (`resetSeen`). A `done` message tells what
      // ended, not what goes on.
      if (prev.state === 'idle') return kept;
      return prev.state === 'done' ? null : prev.msg;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

// ---------------------------------------------------------------------------------------------
// Parameter helpers

/**
 * `setBar`'s `memo`: undefined when absent or null, else the JSON value (a copy through JSON, so
 * only what the wire carries is kept); `invalid_params` when it is not JSON or longer than
 * `MAX_BAR_MEMO_BYTES` serialized.
 */
function barMemo(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (text === undefined) throw new MindalError('invalid_params', 'memo must be a JSON value');
  if (new TextEncoder().encode(text).length > MAX_BAR_MEMO_BYTES) {
    throw new MindalError('invalid_params', `memo must be at most ${MAX_BAR_MEMO_BYTES} bytes as JSON`);
  }
  return JSON.parse(text);
}

export function optionalString(params: Params, key: string): string | undefined {
  const value = params?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new MindalError('invalid_params', `${key} must be a string`);
  return value;
}

/**
 * A new session's own shell: `params.shell` trimmed (non-empty, not with an exec), else the own
 * shell of the session it is a split of (an exec session's null stays null), else null.
 */
function sessionShell(params: Params, exec: string | null, splitOf: Session | undefined): string | null {
  const given = optionalString(params, 'shell');
  if (given !== undefined) {
    if (given.trim() === '') throw new MindalError('invalid_params', 'shell must not be empty');
    if (exec !== null) throw new MindalError('invalid_params', 'Give either exec or shell, not both');
    return given.trim();
  }
  return exec === null ? (splitOf?.shell ?? null) : null;
}

export function requiredString(params: Params, key: string, what = key): string {
  const value = optionalString(params, key);
  if (value === undefined || value.trim() === '') throw new MindalError('invalid_params', `${what} is required`);
  return value;
}

/** True for a name that looks like a workspace or session ID: such names are not allowed. */
function looksLikeId(name: string): boolean {
  return isId('s', name) || isId('ws', name);
}

/**
 * Why a workspace or session name is not allowed, or null when it is: a name is not blank, is a
 * single line without control characters and does not look like an ID (lookup by ID would always
 * win over it). Loading a saved state applies the same rules.
 */
export function nameProblem(name: string): string | null {
  if (name.trim() === '') return 'name is required';
  if (/[\r\n\t]/.test(name)) return 'name must be a single line';
  // Names are printed raw (CLI lists): no escape sequences into the reader's terminal.
  if (/[\x00-\x1f\x7f-\x9f]/.test(name)) return 'name must not contain control characters';
  if (looksLikeId(name)) return `name must not look like an ID: ${name}`;
  return null;
}

/** The trimmed `name` parameter, or undefined when it is absent or blank (see `nameProblem`). */
function optionalName(params: Params): string | undefined {
  const name = optionalString(params, 'name')?.trim();
  if (name === undefined || name === '') return undefined;
  const problem = nameProblem(name);
  if (problem) throw new MindalError('invalid_params', problem);
  return name;
}

function requiredName(params: Params): string {
  const name = optionalName(params);
  if (name === undefined) throw new MindalError('invalid_params', 'name is required');
  return name;
}

export function optionalCwd(params: Params): string | undefined {
  const cwd = optionalString(params, 'cwd');
  if (cwd === undefined || cwd === '') return undefined;
  if (!isAbsolute(cwd)) throw new MindalError('invalid_params', `cwd must be an absolute path: ${cwd}`);
  return cwd;
}

/**
 * Where `id` goes in `order` for the move parameters `to` / `before` / `after` (exactly one):
 * the new order, its final 1-based position and whether it differs from the old order.
 * `resolve` turns a `before` / `after` reference into an ID.
 */
function moveTarget(
  order: string[],
  id: string,
  params: Record<string, unknown>,
  kind: 'workspace' | 'session',
  resolve: (ref: string) => string,
): { order: string[]; position: number; moved: boolean } {
  const given = (['to', 'before', 'after'] as const).filter((k) => params[k] !== undefined && params[k] !== null);
  if (given.length !== 1) throw new MindalError('invalid_params', 'Give exactly one of to, before, after');
  const rest = order.filter((x) => x !== id);
  let index: number;
  if (given[0] === 'to') {
    const to = params.to;
    if (to !== 'last' && !(typeof to === 'number' && Number.isInteger(to) && to >= 1)) {
      throw new MindalError('invalid_params', 'to must be a whole number from 1, or "last"');
    }
    const position = to === 'last' ? order.length : (to as number);
    if (position > order.length) {
      // A session's `to` counts its siblings, not the `position` that `session list` shows.
      const problem =
        kind === 'session' ? `to ${position} is past the session's ${order.length} siblings` : `position ${position} out of range 1..${order.length}`;
      throw new MindalError('invalid_params', problem);
    }
    index = position - 1;
  } else {
    const key: 'before' | 'after' = given[0] === 'before' ? 'before' : 'after';
    const ref = params[key];
    if (typeof ref !== 'string' || ref === '') throw new MindalError('invalid_params', `${key} must be a ${kind}`);
    const anchor = resolve(ref);
    if (anchor === id) throw new MindalError('invalid_params', `Cannot move a ${kind} ${key} itself`);
    index = rest.indexOf(anchor) + (key === 'after' ? 1 : 0);
  }
  const next = [...rest.slice(0, index), id, ...rest.slice(index)];
  return { order: next, position: index + 1, moved: next.some((x, i) => x !== order[i]) };
}

/**
 * `ids` in pre-order: each session followed by its descendants, siblings in their order in `ids`.
 * A session whose parent is null or not in `ids` is top-level. Sessions on a parent cycle (never
 * made by the Model) are appended at the end in their order.
 */
export function treeOrder(ids: readonly SessionId[], parentOf: (id: SessionId) => SessionId | null): SessionId[] {
  const present = new Set(ids);
  const children = new Map<SessionId | null, SessionId[]>();
  for (const id of ids) {
    const parent = parentOf(id);
    const key = parent !== null && present.has(parent) && parent !== id ? parent : null;
    const list = children.get(key);
    if (list) list.push(id);
    else children.set(key, [id]);
  }
  const order: SessionId[] = [];
  const visited = new Set<SessionId>();
  const visit = (id: SessionId): void => {
    if (visited.has(id)) return;
    visited.add(id);
    order.push(id);
    for (const child of children.get(id) ?? []) visit(child);
  };
  for (const id of children.get(null) ?? []) visit(id);
  for (const id of ids) visit(id);
  return order;
}

/**
 * The program name of an exec command line: the basename of its first word, skipping leading
 * `VAR=value` assignments, without a Windows executable extension (`sh -c '…'` → `sh`). The words
 * are split as `execPlan` splits them for the same platform, so the name matches the program it checks.
 */
export function programName(command: string, platform: NodeJS.Platform = process.platform): string {
  const word = splitShellWords(command, platform).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  if (!word) return 'exec';
  const base = word.split(platform === 'win32' ? /[\\/]/ : '/').pop() ?? '';
  return base.replace(/\.(exe|cmd|bat|com)$/i, '') || 'exec';
}

/**
 * An entry of the list of closed sessions without a session that came back by itself. Its helpers go
 * to its parent. Without the top the next session is the top: it keeps its parent, so a reopen puts
 * it under the one that came back, or on the top level; the other helpers go to it.
 */
function withoutFound(entry: ClosedEntry, id: SessionId): ClosedEntry {
  const found = entry.sessions.find((s) => s.id === id);
  if (!found) return entry;
  const sessions = entry.sessions.filter((s) => s !== found);
  const top = sessions[0];
  const heir = found === entry.sessions[0] ? top?.id : found.parent;
  return { ...entry, sessions: sessions.map((s) => (s.parent === id && s !== top ? { ...s, parent: heir ?? null } : s)) };
}

/** `base`, or `base-2`, `base-3` … : the first one not in `taken`. */
function uniqueAmong(taken: ReadonlySet<string>, base: string): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const name = `${base}-${n}`;
    if (!taken.has(name)) return name;
  }
}

// ---------------------------------------------------------------------------------------------

export class Model {
  private readonly listeners = new Set<EventListener>();
  private readonly workspaces = new Map<WorkspaceId, Workspace>();
  private readonly sessions = new Map<SessionId, Session>();
  /** Last status set by `setStatus` since the agent's last `write`/`press` (null when none). */
  private readonly reported = new Map<SessionId, StatusState | null>();
  /** When a session's status, or its bar, was last changed since the start by whoever asked for it then (ms; `isOutdated`). */
  private readonly changed = { status: new Map<SessionId, number>(), bar: new Map<SessionId, number>() };
  /**
   * The message of a `blocked` session put aside when it went back to `idle` (`resetSeen`), for
   * the next `keepMsg` report (`nextStatusMsg`); every `setStatus`, the end of the session's
   * command line (`dropKeptMsg`) and its close drop it. Never on the wire.
   */
  private readonly keptMsg = new Map<SessionId, string>();
  /**
   * The `memo` of each session's last `setBar` (what its drawer keeps between reports, e.g. the
   * last limit windows of `bar report`). Not in the `Session` wire shape, events or `state.json`.
   */
  private readonly barMemos = new Map<SessionId, unknown>();
  /**
   * The Claude Code session id each Mindal session last reported through `setBar`'s `claudeSession`,
   * or that the `claude` line it runs named (`setClaudeSession`; insertion order = report order).
   * Not in the wire shape or events; saved in `state.json` (a restart resumes it); unrelated to
   * `memo`, so clearing the bar never drops it.
   */
  private readonly claudeSessions = new Map<SessionId, string>();
  /**
   * The command line running in each session that a restart types again (`restore.commands`),
   * from its start to its end. Not in the wire shape or events; saved in `state.json`.
   */
  private readonly restoreLines = new Map<SessionId, RestoreLine>();
  /**
   * Sessions whose restore line (`line`) or Claude id (`claudeId`) is still the one `load` read:
   * any `setRestoreLine` or `setClaudeSession` call for the session ends that, also one that sets
   * the same value (a command started, a status line reported).
   */
  private readonly loadedFields = new Map<SessionId, { line: boolean; claudeId: boolean }>();
  /** What the saved state goes on to say of the sessions that are let alone (`setLetAlone`). */
  private readonly letAlone = new Map<SessionId, Pick<SavedSession, 'state' | 'exitCode' | 'restoreLine' | 'claudeSession'>>();
  private readonly onSavedChange: (id: SessionId) => void;
  private readonly onKeptChange: (id: SessionId) => void;
  /**
   * IDs of closed workspaces and sessions and of ended splits, never pruned: an agent may still
   * hold one, and it must never name a new one. The one exception: a reopen takes the IDs of the
   * sessions it brings back out while they are live again, and their next close puts them back. `exportState` saves the split IDs apart, in
   * `retiredSplitIds`. Grows by one short ID per close or ended split (about 14 bytes of
   * `state.json`, some 0.5 MB after 36,000 of them), which the debounced state save writes in full.
   */
  private readonly retired = new Set<string>();
  /**
   * The recently closed sessions, newest first (see `ClosedEntry`): at most `MAX_CLOSED_PER_KIND`
   * entries of each kind. Their IDs stay in `retired` while listed (and after they leave the list
   * without a reopen); a reopen takes them out of both.
   */
  private closed: ClosedEntry[] = [];
  private readonly onClosedDropped: (ids: SessionId[]) => void;
  private readonly reopenLine: ((id: SessionId) => ReopenLine | null) | undefined;
  private readonly defaultCwd: string;
  private readonly now: () => number;
  private readonly nowMs: () => number;
  private readonly onListenerError: (error: unknown, message: EventMessage) => void;
  /** Events raised while an event is being sent: they go out after it (see `emitEvent`). */
  private readonly pending: EventMessage[] = [];
  private sending = false;
  /** The app settings in use (`settings.yaml`); never saved in `state.json`. */
  private settings: SettingsState;

  constructor(options: ModelOptions = {}) {
    this.settings = { values: defaultSettings(), errors: [], commands: [], terminalTheme: { ...DARK_THEME } };
    this.defaultCwd = options.defaultCwd ?? homedir();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.nowMs = options.nowMs ?? Date.now;
    for (const id of options.retiredIds ?? []) this.retired.add(id);
    this.onSavedChange = options.onSavedChange ?? (() => undefined);
    this.onKeptChange = options.onKeptChange ?? (() => undefined);
    this.onClosedDropped = options.onClosedDropped ?? (() => undefined);
    this.reopenLine = options.reopenLine;
    this.onListenerError =
      options.onListenerError ?? ((error, message) => console.error(`Model: a ${message.event} listener failed:`, error));
  }

  /** Subscribe to all model events; returns the unsubscribe function. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** True if the ID is used by a live or an earlier closed workspace, session or split. */
  isIdTaken(id: string): boolean {
    return this.workspaces.has(id) || this.sessions.has(id) || this.retired.has(id) || this.findSplit(id) !== undefined;
  }

  retiredIds(): string[] {
    return [...this.retired];
  }

  /**
   * Fills an empty model with a saved state (restore at startup), without events. Every session
   * starts with the status `idle` and an empty bar, and keeps its saved restore line and Claude
   * session id. The state must be consistent (see `parseSavedState`).
   */
  load(state: ModelState): void {
    if (this.workspaces.size > 0 || this.sessions.size > 0) throw new Error('Model.load needs an empty model');
    for (const id of state.retiredIds) this.retired.add(id);
    for (const id of state.retiredSplitIds ?? []) this.retired.add(id);
    const at = this.now();
    for (const ws of state.workspaces) this.workspaces.set(ws.id, clone(ws));
    for (const { restoreLine, claudeSession, ...saved } of state.sessions) {
      // A state saved before sessions had their own shell: every session follows the setting.
      const shell = saved.shell ?? null;
      this.sessions.set(saved.id, { ...clone(saved), shell, status: { state: 'idle', msg: null, at }, bar: [], split: null, splitPlace: null, viewer: null, overlay: null });
      this.reported.set(saved.id, null);
      if (restoreLine) this.restoreLines.set(saved.id, { ...restoreLine });
      if (claudeSession) this.claudeSessions.set(saved.id, claudeSession);
      this.loadedFields.set(saved.id, { line: true, claudeId: true });
    }
    for (const ws of this.workspaces.values()) this.syncSplitFields(ws);
    this.closed = clone(state.closed ?? []);
    for (const entry of this.closed) {
      for (const s of entry.sessions) {
        s.shell ??= null;
        this.retired.add(s.id);
      }
    }
  }

  /**
   * The persistent state: workspaces (with their splits) and sessions (without statuses, bars and
   * split fields, with their restore lines and Claude session ids when they have them) in order,
   * the retired IDs and the list of recently closed sessions (when it holds any). A session that is
   * let alone (`setLetAlone`) is saved as it was before.
   */
  exportState(): ModelState {
    const sessions = this.listSessions().map((s) => ({ ...this.savedSession(s), ...this.letAlone.get(s.id) }));
    const retired = this.retiredIds();
    const state: ModelState = { workspaces: this.listWorkspaces(), sessions, retiredIds: retired.filter((id) => !isId('sp', id)) };
    const splitIds = retired.filter((id) => isId('sp', id));
    if (splitIds.length > 0) state.retiredSplitIds = splitIds;
    if (this.closed.length > 0) state.closed = clone(this.closed);
    return state;
  }

  /** A copy of a session (`s`, not shared) as it is saved, with its restore line and Claude id. */
  private savedSession(s: Session): SavedSession {
    const { status: _status, bar: _bar, split: _split, splitPlace: _place, viewer: _viewer, overlay: _overlay, ...rest } = s;
    const saved: SavedSession = rest;
    const restoreLine = this.restoreLines.get(saved.id);
    const claudeSession = this.claudeSessions.get(saved.id);
    if (restoreLine) saved.restoreLine = { ...restoreLine };
    if (claudeSession) saved.claudeSession = claudeSession;
    return saved;
  }

  // -------------------------------------------------------------------------------------------
  // Lookups and name resolution

  getWorkspace(id: WorkspaceId): Workspace | undefined {
    const ws = this.workspaces.get(id);
    return ws && clone(ws);
  }

  getSession(id: SessionId): Session | undefined {
    const s = this.sessions.get(id);
    return s && clone(s);
  }

  /** The agent-reported status since the agent's last write/press, or null. */
  getReported(id: SessionId): StatusState | null {
    return this.reported.get(id) ?? null;
  }

  /** A workspace by ID or by name. */
  resolveWorkspace(ref: unknown): Workspace {
    return clone(this.findWorkspace(ref));
  }

  /** A session by ID (`params.session`), or by name within `params.workspace` (ID or name). */
  resolveSession(params: Params): Session {
    return clone(this.findSession(params));
  }

  private findWorkspace(ref: unknown): Workspace {
    if (ref === undefined || ref === null || ref === '') throw new MindalError('invalid_params', 'workspace is required');
    if (typeof ref !== 'string') throw new MindalError('invalid_params', 'workspace must be a string');
    const byId = this.workspaces.get(ref);
    if (byId) return byId;
    const matches = [...this.workspaces.values()].filter((ws) => ws.name === ref);
    if (matches.length === 0) throw new MindalError('not_found', `Workspace not found: ${ref}`);
    if (matches.length > 1) {
      const ids = matches.map((ws) => ws.id).join(', ');
      throw new MindalError('ambiguous', `Workspace name "${ref}" is ambiguous: ${ids}`);
    }
    return matches[0]!;
  }

  private findSession(params: Params): Session {
    const ref = requiredString(params, 'session');
    const wsRef = params?.workspace;
    const hasWorkspace = wsRef !== undefined && wsRef !== null && wsRef !== '';
    if (hasWorkspace && typeof wsRef !== 'string') throw new MindalError('invalid_params', 'workspace must be a string');
    const byId = this.sessions.get(ref);
    if (byId) {
      // The ID settles it: the workspace only has to be the session's own (by ID or name).
      if (hasWorkspace && wsRef !== byId.workspace && this.workspaces.get(byId.workspace)?.name !== wsRef) {
        throw new MindalError('not_found', `Session ${ref} is not in workspace ${String(wsRef)}`);
      }
      return byId;
    }
    if (!hasWorkspace) {
      if (isId('s', ref)) throw new MindalError('not_found', `Session not found: ${ref}`);
      throw new MindalError('invalid_params', `Session "${ref}" is given by name: also give its workspace`);
    }
    const ws = this.findWorkspace(wsRef);
    const matches = ws.sessions.map((id) => this.sessions.get(id)!).filter((s) => s.name === ref);
    if (matches.length === 0) throw new MindalError('not_found', `Session not found: ${ref} in workspace ${ws.name}`);
    if (matches.length > 1) {
      const ids = matches.map((s) => s.id).join(', ');
      throw new MindalError('ambiguous', `Session name "${ref}" is ambiguous in workspace ${ws.name}: ${ids}`);
    }
    return matches[0]!;
  }

  private sessionById(id: SessionId): Session {
    const s = this.sessions.get(id);
    if (!s) throw new MindalError('not_found', `Session not found: ${id}`);
    return s;
  }

  // -------------------------------------------------------------------------------------------
  // Workspaces

  listWorkspaces(): Workspace[] {
    return [...this.workspaces.values()].map(clone);
  }

  /** `{name, cwd?}`; cwd defaults to the caller's cwd (the CLI passes it) or the model default. */
  createWorkspace(params: Params): Workspace {
    const name = requiredName(params);
    const cwd = optionalCwd(params) ?? this.defaultCwd;
    const id = newId('ws', (candidate) => this.isIdTaken(candidate));
    const ws: Workspace = { id, name, cwd, sessions: [], splits: [] };
    this.workspaces.set(id, ws);
    this.emitEvent('workspace.created', ws);
    return clone(ws);
  }

  /** `{workspace, name}` */
  renameWorkspace(params: Params): Workspace {
    const ws = this.findWorkspace(params?.workspace);
    const name = requiredName(params);
    if (ws.name !== name) {
      ws.name = name;
      this.emitEvent('workspace.updated', ws);
    }
    return clone(ws);
  }

  /**
   * `{workspace, to? | before? | after?}`: exactly one of the three. `to` is the final 1-based
   * position (an integer, or `'last'`); `before` / `after` name another workspace. Emits
   * `workspaces.reordered` unless the workspace stays where it is. Returns it with its `position`.
   */
  moveWorkspace(params: Params): Workspace & { position: number } {
    const ws = this.findWorkspace(params?.workspace);
    const order = [...this.workspaces.keys()];
    const target = moveTarget(order, ws.id, params ?? {}, 'workspace', (ref) => this.findWorkspace(ref).id);
    if (target.moved) {
      const next = new Map<WorkspaceId, Workspace>();
      for (const id of target.order) next.set(id, this.workspaces.get(id)!);
      this.workspaces.clear();
      for (const [id, w] of next) this.workspaces.set(id, w);
      this.emitEvent('workspaces.reordered', { order: target.order });
    }
    return { ...clone(ws), position: target.position };
  }

  /**
   * `{workspace}`: closes its sessions (`session.closed` each), then `workspace.closed`. Nothing is
   * recorded in the list of closed sessions, and that workspace's entries leave it
   * (`onClosedDropped`): a session cannot come back into a workspace that is gone.
   */
  closeWorkspace(params: Params): Workspace {
    const ws = this.findWorkspace(params?.workspace);
    const closed = clone(ws); // `workspace.closed` carries the workspace as it was
    const dropped = this.closed.filter((entry) => entry.sessions[0]!.workspace === ws.id);
    this.closed = this.closed.filter((entry) => !dropped.includes(entry));
    for (const id of [...ws.sessions]) this.removeSession(id, false);
    for (const split of ws.splits) this.retired.add(split.id);
    this.workspaces.delete(ws.id);
    this.retired.add(ws.id);
    this.emitEvent('workspace.closed', closed);
    this.reportDropped(dropped);
    return closed;
  }

  // -------------------------------------------------------------------------------------------
  // Sessions

  /** `{workspace?}`: all sessions, or those of one workspace, in sidebar order. */
  listSessions(params?: Params): Session[] {
    const wsRef = params?.workspace;
    const workspaces =
      wsRef === undefined || wsRef === null || wsRef === '' ? [...this.workspaces.values()] : [this.findWorkspace(wsRef)];
    return workspaces.flatMap((ws) => ws.sessions.map((id) => clone(this.sessions.get(id)!)));
  }

  /**
   * `{workspace, name?, cwd?, exec? | shell?, owner?, parent? | top? | after?, splitOf?}`. A given name already used in the
   * workspace is rejected (as by rename). Defaults: cwd from the workspace; name `shell` or the
   * program's basename, suffixed `-2`, `-3` … when taken in the workspace; owner = the given caller
   * session if it exists, else `user`; input locked iff the owner is not the user.
   * `parent` (a session ID) makes it that session's child when it is a live session of the same
   * workspace, else (closed, another workspace: a caller elsewhere) a top-level session; a `parent`
   * that is not ID-shaped is a name, looked up in the workspace (`not_found` otherwise). `top: true`
   * makes a top-level session and excludes `parent`. A child goes after its parent's last
   * descendant, a top-level session at the end.
   * `after` (a session of the workspace, by ID or name; excludes `parent` and `top`) gives the new
   * session that session's parent and puts it right after that session's block (it and its
   * descendants), so the order stays a pre-order (the window's split).
   * `splitOf` (a session of the workspace, by ID or name) puts the new session right after that
   * session in its split, or makes a new split of the two; the split's widths become equal.
   * `splitOf` alone (none of `parent`, `top`, `after`) places the session as `after = splitOf` does
   * (as the window's Split Session), and its owner is that session's parent, or `user` when that
   * session is top-level: the `owner` param is ignored, so the caller does not matter.
   * A session of another workspace given to `after` / `splitOf` is `invalid_params`.
   * `shell` (a non-empty value as `terminal.shell` takes it, trimmed; not with `exec`) is the
   * session's own shell; without it a shell session made with `splitOf` gets that session's own
   * shell (null stays null: the setting), any other one null. Whether the shell exists is checked
   * by the core before it calls this.
   * Emits `session.created`, `session.updated` for every other session whose split fields changed,
   * then `workspace.updated`.
   */
  createSession(params: Params): Session {
    const ws = this.findWorkspace(params?.workspace);
    const parentParam = optionalString(params, 'parent');
    const top = params?.top;
    if (top !== undefined && top !== null && typeof top !== 'boolean') throw new MindalError('invalid_params', 'top must be a boolean');
    if (top === true && parentParam !== undefined) throw new MindalError('invalid_params', 'Give either parent or top, not both');
    const afterParam = optionalString(params, 'after');
    if (afterParam !== undefined && (parentParam !== undefined || top === true)) {
      throw new MindalError('invalid_params', 'Give either after or parent / top, not both');
    }
    const givenAfter = afterParam === undefined ? undefined : this.sessionInWorkspace(ws, afterParam, 'after');
    const splitOfParam = optionalString(params, 'splitOf');
    const splitOf = splitOfParam === undefined ? undefined : this.sessionInWorkspace(ws, splitOfParam, 'splitOf');
    // A split helper alone lands, and is owned, as the window's split of that session.
    const splitAlone = splitOf !== undefined && givenAfter === undefined && parentParam === undefined && top !== true;
    const after = splitAlone ? splitOf : givenAfter;
    let parent: SessionId | null = null;
    if (after) parent = after.parent;
    else if (parentParam !== undefined) {
      const byId = this.sessions.get(parentParam);
      if (byId) parent = byId.workspace === ws.id ? byId.id : null;
      // An ID of a closed session stays lenient (the caller's default); an explicit name must exist.
      else if (!isId('s', parentParam)) parent = this.findSession({ session: parentParam, workspace: ws.id }).id;
    }
    const execRaw = optionalString(params, 'exec');
    const exec = execRaw !== undefined && execRaw.trim() !== '' ? execRaw : null;
    const shell = sessionShell(params, exec, splitOf);
    const givenName = optionalName(params);
    let name: string;
    if (givenName !== undefined) {
      if (this.uniqueName(ws, givenName) !== givenName) {
        throw new MindalError('invalid_params', `Name "${givenName}" is already used in workspace ${ws.name}`);
      }
      name = givenName;
    } else {
      const defaultName = exec ? programName(exec).trim() : 'shell';
      name = this.uniqueName(ws, nameProblem(defaultName) ? 'exec' : defaultName);
    }
    const cwd = optionalCwd(params) ?? ws.cwd;
    const ownerParam = optionalString(params, 'owner');
    const owner = splitAlone
      ? (splitOf.parent ?? 'user')
      : ownerParam !== undefined && this.sessions.has(ownerParam)
        ? ownerParam
        : 'user';

    const id = newId('s', (candidate) => this.isIdTaken(candidate));
    const session: Session = {
      id,
      workspace: ws.id,
      name,
      cwd,
      mode: exec ? 'exec' : 'shell',
      exec,
      shell,
      owner,
      parent,
      folded: false,
      userInput: owner === 'user' ? 'unlocked' : 'locked',
      state: 'running',
      exitCode: null,
      title: '',
      status: { state: 'idle', msg: null, at: this.now() },
      bar: [],
      split: null,
      splitPlace: null,
      viewer: null,
      overlay: null,
    };
    this.sessions.set(id, session);
    this.reported.set(id, null);
    if (after) ws.sessions.splice(this.blockEnd(ws, after.id), 0, id);
    else if (parent === null) ws.sessions.push(id);
    else ws.sessions.splice(this.blockEnd(ws, parent), 0, id);
    if (splitOf) this.insertIntoSplit(ws, splitOf.id, id);
    const changed = this.syncSplitFields(ws);
    this.emitEvent('session.created', session);
    for (const other of changed) if (other !== session) this.emitEvent('session.updated', other);
    this.emitEvent('workspace.updated', ws);
    return clone(session);
  }

  /**
   * A session of `ws` given to `key` by ID or name: `invalid_params` for a session of another
   * workspace, `not_found` for none.
   */
  private sessionInWorkspace(ws: Workspace, ref: string, key: string): Session {
    const byId = this.sessions.get(ref);
    if (byId && byId.workspace !== ws.id) {
      throw new MindalError('invalid_params', foreignSessionMessage(key, ref));
    }
    return byId ?? this.findSession({ session: ref, workspace: ws.id });
  }

  /** The index in `ws.sessions` just past the session's block (it and its descendants). */
  private blockEnd(ws: Workspace, id: SessionId): number {
    const start = ws.sessions.indexOf(id);
    let end = start + 1;
    while (end < ws.sessions.length && this.isDescendant(ws.sessions[end]!, id)) end++;
    return end;
  }

  /** Whether `id` is below `ancestor` in the tree. */
  private isDescendant(id: SessionId, ancestor: SessionId): boolean {
    const seen = new Set<SessionId>();
    for (let p = this.sessions.get(id)?.parent ?? null; p !== null && !seen.has(p); p = this.sessions.get(p)?.parent ?? null) {
      if (p === ancestor) return true;
      seen.add(p);
    }
    return false;
  }

  private uniqueName(ws: Workspace, base: string, except?: SessionId): string {
    return uniqueAmong(new Set(ws.sessions.filter((id) => id !== except).map((id) => this.sessions.get(id)!.name)), base);
  }

  /** `{session, workspace?, name}`; a name already used in the workspace is rejected. */
  renameSession(params: Params): Session {
    const s = this.findSession(params);
    const name = requiredName(params);
    if (s.name === name) return clone(s);
    const ws = this.workspaces.get(s.workspace)!;
    if (this.uniqueName(ws, name, s.id) !== name) {
      throw new MindalError('invalid_params', `Name "${name}" is already used in workspace ${ws.name}`);
    }
    s.name = name;
    this.onKeptChange(s.id);
    this.emitEvent('session.updated', s);
    return clone(s);
  }

  /**
   * `{session, workspace?, to? | before? | after?}`: as `moveWorkspace`, among the session's
   * siblings (the sessions of its parent, or the top-level sessions of its workspace): `to` is the
   * final 1-based place among them, `before` / `after` must name a sibling. The session moves with
   * its descendants. Emits `workspace.updated` (its `sessions` in the new order) unless nothing
   * moves. Returns the session with its `position` in the workspace's display order.
   */
  moveSession(params: Params): Session & { position: number } {
    const s = this.findSession(params);
    const ws = this.workspaces.get(s.workspace)!;
    const isSibling = (id: SessionId): boolean => this.sessions.get(id)!.parent === s.parent;
    const siblings = ws.sessions.filter(isSibling);
    const target = moveTarget(siblings, s.id, params ?? {}, 'session', (ref) => {
      const byId = this.sessions.get(ref);
      if (byId && byId.workspace !== s.workspace) {
        throw new MindalError('invalid_params', `Session ${byId.id} is not in workspace ${ws.name}`);
      }
      const anchor = this.findSession({ session: ref, workspace: s.workspace });
      if (anchor.id !== s.id && anchor.parent !== s.parent) {
        throw new MindalError('invalid_params', `Session ${anchor.name} (${anchor.id}) is not a sibling of ${s.name}: a session moves only among the sessions of its parent`);
      }
      return anchor.id;
    });
    // The siblings take their new order in their own slots; each block follows its session.
    let next = 0;
    const permuted = ws.sessions.map((id) => (isSibling(id) ? target.order[next++]! : id));
    const order = treeOrder(permuted, (id) => this.sessions.get(id)!.parent);
    if (order.some((id, i) => id !== ws.sessions[i])) {
      ws.sessions = order;
      this.emitEvent('workspace.updated', ws);
    }
    return { ...clone(s), position: ws.sessions.indexOf(s.id) + 1 };
  }

  // -------------------------------------------------------------------------------------------
  // Splits

  /** The live split with this ID and its workspace, or undefined. */
  private findSplit(id: SplitId): { ws: Workspace; split: Split } | undefined {
    for (const ws of this.workspaces.values()) {
      const split = ws.splits.find((sp) => sp.id === id);
      if (split) return { ws, split };
    }
    return undefined;
  }

  /** The split of `ws` that the session is in, or undefined. */
  private splitIn(ws: Workspace, id: SessionId): Split | undefined {
    return ws.splits.find((sp) => sp.sessions.includes(id));
  }

  /**
   * Takes the session out of its split, if any: the others share its width in proportion to
   * their own; a split left with one session ends (its ID retired). No events.
   */
  private dropFromSplit(ws: Workspace, id: SessionId): void {
    const split = this.splitIn(ws, id);
    if (!split) return;
    const index = split.sessions.indexOf(id);
    const sessions = split.sessions.filter((sid) => sid !== id);
    if (sessions.length < 2) {
      ws.splits = ws.splits.filter((sp) => sp !== split);
      this.retired.add(split.id);
      return;
    }
    split.sessions = sessions;
    split.sizes = normalizeSizes(split.sizes.filter((_, i) => i !== index)) ?? equalSizes(sessions.length);
  }

  /**
   * Puts `id` right after `target` in the target's split, or makes a new split `[target, id]`
   * when the target is in none; the widths of that split become equal. No events.
   */
  private insertIntoSplit(ws: Workspace, target: SessionId, id: SessionId): void {
    const split = this.splitIn(ws, target);
    if (split) {
      split.sessions.splice(split.sessions.indexOf(target) + 1, 0, id);
      split.sizes = equalSizes(split.sessions.length);
    } else {
      const splitId = newId('sp', (candidate) => this.isIdTaken(candidate));
      ws.splits.push({ id: splitId, sessions: [target, id], sizes: equalSizes(2) });
    }
  }

  /**
   * Sets the derived `split` / `splitPlace` of every session of `ws` from its splits; returns the
   * sessions whose fields changed, in display order.
   */
  private syncSplitFields(ws: Workspace): Session[] {
    const places = new Map<SessionId, { split: SplitId; place: number }>();
    for (const split of ws.splits) split.sessions.forEach((id, i) => places.set(id, { split: split.id, place: i + 1 }));
    const changed: Session[] = [];
    for (const id of ws.sessions) {
      const s = this.sessions.get(id);
      if (!s) continue;
      const place = places.get(id);
      const split = place?.split ?? null;
      const splitPlace = place?.place ?? null;
      if (s.split === split && s.splitPlace === splitPlace) continue;
      s.split = split;
      s.splitPlace = splitPlace;
      changed.push(s);
    }
    return changed;
  }

  /**
   * `{session, workspace?}`: takes the session out of its split (nothing changes when it is in
   * none); the other panes share its width in proportion, and a split left with one session ends.
   * Emits `session.updated` for every session whose split fields changed, then `workspace.updated`.
   */
  unsplitSession(params: Params): Session {
    const s = this.findSession(params);
    if (s.split === null) return clone(s);
    const ws = this.workspaces.get(s.workspace)!;
    this.dropFromSplit(ws, s.id);
    for (const changed of this.syncSplitFields(ws)) this.emitEvent('session.updated', changed);
    this.emitEvent('workspace.updated', ws);
    return clone(s);
  }

  /**
   * `{session, splitOf, workspace?}`: joins an open session into the split of `splitOf` (a
   * session of the same workspace, by ID or name; names resolved in the joined session's
   * workspace), right after it, or into a new split of the two when `splitOf` is in none; the
   * widths of that split become equal. A session in another split leaves it first (the others
   * share its width in proportion, a split left with one session ends): only the session moves,
   * two splits are never merged. Nothing changes, and nothing is sent, when it is already in that split. The
   * same session for both, or a session of another workspace, is `invalid_params`. Only splits
   * change: the sidebar's order, the tree, owners and locks stay. Emits `session.updated` for
   * every session whose split fields changed, then `workspace.updated`. Returns the session.
   */
  joinSession(params: Params): Session {
    const s = this.findSession(params);
    const ws = this.workspaces.get(s.workspace)!;
    const ref = requiredString(params, 'splitOf');
    const target = this.sessionInWorkspace(ws, ref, 'splitOf');
    if (target.id === s.id) throw new MindalError('invalid_params', 'A session cannot join its own split');
    if (s.split !== null && s.split === target.split) return clone(s);
    this.dropFromSplit(ws, s.id);
    this.insertIntoSplit(ws, target.id, s.id);
    for (const changed of this.syncSplitFields(ws)) this.emitEvent('session.updated', changed);
    this.emitEvent('workspace.updated', ws);
    return clone(s);
  }

  /**
   * `{split, sizes}`: the split's widths, left to right: as many numbers as it has panes, each
   * above 0, normalised to sum to 1. Emits `workspace.updated` when they changed. Returns the split.
   */
  resizeSplit(params: Params): Split {
    const id = requiredString(params, 'split');
    const found = this.findSplit(id);
    if (!found) throw new MindalError('not_found', `Split not found: ${id}`);
    const { ws, split } = found;
    const given = params?.sizes;
    const sizes = Array.isArray(given) && given.length === split.sessions.length ? normalizeSizes(given) : null;
    if (!sizes) throw new MindalError('invalid_params', `sizes must be ${split.sessions.length} numbers above 0`);
    if (sizes.some((x, i) => x !== split.sizes[i])) {
      split.sizes = sizes;
      this.emitEvent('workspace.updated', ws);
    }
    return clone(split);
  }

  /**
   * `{session, workspace?, withHelpers?}`: removes the session (`session.closed`, then
   * `workspace.updated`). Its children move up a level (`removeSession`), or, with `withHelpers`
   * true, close with it at any depth (`removeSubtree`). Returns the closed session.
   * Before anything is removed, the close goes first into the list of closed sessions as one entry
   * (`closedEntryOf`), marked `by`: `agent` by default (the agent API's `session.close` never
   * passes another), `window` from the bridge, which calls the Model directly for the window's
   * closes; each kind then keeps its newest
   * `MAX_CLOSED_PER_KIND` entries, the others are reported through `onClosedDropped` once the
   * close is done.
   */
  closeSession(params: Params, by: ClosedBy = 'agent'): Session {
    const withHelpers = params?.withHelpers;
    if (withHelpers !== undefined && typeof withHelpers !== 'boolean') {
      throw new MindalError('invalid_params', 'withHelpers must be true or false');
    }
    const s = this.findSession(params);
    this.closed.unshift(this.closedEntryOf(s, withHelpers === true, by));
    const dropped = this.trimClosed();
    const closed = withHelpers === true ? this.removeSubtree(s.id) : this.removeSession(s.id, true);
    this.reportDropped(dropped);
    return closed;
  }

  /**
   * The entry a close of the live session `s` records: with helpers, its block (it and its
   * descendants in tree order), else the session alone with its children's IDs (they move up a
   * level) as `movedChildren`; the top's `prev` / `next` are its siblings before and after it.
   * The line is `reopenLine`'s when given (none when it throws), else the restore line. A restore line or Claude id
   * still the one `load` read (`isLoaded`: nothing ran since the restart) stays out: no program of
   * this run is behind it.
   */
  private closedEntryOf(s: Session, withHelpers: boolean, by: ClosedBy): ClosedEntry {
    const ws = this.workspaces.get(s.workspace)!;
    const siblings = ws.sessions.filter((id) => this.sessions.get(id)!.parent === s.parent);
    const place = siblings.indexOf(s.id);
    const ids = withHelpers ? ws.sessions.slice(ws.sessions.indexOf(s.id), this.blockEnd(ws, s.id)) : [s.id];
    const movedChildren = withHelpers ? [] : ws.sessions.filter((id) => this.sessions.get(id)!.parent === s.id);
    const sessions = ids.map((id, i): ClosedSession => {
      const saved = this.savedSession(clone(this.sessions.get(id)!));
      const reopen = this.reopenLineOf(id);
      const line = this.reopenLine ? (reopen?.line ?? null) : this.isLoaded(id, 'line') ? null : (saved.restoreLine ?? null);
      if (line) saved.restoreLine = { line: line.line, cwd: line.cwd };
      else delete saved.restoreLine;
      if (this.isLoaded(id, 'claudeId')) delete saved.claudeSession;
      // The id the recorded `claude` line resumes (a stopped Claude's may differ from the current one).
      if (reopen?.claudeId) saved.claudeSession = reopen.claudeId;
      return {
        ...saved,
        prev: i === 0 ? (siblings[place - 1] ?? null) : null,
        next: i === 0 ? (siblings[place + 1] ?? null) : null,
        movedChildren: i === 0 ? movedChildren : [],
      };
    });
    return { by, at: this.now(), sessions };
  }

  /**
   * `reopenLine`'s answer for `id`; an error it throws is reported and counts as no line, so a
   * close never fails on the line a reopen would type.
   */
  private reopenLineOf(id: SessionId): ReopenLine | null | undefined {
    try {
      return this.reopenLine?.(id);
    } catch (error) {
      console.error(`Model: the reopen line of ${id} failed:`, error);
      return null;
    }
  }

  /** Keeps the newest `MAX_CLOSED_PER_KIND` entries of each kind; returns the dropped ones. */
  private trimClosed(): ClosedEntry[] {
    const counts: Record<ClosedBy, number> = { window: 0, agent: 0 };
    const kept: ClosedEntry[] = [];
    const dropped: ClosedEntry[] = [];
    for (const entry of this.closed) (++counts[entry.by] <= MAX_CLOSED_PER_KIND ? kept : dropped).push(entry);
    this.closed = kept;
    return dropped;
  }

  private reportDropped(dropped: readonly ClosedEntry[]): void {
    if (dropped.length > 0) this.onClosedDropped(dropped.flatMap((entry) => entry.sessions.map((s) => s.id)));
  }

  /**
   * Rewrites the lines recorded in the list of closed sessions (`rewrite`, given each line and its
   * closed session, e.g. without their `VAR=value` words); `onSavedChange` when one changed.
   */
  rewriteClosedLines(rewrite: (line: string, session: ClosedSession) => string): void {
    let changed: SessionId | null = null;
    for (const entry of this.closed) {
      for (const s of entry.sessions) {
        if (!s.restoreLine) continue;
        const line = rewrite(s.restoreLine.line, s);
        if (line === s.restoreLine.line) continue;
        s.restoreLine = { ...s.restoreLine, line };
        changed = s.id;
      }
    }
    if (changed !== null) this.onSavedChange(changed);
  }

  /** Whether a session ID is in the list of closed sessions (a reopen can bring it back). */
  isListedClosed(id: SessionId): boolean {
    return this.closed.some((entry) => entry.sessions.some((s) => s.id === id));
  }

  /**
   * `{session?, by?}`: a copy of the entry of the list of closed sessions that holds the closed
   * session `session` (`not_found`: `Closed session not found: <id>`), or without it the newest
   * entry, of kind `by` (`'window'` / `'agent'`) when given (`not_found`: `No closed session to
   * reopen`).
   */
  closedEntry(params: Params): ClosedEntry {
    return clone(this.findClosedEntry(params));
  }

  private findClosedEntry(params: Params): ClosedEntry {
    const id = optionalString(params, 'session');
    const by = params?.by;
    if (by !== undefined && by !== null && by !== 'window' && by !== 'agent') {
      throw new MindalError('invalid_params', 'by must be "window" or "agent"');
    }
    if (id !== undefined && id !== '') {
      const entry = this.closed.find((e) => e.sessions.some((s) => s.id === id));
      if (!entry) throw new MindalError('not_found', `Closed session not found: ${id}`);
      return entry;
    }
    const entry = by === 'window' || by === 'agent' ? this.closed.find((e) => e.by === by) : this.closed[0];
    if (!entry) throw new MindalError('not_found', 'No closed session to reopen');
    return entry;
  }

  /**
   * `{session?, by?}`: brings back the entry `closedEntry` finds, under its sessions' own IDs (they
   * leave the list and the retired IDs; their next close retires them again).
   * The top session goes under its saved parent when that one is live in the workspace, else to the
   * top level; among its siblings right after `prev`'s block when `prev` is still a sibling, else
   * right before `next` when it is, else last (after the parent's last descendant). Its inner
   * sessions follow it in their saved tree. Children that moved up a level when it closed alone
   * and still have the parent they moved to come back under it, as whole blocks in their saved
   * order right after it; the top then goes where the first of them was.
   * Each session comes back as a new shell: `mode: 'shell'`, no `exec`, running, no title, status
   * `idle`, an empty bar, in no split, its name made unique in the workspace (`-2` …), owner and
   * input lock kept, folded only when it has children now. Its restore line and Claude id stay
   * out (the core types the Claude resume line from the entry).
   * Emits `session.created` for each session in tree order, `session.updated` for each child moved
   * back under it, then `workspace.updated`. Returns the session named by `session`, or the top.
   */
  reopenSession(params: Params): Session {
    const entry = this.findClosedEntry(params);
    const top = entry.sessions[0]!;
    const ws = this.workspaces.get(top.workspace);
    if (!ws) throw new MindalError('not_found', `Workspace not found: ${top.workspace}`);
    this.closed = this.closed.filter((e) => e !== entry);
    for (const saved of entry.sessions) this.retired.delete(saved.id);
    const taken = new Set(ws.sessions.map((id) => this.sessions.get(id)!.name));

    const liveParent = top.parent === null ? undefined : this.sessions.get(top.parent);
    const parent = liveParent && liveParent.workspace === ws.id ? liveParent.id : null;
    const isSibling = (id: SessionId | null): id is SessionId => {
      const s = id === null ? undefined : this.sessions.get(id);
      return s !== undefined && s.workspace === ws.id && s.parent === parent;
    };
    // Moved-up children still under the parent they moved to (then `parent` is that parent).
    const adopted = [...new Set(top.movedChildren)].filter((id) => isSibling(id) && this.sessions.get(id)!.parent === top.parent);
    const blocks: SessionId[] = [];
    let index: number;
    if (adopted.length > 0) {
      index = Math.min(...adopted.map((id) => ws.sessions.indexOf(id)));
      for (const id of adopted) blocks.push(...ws.sessions.slice(ws.sessions.indexOf(id), this.blockEnd(ws, id)));
      // Every block starts at `index` or later: removing them leaves `index` in place.
      const moving = new Set(blocks);
      ws.sessions = ws.sessions.filter((id) => !moving.has(id));
    } else if (isSibling(top.prev)) index = this.blockEnd(ws, top.prev);
    else if (isSibling(top.next)) index = ws.sessions.indexOf(top.next);
    else index = parent === null ? ws.sessions.length : this.blockEnd(ws, parent);

    const at = this.now();
    const reopened = entry.sessions.map((saved, i): Session => {
      const { restoreLine: _line, claudeSession: _claude, prev: _prev, next: _next, movedChildren: _moved, ...rest } = saved;
      const name = uniqueAmong(taken, saved.name);
      taken.add(name);
      return {
        ...rest,
        workspace: ws.id,
        name,
        parent: i === 0 ? parent : saved.parent,
        mode: 'shell',
        exec: null,
        folded: false,
        state: 'running',
        exitCode: null,
        title: '',
        status: { state: 'idle', msg: null, at },
        bar: [],
        split: null,
        splitPlace: null,
        viewer: null,
        overlay: null,
      };
    });
    for (const s of reopened) {
      this.sessions.set(s.id, s);
      this.reported.set(s.id, null);
    }
    ws.sessions.splice(index, 0, ...reopened.map((s) => s.id), ...blocks);
    const moved = adopted.map((id) => this.sessions.get(id)!);
    for (const child of moved) child.parent = top.id;
    reopened.forEach((s, i) => (s.folded = entry.sessions[i]!.folded && this.hasChildren(s)));

    for (const s of reopened) this.emitEvent('session.created', s);
    for (const child of moved) this.emitEvent('session.updated', child);
    this.emitEvent('workspace.updated', ws);
    const asked = optionalString(params, 'session');
    return clone(reopened.find((s) => s.id === asked) ?? reopened[0]!);
  }

  /** The session's descendants (its helpers in the sidebar tree, at any depth) in tree order. */
  descendants(id: SessionId): SessionId[] {
    const s = this.sessions.get(id);
    const ws = s ? this.workspaces.get(s.workspace) : undefined;
    if (!ws) return [];
    return ws.sessions.slice(ws.sessions.indexOf(id) + 1, this.blockEnd(ws, id));
  }

  /**
   * Removes the session and its descendants (its block in `ws.sessions`) in reverse order: the
   * deepest and last rows first, the session itself last, each leaving its split and getting
   * `session.closed`. The window moves its selection at each `session.closed`, so this order leaves
   * it on a session outside the block in the end; on the way it can pass through sessions of the
   * block that close next (e.g. a closed row's parent, or its neighbour pane in a split), each
   * shown for a moment. Nothing moves up. Then, as `removeSession` (`finishClose`): a folded parent
   * left without children is unfolded, every session whose split fields changed gets
   * `session.updated`, and the workspace gets one `workspace.updated`.
   */
  private removeSubtree(id: SessionId): Session {
    const s = this.sessionById(id);
    // A live session is always in its workspace.
    const ws = this.workspaces.get(s.workspace)!;
    const block = ws.sessions.slice(ws.sessions.indexOf(id), this.blockEnd(ws, id));
    for (const sid of block.reverse()) {
      const closed = this.sessionById(sid);
      this.forgetSession(closed, ws);
      this.dropFromSplit(ws, sid);
      this.emitEvent('session.closed', closed);
    }
    this.finishClose(ws, s.parent, this.syncSplitFields(ws), new Set());
    return clone(s);
  }

  /**
   * The end of a close (`removeSession`, `removeSubtree`): a folded parent left without children is
   * unfolded (`session.updated`), so a child created later under it is not hidden; every other
   * session whose split fields changed gets `session.updated` (none that `updated` already got);
   * then the workspace gets `workspace.updated`.
   */
  private finishClose(ws: Workspace, parentId: SessionId | null, splitChanged: Session[], updated: Set<Session>): void {
    const parent = parentId !== null ? this.sessions.get(parentId) : undefined;
    if (parent?.folded && !this.hasChildren(parent)) {
      parent.folded = false;
      updated.add(parent);
      this.emitEvent('session.updated', parent);
    }
    for (const changed of splitChanged) if (!updated.has(changed)) this.emitEvent('session.updated', changed);
    this.emitEvent('workspace.updated', ws);
  }

  /** Drops a closed session from the Model's maps and its workspace's list; its ID is retired. */
  private forgetSession(s: Session, ws: Workspace | undefined): void {
    // Its viewer and overlay go with it (`session.closed` carries none; the core ends them there).
    s.viewer = null;
    s.overlay = null;
    this.sessions.delete(s.id);
    this.reported.delete(s.id);
    this.keptMsg.delete(s.id);
    this.barMemos.delete(s.id);
    this.claudeSessions.delete(s.id);
    this.restoreLines.delete(s.id);
    this.loadedFields.delete(s.id);
    this.letAlone.delete(s.id);
    this.changed.status.delete(s.id);
    this.changed.bar.delete(s.id);
    this.retired.add(s.id);
    if (ws) ws.sessions = ws.sessions.filter((sid) => sid !== s.id);
  }

  /**
   * Removes a session. With `updateWorkspace` (not when the whole workspace closes: its children
   * close right after, with the parent they had, and its splits go with it) its children move up
   * to its parent (or the top level) and keep their place: their blocks stay where they are, which
   * keeps the order a pre-order. It leaves its split (see `dropFromSplit`). Each child then gets
   * `session.updated`; a folded parent left without children is unfolded (`session.updated`), so a
   * child created later under it is not hidden; every other session whose split fields changed gets
   * `session.updated`; then the workspace gets `workspace.updated`.
   */
  private removeSession(id: SessionId, updateWorkspace: boolean): Session {
    const s = this.sessionById(id);
    const ws = this.workspaces.get(s.workspace);
    // A parent is always in its children's workspace.
    const children = updateWorkspace && ws ? ws.sessions.map((sid) => this.sessions.get(sid)!).filter((c) => c.parent === id) : [];
    for (const child of children) child.parent = s.parent;
    this.forgetSession(s, ws);
    if (ws && updateWorkspace) this.dropFromSplit(ws, id);
    const splitChanged = ws && updateWorkspace ? this.syncSplitFields(ws) : [];
    this.emitEvent('session.closed', s);
    const updated = new Set<Session>(children);
    for (const child of updated) this.emitEvent('session.updated', child);
    if (ws && updateWorkspace) this.finishClose(ws, s.parent, splitChanged, updated);
    return clone(s);
  }

  /** Whether a session has children. */
  private hasChildren(s: Session): boolean {
    const ws = this.workspaces.get(s.workspace);
    return ws !== undefined && ws.sessions.some((id) => this.sessions.get(id)?.parent === s.id);
  }

  /**
   * `{session, workspace?, folded}`: whether the sidebar hides the session's descendants
   * (`session.updated` on a change). A session without children stays unfolded: folding it changes
   * nothing, so a child created later is not hidden.
   */
  foldSession(params: Params): Session {
    const s = this.findSession(params);
    const asked = params?.folded;
    if (typeof asked !== 'boolean') throw new MindalError('invalid_params', 'folded must be true or false');
    const folded = asked && this.hasChildren(s);
    if (s.folded !== folded) {
      s.folded = folded;
      this.emitEvent('session.updated', s);
    }
    return clone(s);
  }

  // -------------------------------------------------------------------------------------------
  // Statuses and input lock

  /**
   * `{session, workspace?, state, msg?, keepMsg?}`: sets the status and the `reported` value.
   * The message follows `nextStatusMsg` (`keepMsg`: a hook's report, which keeps the current or
   * the kept-aside message); the kept-aside message is dropped.
   */
  setStatus(params: Params, cause?: ChangeCause): Session {
    const s = this.findSession(params);
    const state = params?.state;
    if (typeof state !== 'string' || !(STATUS_STATES as readonly string[]).includes(state)) {
      throw new MindalError('invalid_params', `state must be one of: ${STATUS_STATES.join(', ')}`);
    }
    const keepMsg = params?.keepMsg;
    if (keepMsg !== undefined && typeof keepMsg !== 'boolean') throw new MindalError('invalid_params', 'keepMsg must be a boolean');
    const given = optionalString(params, 'msg');
    const msg = nextStatusMsg(s.status, this.keptMsg.get(s.id) ?? null, state as StatusState, given, keepMsg === true);
    this.keptMsg.delete(s.id);
    this.changeStatus(s, { shown: { state: state as StatusState, msg }, reported: state as StatusState }, cause);
    return clone(s);
  }

  /**
   * The one place that changes the status a session shows or what was last reported for it, but for
   * its start and `adoptSession`. A report from before this Mindal is no news: `session.updated`
   * comes first (see `adoptSession`).
   */
  private changeStatus(s: Session, to: { shown?: Pick<SessionStatus, 'state' | 'msg'>; reported?: StatusState | null }, cause?: ChangeCause): void {
    this.noteChange(s.id, 'status', cause);
    if (to.reported !== undefined) this.reported.set(s.id, to.reported);
    const kept = typeof cause === 'object' ? cause : undefined;
    if (to.shown) s.status = { ...to.shown, at: kept ? Math.floor(kept.at / 1000) : this.now() };
    this.onKeptChange(s.id);
    if (!to.shown) return;
    if (kept && !kept.isLive) this.emitEvent('session.updated', s);
    this.emitEvent('session.status', s);
  }

  /**
   * Notes when a status or a bar was changed: a kept report by its own time, so that the next of
   * several is not taken for an older one. One from before the start is not noted: their order is
   * that of their files.
   */
  private noteChange(id: SessionId, what: 'status' | 'bar', cause?: ChangeCause): void {
    if (cause === undefined) this.changed[what].set(id, this.nowMs());
    else if (cause !== 'ended' && cause.isLive) this.changed[what].set(id, cause.at);
  }

  /**
   * Whether a session's status, or its bar, was changed after a kept report was made. For one from
   * before the start that is any change since, whatever the clock said then. One at the same time as
   * the change came after it: a program makes a report when its last one is there.
   */
  isOutdated(id: SessionId, what: 'status' | 'bar', { at, isLive }: KeptAt): boolean {
    const changed = this.changed[what].get(id);
    return changed !== undefined && (!isLive || at < changed);
  }

  /** `{session, workspace?}`: the user opened the session; `blocked`/`done` → `idle`. */
  markSeen(params: Params): Session {
    const s = this.findSession(params);
    this.resetSeen(s);
    return clone(s);
  }

  /**
   * An agent wrote to or pressed a key in the session (`session.write` / `session.press`):
   * clears `reported` and resets `blocked`/`done` → `idle`.
   */
  agentInput(id: SessionId): Session {
    const s = this.sessionById(id);
    this.changeStatus(s, { reported: null });
    this.resetSeen(s);
    return clone(s);
  }

  /**
   * The session's command line ended (the shell's own end of the line): its kept-aside message
   * goes, so a later program (a `claude` started again after one that was killed without its
   * `idle` hook) never brings it back. The UserPromptSubmit hook clears it too, but only when
   * `status set --hook` read the hook's JSON in time; without it the CLI sends `keepMsg`, and this
   * is the fallback.
   */
  dropKeptMsg(id: SessionId): void {
    if (this.keptMsg.delete(id)) this.onKeptChange(id);
  }

  /**
   * `blocked`/`done` → `idle`. A `blocked` session's message is put aside for the next `keepMsg`
   * report (its turn goes on after the answer); a `done` session's message goes. An entry exists
   * only while the session is `idle` after such a reset (every `setStatus` drops it), so a
   * `done` session never has one here. The hooks report one permission prompt twice: the second
   * `blocked` report brings the kept message back, and its reset puts it aside again.
   */
  private resetSeen(s: Session): void {
    if (!SEEN_RESETS.has(s.status.state)) return;
    if (s.status.state === 'blocked' && s.status.msg) this.keptMsg.set(s.id, s.status.msg);
    this.changeStatus(s, { shown: { state: 'idle', msg: null } });
  }

  /** `{session, workspace?, userInput}`; sessions owned by the user are always unlocked. */
  setUserInput(params: Params): Session {
    const s = this.findSession(params);
    const value = params?.userInput;
    if (value !== 'locked' && value !== 'unlocked') {
      throw new MindalError('invalid_params', 'userInput must be "locked" or "unlocked"');
    }
    if (value === 'locked' && s.owner === 'user') {
      throw new MindalError('invalid_params', 'A session owned by the user cannot be locked');
    }
    if (s.userInput !== value) {
      s.userInput = value as UserInput;
      this.onKeptChange(s.id);
      this.emitEvent('session.updated', s);
    }
    return clone(s);
  }

  // -------------------------------------------------------------------------------------------
  // Bars

  /**
   * `{session, workspace?, items, memo?, claudeSession?}`: the session's bar (`parseBarItems` checks and
   * normalizes the items; `[]` clears it). Emits `session.bar` only when the items changed: Claude
   * Code reports after every message, mostly the same line. An exited session keeps an empty bar
   * (`setExited` cleared it): items for it are refused with `exited`, as `write` is (a status line
   * run still in flight when the process exits arrives too late); `[]` is accepted.
   * `memo` is any JSON value of at most `MAX_BAR_MEMO_BYTES` serialized, kept with the session for
   * `getBar` (never shown, sent or saved): replaced on every call, removed when absent or null and
   * whenever the bar is cleared (`[]`, exit).
   * `claudeSession` is internal to `bar report`: only a UUID is accepted, it is ignored for an exited
   * session, and it is kept separately from `memo` (not dropped when the bar or memo is cleared);
   * `null` clears it (the core's routed background reports).
   */
  setBar(params: Params, cause?: ChangeCause): Session {
    const s = this.findSession(params);
    const items = parseBarItems(params?.items);
    const memo = barMemo(params?.memo);
    if (s.state === 'exited' && items.length > 0) {
      throw new MindalError('exited', `Session ${s.id} has exited`);
    }
    if (memo === undefined || items.length === 0) this.barMemos.delete(s.id);
    else this.barMemos.set(s.id, memo);
    // Internal param of `bar report`: a valid UUID sets, null clears, anything else (or absent) leaves as is.
    if (params?.claudeSession === null) this.setClaudeSession(s.id, null);
    else if (isClaudeSessionId(params?.claudeSession) && s.state !== 'exited') this.setClaudeSession(s.id, params.claudeSession);
    this.noteChange(s.id, 'bar', cause);
    const isNew = JSON.stringify(items) !== JSON.stringify(s.bar);
    s.bar = items;
    this.onKeptChange(s.id);
    if (isNew) this.emitEvent('session.bar', s);
    return clone(s);
  }

  /**
   * Sets (a UUID, the latest report: it moves to the end of the report order) or clears (null) the
   * Claude Code session id of a running session; `onSavedChange` when it changed.
   */
  setClaudeSession(id: SessionId, claudeId: string | null): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const loaded = this.loadedFields.get(id);
    if (loaded) loaded.claudeId = false;
    const before = this.claudeSessions.get(id);
    this.claudeSessions.delete(id);
    if (claudeId !== null && isClaudeSessionId(claudeId) && s.state !== 'exited') this.claudeSessions.set(id, claudeId);
    if (this.claudeSessions.get(id) === before) return;
    this.onSavedChange(id);
    this.onKeptChange(id);
  }

  /** The Claude Code session id a session last reported or its `claude` line named, or null. */
  claudeSessionOf(id: SessionId): string | null {
    return this.claudeSessions.get(id) ?? null;
  }

  /**
   * Sets (a kept command line started) or clears (it ended) the line a restart types again into a
   * running session; `onSavedChange` when it changed.
   */
  setRestoreLine(id: SessionId, restoreLine: RestoreLine | null): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const loaded = this.loadedFields.get(id);
    if (loaded) loaded.line = false;
    const before = this.restoreLines.get(id);
    if (restoreLine === null || s.state === 'exited') {
      if (!before) return;
      this.restoreLines.delete(id);
    } else {
      if (before && before.line === restoreLine.line && before.cwd === restoreLine.cwd) return;
      this.restoreLines.set(id, { line: restoreLine.line, cwd: restoreLine.cwd });
    }
    this.onSavedChange(id);
    this.onKeptChange(id);
  }

  /**
   * Whether a session's restore line (`line`) or Claude id (`claudeId`) is still the one the saved
   * state held at startup: nothing set it since (see `loadedFields`).
   */
  isLoaded(id: SessionId, field: 'line' | 'claudeId'): boolean {
    return this.loadedFields.get(id)?.[field] ?? false;
  }

  /** The command line a restart would type again into a session, or null. */
  restoreLineOf(id: SessionId): RestoreLine | null {
    const line = this.restoreLines.get(id);
    return line ? { ...line } : null;
  }

  /** Every Mindal session that holds this Claude session id, the most recently reported last. */
  findClaudeSessions(claudeId: string): SessionId[] {
    const found: SessionId[] = [];
    for (const [sid, cid] of this.claudeSessions) if (cid.toLowerCase() === claudeId.toLowerCase()) found.push(sid);
    return found;
  }

  /** `{session, workspace?}`: the session's bar items and the `memo` of its last `setBar` (null when none). */
  getBar(params: Params): { items: BarItem[]; memo: unknown } {
    const s = this.findSession(params);
    return { items: clone(s.bar), memo: this.barMemos.has(s.id) ? clone(this.barMemos.get(s.id)) : null };
  }

  // -------------------------------------------------------------------------------------------
  // Viewers (a page shown over a session's terminal; live only, never saved)

  /**
   * `{session, workspace?, kind, target, js?}`: shows a page over the session's terminal (an exited
   * session too: its terminal still shows its output). The core checks the target first (the
   * file exists, the URL's scheme, a refused origin); here only the shape: `kind` one of
   * `VIEWER_KINDS`, `target` not empty, `js` a boolean and true only for `html`. The same target
   * with the same `js` keeps the viewer with `revision + 1` (the page is loaded again); anything
   * else replaces it with a new viewer at revision 1. Emits `session.viewer`.
   */
  openViewer(params: Params): Session {
    const s = this.findSession(params);
    const kind = params?.kind;
    if (typeof kind !== 'string' || !(VIEWER_KINDS as readonly string[]).includes(kind)) {
      throw new MindalError('invalid_params', `kind must be one of: ${VIEWER_KINDS.join(', ')}`);
    }
    const target = requiredString(params, 'target');
    const js = params?.js ?? false;
    if (typeof js !== 'boolean') throw new MindalError('invalid_params', 'js must be true or false');
    if (js && kind !== 'html') throw new MindalError('invalid_params', 'js applies to HTML files only');
    const current = s.viewer;
    s.viewer =
      current && current.kind === kind && current.target === target && current.js === js
        ? { ...current, revision: current.revision + 1 }
        : { kind: kind as ViewerKind, target, js, revision: 1 };
    this.emitEvent('session.viewer', s);
    return clone(s);
  }

  /**
   * `{session, workspace?}`: closes the session's viewer (`session.viewer`). A session without one
   * is returned unchanged, with no event: an agent that closes its viewer after the user did must
   * not fail.
   */
  closeViewer(params: Params): Session {
    const s = this.findSession(params);
    if (s.viewer !== null) {
      s.viewer = null;
      this.emitEvent('session.viewer', s);
    }
    return clone(s);
  }

  /**
   * The page a session's viewer shows should be loaded again (its file changed): `revision + 1`
   * and `session.viewer`. Nothing happens when the session is gone or its viewer no longer shows
   * `target` (it changed meanwhile).
   */
  bumpViewer(id: SessionId, target: string): void {
    const s = this.sessions.get(id);
    if (!s?.viewer || s.viewer.target !== target) return;
    s.viewer = { ...s.viewer, revision: s.viewer.revision + 1 };
    this.emitEvent('session.viewer', s);
  }

  /**
   * The sessions with a viewer, in sidebar order: each one's kind and target, without cloning the
   * sessions (main asks at every navigation of a viewer frame).
   */
  openViewers(): Array<{ session: SessionId; kind: ViewerKind; target: string }> {
    const found: Array<{ session: SessionId; kind: ViewerKind; target: string }> = [];
    for (const ws of this.workspaces.values()) {
      for (const id of ws.sessions) {
        const viewer = this.sessions.get(id)?.viewer;
        if (viewer) found.push({ session: id, kind: viewer.kind, target: viewer.target });
      }
    }
    return found;
  }

  // -------------------------------------------------------------------------------------------
  // Overlays (a program over a session's terminal; live only, never saved). `Overlays` runs them.

  /** What runs over a session's terminal now (`session.overlay`). Nothing happens when the session is gone. */
  setOverlay(id: SessionId, overlay: Overlay | null): void {
    const s = this.sessions.get(id);
    if (!s || (s.overlay === null && overlay === null)) return;
    s.overlay = clone(overlay);
    this.emitEvent('session.overlay', s);
  }

  /** The app settings in use and the problems of their file. */
  getSettings(): SettingsState {
    return clone(this.settings);
  }

  /**
   * The app settings were read again (the core watches `settings.yaml`): kept and sent as
   * `settings.changed`, also when nothing changed, so every save of a file with errors shows them.
   * With `restoreOff` (the file sets `restore.enabled: false`: see `restoreTurnedOff`; a false that
   * is only the default does not count), every session's restore line is cleared (Claude ids
   * stay).
   */
  setSettings(state: SettingsState, options: { restoreOff?: boolean } = {}): void {
    this.settings = clone(state);
    if (options.restoreOff) {
      for (const id of [...this.restoreLines.keys()]) this.setRestoreLine(id, null);
      for (const [id, saved] of this.letAlone) {
        if (!saved.restoreLine) continue;
        delete saved.restoreLine;
        this.onSavedChange(id);
      }
    }
    this.emitEvent('settings.changed', this.settings);
  }

  // -------------------------------------------------------------------------------------------
  // State changes reported by the session host (unknown or closed sessions are ignored)

  setCwd(id: SessionId, cwd: string): void {
    const s = this.sessions.get(id);
    if (!s || s.cwd === cwd) return;
    s.cwd = cwd;
    this.emitEvent('session.updated', s);
  }

  setTitle(id: SessionId, title: string): void {
    const s = this.sessions.get(id);
    if (!s || s.title === title) return;
    s.title = title;
    this.emitEvent('session.updated', s);
  }

  setExited(id: SessionId, exitCode: number | null): void {
    const s = this.sessions.get(id);
    if (!s || s.state === 'exited') return;
    // The program that drew the bar is gone with the process, and nothing runs to restart.
    this.barMemos.delete(id);
    this.claudeSessions.delete(id);
    this.restoreLines.delete(id);
    this.loadedFields.delete(id);
    if (s.bar.length > 0) {
      s.bar = [];
      this.emitEvent('session.bar', s);
    }
    s.state = 'exited';
    s.exitCode = exitCode;
    this.emitEvent('session.exited', s);
  }

  /**
   * The session's process is there, or may be, and cannot be used: it is shown as exited, and the
   * saved state still says what it was, for the start that can use the process or knows that it is
   * gone. A close removes both.
   */
  setLetAlone(id: SessionId): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const { state, exitCode, restoreLine, claudeSession } = this.savedSession(clone(s));
    this.letAlone.set(id, { state, exitCode, ...(restoreLine && { restoreLine }), ...(claudeSession && { claudeSession }) });
    this.setExited(id, null);
  }

  // -------------------------------------------------------------------------------------------
  // Sessions whose process went on without Mindal

  /** What the session's process is to keep of it for the next Mindal; null for an unknown session. */
  kept(id: SessionId): KeptFields | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    return clone({
      status: s.status,
      reported: this.getReported(id),
      keptMsg: this.keptMsg.get(id) ?? null,
      bar: s.bar,
      memo: this.barMemos.get(id),
      userInput: s.userInput,
      restoreLine: this.restoreLines.get(id) ?? null,
      claudeSession: this.claudeSessionOf(id),
    });
  }

  /**
   * A session of the saved state goes on with the process that held it before: what that kept takes
   * the place of what `load` gave the session. Its line and Claude id are no longer the loaded ones
   * (`isLoaded`: nobody types them again), unless `adopted` says so. `session.updated` comes first, so that a listener sees
   * no change of the status in the `session.status` after it: it is no news.
   */
  adoptSession(id: SessionId, adopted: AdoptedSession): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const wasRunning = s.state === 'running';
    const { status, reported, keptMsg, bar, memo, userInput, restoreLine, claudeSession, state, exitCode, title, isLoaded } = clone(adopted);
    s.state = state;
    s.exitCode = exitCode;
    s.title = title;
    if (status) s.status = status;
    if (userInput && s.owner !== 'user') s.userInput = userInput;
    this.reported.set(id, reported);
    if (isLoaded) this.loadedFields.set(id, { line: true, claudeId: true });
    else this.loadedFields.delete(id);
    for (const map of [this.keptMsg, this.barMemos, this.claudeSessions, this.restoreLines]) map.delete(id);
    if (keptMsg !== null) this.keptMsg.set(id, keptMsg);
    if (state === 'running') {
      s.bar = bar;
      if (memo !== undefined && bar.length > 0) this.barMemos.set(id, memo);
      if (claudeSession !== null) this.claudeSessions.set(id, claudeSession);
      if (restoreLine) this.restoreLines.set(id, restoreLine);
    }
    this.emitEvent('session.updated', s);
    this.emitEvent('session.status', s);
    if (s.bar.length > 0) this.emitEvent('session.bar', s);
    if (wasRunning && state === 'exited') this.emitEvent('session.exited', s);
  }

  /**
   * A session that is not in the saved state, but whose process is there (the state was lost, or not
   * saved when it was made or reopened): it comes back at the end of the first workspace, which
   * is made if there is none, owned by the user. Its name gets a number when it is taken. The state may
   * still call it closed, when its reopen could not be saved: it leaves its entry (`withoutFound`).
   */
  addFoundSession(found: Pick<Session, 'id' | 'name' | 'cwd' | 'mode' | 'exec' | 'shell'>): void {
    if (this.sessions.has(found.id)) return;
    const first = [...this.workspaces.values()][0] ?? this.workspaces.get(this.createWorkspace({ name: 'default', cwd: this.defaultCwd }).id)!;
    this.retired.delete(found.id);
    this.closed = this.closed.map((entry) => withoutFound(entry, found.id)).filter((entry) => entry.sessions.length > 0);
    const session: Session = {
      ...found,
      workspace: first.id,
      name: this.uniqueName(first, found.name),
      owner: 'user',
      parent: null,
      folded: false,
      userInput: 'unlocked',
      state: 'running',
      exitCode: null,
      title: '',
      status: { state: 'idle', msg: null, at: this.now() },
      bar: [],
      split: null,
      splitPlace: null,
      viewer: null,
      overlay: null,
    };
    this.sessions.set(session.id, session);
    this.reported.set(session.id, null);
    first.sessions.push(session.id);
    this.emitEvent('session.created', session);
    this.emitEvent('workspace.updated', first);
  }

  // -------------------------------------------------------------------------------------------

  /**
   * Sends the event to every listener. A listener that throws is reported and skipped: the
   * operation is already done, so its caller and the other listeners are not affected.
   * An event raised by a listener (e.g. the SessionHost reporting a missing cwd or a failed spawn
   * while it starts a session on `session.created`) is queued and sent once the current event
   * has reached every listener, so every listener sees the events in the order they happened.
   */
  private emitEvent<E extends EventName>(event: E, data: EventData<E>): void {
    // TypeScript cannot relate the generic `E` to the `EventMessage` union: one cast here.
    this.pending.push({ event, data: clone(data) } as EventMessage);
    if (this.sending) return;
    this.sending = true;
    try {
      for (let message = this.pending.shift(); message; message = this.pending.shift()) this.send(message);
    } finally {
      this.sending = false;
    }
  }

  private send(message: EventMessage): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(message);
      } catch (error) {
        try {
          this.onListenerError(error, message);
        } catch {
          // The reporter itself failed: nothing more can be done without breaking the operation.
        }
      }
    }
  }
}
