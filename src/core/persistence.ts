// state.json (atomic, debounced writes), history snapshots and corrupt-file handling.
// Data folder layout: `<dataDir>/state.json`, `<dataDir>/history/<sessionId>.snap`.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ModelState, SavedSession } from './model';
import type { Workspace } from './protocol';

export const STATE_FILE = 'state.json';
export const HISTORY_DIR = 'history';
export const STATE_VERSION = 1;
/** Structural changes within this period are written once. */
export const SAVE_DEBOUNCE_MS = 200;

/** `state.json` on disk. */
export interface SavedState extends ModelState {
  version: typeof STATE_VERSION;
}

export type LoadResult =
  | { kind: 'missing' }
  | { kind: 'loaded'; state: ModelState }
  /** The file could not be used: it was copied to `copy` and the caller starts like a first launch. */
  | { kind: 'corrupt'; copy: string; reason: string };

/**
 * Writes a file atomically: the data goes to `<path>.tmp`, which is then renamed over `path`, so
 * a crash leaves either the old or the new content. Files are readable by the user only.
 */
export function writeFileAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Validation

class InvalidState extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvalidState(message);
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function parseWorkspace(value: unknown, index: number): Workspace {
  check(isObject(value), `workspaces[${index}] is not an object`);
  const { id, name, cwd, sessions } = value;
  check(isString(id) && id !== '', `workspaces[${index}].id is invalid`);
  check(isString(name), `workspace ${id}: name is invalid`);
  check(isString(cwd), `workspace ${id}: cwd is invalid`);
  check(isStringArray(sessions), `workspace ${id}: sessions is invalid`);
  return { id, name, cwd, sessions: [...sessions] };
}

function parseSession(value: unknown, index: number): SavedSession {
  check(isObject(value), `sessions[${index}] is not an object`);
  const v = value;
  check(isString(v.id) && v.id !== '', `sessions[${index}].id is invalid`);
  const what = `session ${v.id}`;
  check(isString(v.workspace), `${what}: workspace is invalid`);
  check(isString(v.name), `${what}: name is invalid`);
  check(isString(v.cwd), `${what}: cwd is invalid`);
  check(v.mode === 'shell' || v.mode === 'exec', `${what}: mode is invalid`);
  check(v.exec === null || isString(v.exec), `${what}: exec is invalid`);
  check(v.owner === 'user' || isString(v.owner), `${what}: owner is invalid`);
  check(v.userInput === 'locked' || v.userInput === 'unlocked', `${what}: userInput is invalid`);
  check(v.state === 'running' || v.state === 'exited', `${what}: state is invalid`);
  check(v.exitCode === null || (typeof v.exitCode === 'number' && Number.isInteger(v.exitCode)), `${what}: exitCode is invalid`);
  check(v.title === undefined || isString(v.title), `${what}: title is invalid`);
  return {
    id: v.id,
    workspace: v.workspace,
    name: v.name,
    cwd: v.cwd,
    mode: v.mode,
    exec: v.exec,
    owner: v.owner,
    userInput: v.userInput,
    state: v.state,
    exitCode: v.exitCode,
    title: v.title ?? '',
  };
}

/**
 * Checks a parsed `state.json` and returns the model state; throws (with the reason) when its
 * shape is wrong or it is inconsistent (sessions and workspaces must reference each other).
 */
export function parseSavedState(value: unknown): ModelState {
  check(isObject(value), 'the state is not an object');
  check(value.version === STATE_VERSION, `unsupported version: ${JSON.stringify(value.version)}`);
  check(Array.isArray(value.workspaces), 'workspaces is not an array');
  check(Array.isArray(value.sessions), 'sessions is not an array');
  check(value.retiredIds === undefined || isStringArray(value.retiredIds), 'retiredIds is invalid');
  const workspaces = value.workspaces.map(parseWorkspace);
  const sessions = value.sessions.map(parseSession);

  const wsById = new Map<string, Workspace>();
  for (const ws of workspaces) {
    check(!wsById.has(ws.id), `duplicate workspace ${ws.id}`);
    wsById.set(ws.id, ws);
  }
  const sessionById = new Map<string, SavedSession>();
  for (const s of sessions) {
    check(!sessionById.has(s.id) && !wsById.has(s.id), `duplicate session ${s.id}`);
    sessionById.set(s.id, s);
    check(wsById.get(s.workspace)?.sessions.includes(s.id), `session ${s.id} is not listed in its workspace ${s.workspace}`);
  }
  const listed = new Set<string>();
  for (const ws of workspaces) {
    for (const id of ws.sessions) {
      check(sessionById.get(id)?.workspace === ws.id, `workspace ${ws.id} lists an unknown session ${id}`);
      check(!listed.has(id), `session ${id} is listed twice`);
      listed.add(id);
    }
  }
  // Sessions in sidebar order (the workspaces' lists), whatever the order in the file.
  const ordered = workspaces.flatMap((ws) => ws.sessions.map((id) => sessionById.get(id)!));
  return { workspaces, sessions: ordered, retiredIds: [...(value.retiredIds ?? [])] };
}

