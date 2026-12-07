// Model: workspaces, sessions, operations, events and name resolution.
// The single source of truth shared by the window and the agent API. It holds state only:
// processes are the SessionHost's job, which follows the model's events (e.g. `session.closed`)
// and reports changes back (`setCwd`, `setTitle`, `setExited`).
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { isId, newId } from './ids';
import { splitShellWords } from './shell';
import { mergeWindow, NO_USAGE, toUsageWindow } from './usage';
import {
  MindalError,
  STATUS_STATES,
  type EventData,
  type EventMessage,
  type EventName,
  type Session,
  type SessionId,
  type StatusState,
  type Usage,
  type UsageWindow,
  type UserInput,
  type Workspace,
  type WorkspaceId,
} from './protocol';

export type Params = Record<string, unknown> | undefined;

/** A session as it is saved: everything but its status (statuses are not persisted). */
export type SavedSession = Omit<Session, 'status'>;

/** The model's persistent state: what `state.json` holds. */
export interface ModelState {
  /** Workspaces in sidebar order, each listing its sessions in order. */
  workspaces: Workspace[];
  /** Sessions in sidebar order. */
  sessions: SavedSession[];
  /** IDs of closed workspaces and sessions, never handed out again. */
  retiredIds: string[];
  /** The last Claude usage reported (absent until the first report). */
  usage?: Usage;
}