// ---------------------------------------------------------------------------------------------

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** `20261207-153012` in local time: the suffix of a corrupt state copy. */
export function fileTimestamp(date: Date): string {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export interface PersistenceOptions {
  dataDir: string;
  /** The state to write; called when a debounced save runs. */
  getState: () => ModelState;
  /** Debounce of `scheduleSave`; default 200 ms. */
  debounceMs?: number;
  /** Current time (for the corrupt copy's name); overridable for tests. */
  now?: () => Date;
  /** Called when a debounced write fails; defaults to `console.error`. */
  onError?: (error: unknown) => void;
}

/** The state file and the history snapshots of one data folder. */
export class Persistence {
  readonly dataDir: string;
  readonly statePath: string;
  readonly historyDir: string;
  private readonly debounceMs: number;
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: PersistenceOptions) {
    this.dataDir = options.dataDir;
    this.statePath = join(options.dataDir, STATE_FILE);
    this.historyDir = join(options.dataDir, HISTORY_DIR);
    this.debounceMs = options.debounceMs ?? SAVE_DEBOUNCE_MS;
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? ((error) => console.error('Persistence: saving the state failed:', error));
  }

  /**
   * Reads `state.json`. A file that is not valid JSON or not a valid state is copied to
   * `state.json.corrupt-<timestamp>` and reported as `corrupt` (the next save overwrites it).
   */
  load(): LoadResult {
    let text: string;
    try {
      text = readFileSync(this.statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
      throw error;
    }
    try {
      return { kind: 'loaded', state: parseSavedState(JSON.parse(text)) };
    } catch (error) {
      if (!(error instanceof InvalidState) && !(error instanceof SyntaxError)) throw error;
      const reason = error instanceof SyntaxError ? `invalid JSON: ${error.message}` : error.message;
      return { kind: 'corrupt', copy: this.keepCorruptCopy(), reason };
    }
  }

  private keepCorruptCopy(): string {
    const base = `${this.statePath}.corrupt-${fileTimestamp(this.now())}`;
    let copy = base;
    for (let n = 2; existsSync(copy); n++) copy = `${base}-${n}`;
    copyFileSync(this.statePath, copy);
    return copy;
  }

  /** Saves the state after the debounce period (several calls in a row write once). */
  scheduleSave(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.saveNow();
      } catch (error) {
        this.onError(error);
      }
    }, this.debounceMs);
  }

  /** True while a debounced save is waiting. */
  get savePending(): boolean {
    return this.timer !== null;
  }

  /** Writes the state now (cancelling a waiting debounced save). */
  saveNow(): void {
    this.cancelPendingSave();
    const saved: SavedState = { version: STATE_VERSION, ...this.options.getState() };
    writeFileAtomic(this.statePath, `${JSON.stringify(saved, null, 2)}\n`);
  }

  /** Writes a waiting debounced save now; nothing when none waits. */
  flush(): void {
    if (this.timer) this.saveNow();
  }

  private cancelPendingSave(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // -------------------------------------------------------------------------------------------
  // History snapshots

  snapshotPath(id: string): string {
    return join(this.historyDir, `${id}.snap`);
  }

  saveSnapshot(id: string, data: string): void {
    writeFileAtomic(this.snapshotPath(id), data);
  }

  /** The saved snapshot of a session, or null when there is none. */
  loadSnapshot(id: string): string | null {
    try {
      return readFileSync(this.snapshotPath(id), 'utf8');
    } catch {
      return null;
    }
  }

  deleteSnapshot(id: string): void {
    rmSync(this.snapshotPath(id), { force: true });
  }

  /** Deletes the snapshots (and leftover temp files) of sessions not in `keep`. */
  pruneSnapshots(keep: Iterable<string>): void {
    const kept = new Set(keep);
    let names: string[];
    try {
      names = readdirSync(this.historyDir);
    } catch {
      return;
    }
    for (const name of names) {
      const match = /^(.+)\.snap(\.tmp)?$/.exec(name);
      if (match && (match[2] || !kept.has(match[1]!))) rmSync(join(this.historyDir, name), { force: true });
    }
  }

  /** Stops the debounce timer without writing (see `flush`). */
  dispose(): void {
    this.cancelPendingSave();
  }
}