export interface ModelOptions {
  /** Workspace cwd when the caller gives none (the window); defaults to the home folder. */
  defaultCwd?: string;
  /** Current time in seconds; overridable for tests. */
  now?: () => number;
  /** IDs used by earlier, already closed workspaces and sessions: never handed out again. */
  retiredIds?: Iterable<string>;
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

function clone<T>(value: T): T {
  return structuredClone(value);
}

// ---------------------------------------------------------------------------------------------
// Parameter helpers

function optionalString(params: Params, key: string): string | undefined {
  const value = params?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new MindalError('invalid_params', `${key} must be a string`);
  return value;
}

function requiredString(params: Params, key: string, what = key): string {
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

function optionalCwd(params: Params): string | undefined {
  const cwd = optionalString(params, 'cwd');
  if (cwd === undefined || cwd === '') return undefined;
  if (!isAbsolute(cwd)) throw new MindalError('invalid_params', `cwd must be an absolute path: ${cwd}`);
  return cwd;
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

// ---------------------------------------------------------------------------------------------

export class Model {
  private readonly listeners = new Set<EventListener>();
  private readonly workspaces = new Map<WorkspaceId, Workspace>();
  private readonly sessions = new Map<SessionId, Session>();
  /** Last status set by `setStatus` since the agent's last `write`/`press` (null when none). */
  private readonly reported = new Map<SessionId, StatusState | null>();
  /**
   * IDs of closed workspaces and sessions, never pruned: an agent may still hold one, and it must
   * never name a new session. Grows by one short ID per close (about 14 bytes of `state.json`,
   * some 0.5 MB after 36,000 closes), which the debounced state save writes in full.
   */
  private readonly retired = new Set<string>();
  private usage: Usage = clone(NO_USAGE);
  private readonly defaultCwd: string;
  private readonly now: () => number;
  private readonly onListenerError: (error: unknown, message: EventMessage) => void;
  /** Events raised while an event is being sent: they go out after it (see `emitEvent`). */
  private readonly pending: EventMessage[] = [];
  private sending = false;

  constructor(options: ModelOptions = {}) {
    this.defaultCwd = options.defaultCwd ?? homedir();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    for (const id of options.retiredIds ?? []) this.retired.add(id);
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

  /** True if the ID is used by a live or an earlier closed workspace or session. */
  isIdTaken(id: string): boolean {
    return this.workspaces.has(id) || this.sessions.has(id) || this.retired.has(id);
  }

  retiredIds(): string[] {
    return [...this.retired];
  }

  /**
   * Fills an empty model with a saved state (restore at startup), without events. Every session
   * starts with the status `idle`. The state must be consistent (see `parseSavedState`).
   */
  load(state: ModelState): void {
    if (this.workspaces.size > 0 || this.sessions.size > 0) throw new Error('Model.load needs an empty model');
    for (const id of state.retiredIds) this.retired.add(id);
    if (state.usage) this.usage = clone(state.usage);
    const at = this.now();
    for (const ws of state.workspaces) this.workspaces.set(ws.id, clone(ws));
    for (const saved of state.sessions) {
      this.sessions.set(saved.id, { ...clone(saved), status: { state: 'idle', msg: null, at } });
      this.reported.set(saved.id, null);
    }
  }

  /**
   * The persistent state: workspaces and sessions (without statuses) in order, the retired IDs,
   * and the Claude usage once one was reported.
   */
  exportState(): ModelState {
    const sessions = this.listSessions().map(({ status: _status, ...saved }) => saved);
    const state: ModelState = { workspaces: this.listWorkspaces(), sessions, retiredIds: this.retiredIds() };
    if (this.usage.at !== null) state.usage = this.getUsage();
    return state;
  }

  // -------------------------------------------------------------------------------------------
  // Claude usage

  /** The Claude subscription limits last reported (`usage.get`). */
  getUsage(): Usage {
    return clone(this.usage);
  }

  /**
   * `usage.report {fiveHour?, sevenDay?}`: windows from a Claude Code status line, each
   * `{usedPercentage, resetsAt}` (percent 0–100, Unix seconds). Each is merged into the kept one
   * (`mergeWindow`: a stale report never takes the usage back); `at` becomes now. Emits
   * `usage.updated` and returns the usage.
   */
  reportUsage(params: Params): Usage {
    const window = (key: 'fiveHour' | 'sevenDay'): UsageWindow | undefined => {
      const value = params?.[key];
      if (value === undefined || value === null) return undefined;
      const parsed = toUsageWindow(value);
      if (!parsed) throw new MindalError('invalid_params', `${key} must be {usedPercentage, resetsAt} with numbers`);
      return parsed;
    };
    const fiveHour = window('fiveHour');
    const sevenDay = window('sevenDay');
    if (!fiveHour && !sevenDay) throw new MindalError('invalid_params', 'fiveHour or sevenDay is required');
    const now = this.now();
    this.usage = {
      fiveHour: fiveHour ? mergeWindow(this.usage.fiveHour, fiveHour, now) : this.usage.fiveHour,
      sevenDay: sevenDay ? mergeWindow(this.usage.sevenDay, sevenDay, now) : this.usage.sevenDay,
      at: now,
    };
    this.emitEvent('usage.updated', this.usage);
    return this.getUsage();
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
    const ws: Workspace = { id, name, cwd, sessions: [] };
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

  /** `{workspace}`: closes its sessions (`session.closed` each), then `workspace.closed`. */
  closeWorkspace(params: Params): Workspace {
    const ws = this.findWorkspace(params?.workspace);
    const closed = clone(ws); // `workspace.closed` carries the workspace as it was
    for (const id of [...ws.sessions]) this.removeSession(id, false);
    this.workspaces.delete(ws.id);
    this.retired.add(ws.id);
    this.emitEvent('workspace.closed', closed);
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
   * `{workspace, name?, cwd?, exec?, owner?}`. A given name already used in the workspace is
   * rejected (as by rename). Defaults: cwd from the workspace; name `shell` or the program's
   * basename, suffixed `-2`, `-3` … when taken in the workspace; owner = the given caller session
   * if it exists, else `user`; input locked iff the owner is not the user.
   */
  createSession(params: Params): Session {
    const ws = this.findWorkspace(params?.workspace);
    const execRaw = optionalString(params, 'exec');
    const exec = execRaw !== undefined && execRaw.trim() !== '' ? execRaw : null;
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
    const owner = ownerParam !== undefined && this.sessions.has(ownerParam) ? ownerParam : 'user';

    const id = newId('s', (candidate) => this.isIdTaken(candidate));
    const session: Session = {
      id,
      workspace: ws.id,
      name,
      cwd,
      mode: exec ? 'exec' : 'shell',
      exec,
      owner,
      userInput: owner === 'user' ? 'unlocked' : 'locked',
      state: 'running',
      exitCode: null,
      title: '',
      status: { state: 'idle', msg: null, at: this.now() },
    };
    this.sessions.set(id, session);
    this.reported.set(id, null);
    ws.sessions.push(id);
    this.emitEvent('session.created', session);
    this.emitEvent('workspace.updated', ws);
    return clone(session);
  }

  private uniqueName(ws: Workspace, base: string, except?: SessionId): string {
    const taken = new Set(ws.sessions.filter((id) => id !== except).map((id) => this.sessions.get(id)!.name));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const name = `${base}-${n}`;
      if (!taken.has(name)) return name;
    }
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
    this.emitEvent('session.updated', s);
    return clone(s);
  }

  /** `{session, workspace?}`: removes the session (`session.closed`, then `workspace.updated`). */
  closeSession(params: Params): Session {
    const s = this.findSession(params);
    return this.removeSession(s.id, true);
  }

  private removeSession(id: SessionId, updateWorkspace: boolean): Session {
    const s = this.sessionById(id);
    const ws = this.workspaces.get(s.workspace);
    this.sessions.delete(id);
    this.reported.delete(id);
    this.retired.add(id);
    if (ws) ws.sessions = ws.sessions.filter((sid) => sid !== id);
    this.emitEvent('session.closed', s);
    if (ws && updateWorkspace) this.emitEvent('workspace.updated', ws);
    return clone(s);
  }

  // -------------------------------------------------------------------------------------------
  // Statuses and input lock

  /** `{session, workspace?, state, msg?}`: sets the status and the `reported` value. */
  setStatus(params: Params): Session {
    const s = this.findSession(params);
    const state = params?.state;
    if (typeof state !== 'string' || !(STATUS_STATES as readonly string[]).includes(state)) {
      throw new MindalError('invalid_params', `state must be one of: ${STATUS_STATES.join(', ')}`);
    }
    const msg = optionalString(params, 'msg') ?? null;
    s.status = { state: state as StatusState, msg, at: this.now() };
    this.reported.set(s.id, state as StatusState);
    this.emitEvent('session.status', s);
    return clone(s);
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
    this.reported.set(id, null);
    this.resetSeen(s);
    return clone(s);
  }

  private resetSeen(s: Session): void {
    if (!SEEN_RESETS.has(s.status.state)) return;
    s.status = { state: 'idle', msg: null, at: this.now() };
    this.emitEvent('session.status', s);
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
      this.emitEvent('session.updated', s);
    }
    return clone(s);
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
    s.state = 'exited';
    s.exitCode = exitCode;
    this.emitEvent('session.exited', s);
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
