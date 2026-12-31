// state.json (atomic, debounced writes), history snapshots and corrupt-file handling.
// Data folder layout: `<dataDir>/state.json`, `<dataDir>/history/<sessionId>.snap`.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { atomicWrite, atomicWriteAsync } from './atomic-write';
import { isClaudeSessionId } from './claude-id';
import { isId } from './ids';
import { localTimeParts } from './local-time';
import {
  MAX_CLOSED_PER_KIND,
  nameProblem,
  treeOrder,
  type ClosedBy,
  type ClosedEntry,
  type ClosedSession,
  type ModelState,
  type RestoreLine,
  type SavedSession,
} from './model';
import { equalSizes, isObject, normalizeSizes, type Split, type Workspace } from './protocol';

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
  /**
   * The file could not be used: it was copied to `copy`, the history folder (if any) was moved to
   * `historyCopy` next to it, and the caller starts like a first launch.
   */
  | { kind: 'corrupt'; copy: string; historyCopy: string | null; reason: string };

/**
 * Writes a file atomically (see `atomicWrite`), creating its folder: files are readable by the
 * user only, new folders `0700`.
 */
export function writeFileAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomicWrite(path, data, 0o600);
}

/** `writeFileAtomic` without blocking the event loop (see `atomicWriteAsync`). */
export async function writeFileAtomicAsync(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWriteAsync(path, data, 0o600);
}

// ---------------------------------------------------------------------------------------------
// Validation

class InvalidState extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvalidState(message);
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

const isWorkspaceId = (value: unknown): value is string => isString(value) && isId('ws', value);
const isSessionId = (value: unknown): value is string => isString(value) && isId('s', value);
/** A name the Model would accept (IDs and names are used in lookups; IDs also in file names). */
const isName = (value: unknown): value is string => isString(value) && nameProblem(value) === null;
const isCwd = (value: unknown): value is string => isString(value) && isAbsolute(value);

function parseWorkspace(value: unknown, index: number): Workspace {
  check(isObject(value), `workspaces[${index}] is not an object`);
  const { id, name, cwd, sessions } = value;
  check(isWorkspaceId(id), `workspaces[${index}].id is invalid`);
  check(isName(name), `workspace ${id}: name is invalid`);
  check(isCwd(cwd), `workspace ${id}: cwd is invalid`);
  check(isStringArray(sessions), `workspace ${id}: sessions is invalid`);
  return { id, name, cwd, sessions: [...sessions], splits: parseSplits(value.splits) };
}

/**
 * A workspace's saved splits (they came after 0.2.0: none when absent). Lenient: a split that is
 * not an object, has no `sp_` ID or no list of session IDs is dropped, never making the file
 * corrupt; `checkSplits` then checks them against the sessions. Sizes that are not one number
 * above 0 per session are replaced by equal widths.
 */
function parseSplits(value: unknown): Split[] {
  if (!Array.isArray(value)) return [];
  const splits: Split[] = [];
  for (const v of value) {
    if (!isObject(v) || !isString(v.id) || !isId('sp', v.id) || !Array.isArray(v.sessions) || !v.sessions.every(isSessionId)) continue;
    const sessions = [...v.sessions];
    const sizes = Array.isArray(v.sizes) && v.sizes.length === sessions.length ? normalizeSizes(v.sizes) : null;
    splits.push({ id: v.id, sessions, sizes: sizes ?? equalSizes(sessions.length) });
  }
  return splits;
}

/**
 * Keeps in each split only the sessions listed in its workspace and in no earlier split (nor
 * earlier in the same one), with their widths (normalised again); a split left with fewer than 2
 * sessions, or with the ID of an earlier split, is dropped.
 */
function checkSplits(workspaces: Workspace[]): void {
  const seenSessions = new Set<string>();
  const seenSplits = new Set<string>();
  for (const ws of workspaces) {
    const listed = new Set(ws.sessions);
    const kept: Split[] = [];
    for (const split of ws.splits) {
      if (seenSplits.has(split.id)) continue;
      const sessions: string[] = [];
      const sizes: number[] = [];
      split.sessions.forEach((id, i) => {
        if (!listed.has(id) || seenSessions.has(id) || sessions.includes(id)) return;
        sessions.push(id);
        sizes.push(split.sizes[i]!);
      });
      if (sessions.length < 2) continue;
      seenSplits.add(split.id);
      for (const id of sessions) seenSessions.add(id);
      kept.push({ id: split.id, sessions, sizes: normalizeSizes(sizes) ?? equalSizes(sessions.length) });
    }
    ws.splits = kept;
  }
}

function parseRestoreLine(value: unknown, what: string): RestoreLine {
  check(isObject(value) && isString(value.line) && value.line !== '' && isCwd(value.cwd), `${what}: restoreLine is invalid`);
  return { line: value.line, cwd: value.cwd };
}

function parseSession(value: unknown, index: number): SavedSession {
  check(isObject(value), `sessions[${index}] is not an object`);
  const v = value;
  check(isSessionId(v.id), `sessions[${index}].id is invalid`);
  const what = `session ${v.id}`;
  check(isString(v.workspace), `${what}: workspace is invalid`);
  check(isName(v.name), `${what}: name is invalid`);
  check(isCwd(v.cwd), `${what}: cwd is invalid`);
  check(v.mode === 'shell' || v.mode === 'exec', `${what}: mode is invalid`);
  check(v.exec === null || isString(v.exec), `${what}: exec is invalid`);
  // The owner may be a closed session: its ID stays retired, never reused.
  check(v.owner === 'user' || isSessionId(v.owner), `${what}: owner is invalid`);
  check(v.userInput === 'locked' || v.userInput === 'unlocked', `${what}: userInput is invalid`);
  check(v.state === 'running' || v.state === 'exited', `${what}: state is invalid`);
  check(v.exitCode === null || (typeof v.exitCode === 'number' && Number.isInteger(v.exitCode)), `${what}: exitCode is invalid`);
  check(v.title === undefined || isString(v.title), `${what}: title is invalid`);
  // `parent` and `folded` came with 0.2.0: a 0.1.1 file has neither (a top-level, unfolded session).
  check(v.parent === undefined || v.parent === null || isSessionId(v.parent), `${what}: parent is invalid`);
  check(v.folded === undefined || typeof v.folded === 'boolean', `${what}: folded is invalid`);
  // The restore line and the Claude session id came with 0.2.0 too, and only a session that has one saves it.
  // `shell` came after 0.2.0: a file without it has sessions that follow the setting. Only a shell
  // session has its own (trimmed, as the Model keeps it).
  check(
    v.shell === undefined || v.shell === null || (v.mode === 'shell' && isString(v.shell) && v.shell.trim() !== ''),
    `${what}: shell is invalid`,
  );
  const restoreLine = v.restoreLine === undefined ? undefined : parseRestoreLine(v.restoreLine, what);
  check(v.claudeSession === undefined || isClaudeSessionId(v.claudeSession), `${what}: claudeSession is invalid`);
  const saved: SavedSession = {
    id: v.id,
    workspace: v.workspace,
    name: v.name,
    cwd: v.cwd,
    mode: v.mode,
    exec: v.exec,
    shell: isString(v.shell) ? v.shell.trim() : null,
    owner: v.owner,
    parent: v.parent ?? null,
    folded: v.folded ?? false,
    userInput: v.userInput,
    state: v.state,
    exitCode: v.exitCode,
    title: v.title ?? '',
  };
  if (restoreLine !== undefined) saved.restoreLine = restoreLine;
  if (v.claudeSession !== undefined) saved.claudeSession = v.claudeSession;
  return saved;
}

/**
 * The saved list of recently closed sessions (it came after 0.2.0: empty when absent or not an
 * array). Lenient: an entry that is not valid is dropped, never making the file corrupt: its `by`
 * is not `window` / `agent`, its `at` is not a number, its `sessions` is empty or holds a session
 * that `parseSession` refuses, a `prev` / `next` / `movedChildren` that is not a session ID (list),
 * sessions of different workspaces or of a workspace the state does not have, an ID that is live or
 * already listed, a top session whose parent is in the entry, or an inner session listed before its
 * parent or whose parent is not in the entry. Inner sessions are put in tree order after the top;
 * each kind keeps its first (newest) `MAX_CLOSED_PER_KIND` entries.
 */
function parseClosed(value: unknown, workspaceIds: ReadonlySet<string>, liveIds: ReadonlySet<string>): ClosedEntry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const counts: Record<ClosedBy, number> = { window: 0, agent: 0 };
  const entries: ClosedEntry[] = [];
  for (const v of value) {
    let entry: ClosedEntry;
    try {
      entry = parseClosedEntry(v, workspaceIds);
    } catch (error) {
      if (error instanceof InvalidState) continue;
      throw error;
    }
    const ids = entry.sessions.map((s) => s.id);
    if (ids.some((id) => liveIds.has(id) || seen.has(id))) continue;
    if (++counts[entry.by] > MAX_CLOSED_PER_KIND) continue;
    for (const id of ids) seen.add(id);
    entries.push(entry);
  }
  return entries;
}

function parseClosedEntry(value: unknown, workspaceIds: ReadonlySet<string>): ClosedEntry {
  check(isObject(value), 'closed entry is not an object');
  const { by, at, sessions } = value;
  check(by === 'window' || by === 'agent', 'closed entry: by is invalid');
  check(typeof at === 'number' && Number.isFinite(at), 'closed entry: at is invalid');
  check(Array.isArray(sessions) && sessions.length > 0, 'closed entry: sessions is invalid');
  const parsed = sessions.map((s, i): ClosedSession => {
    const saved = parseSession(s, i);
    const v = s as Record<string, unknown>;
    const ref = (x: unknown): x is string | null | undefined => x === undefined || x === null || isSessionId(x);
    check(ref(v.prev) && ref(v.next), `closed session ${saved.id}: prev or next is invalid`);
    check(v.movedChildren === undefined || (Array.isArray(v.movedChildren) && v.movedChildren.every(isSessionId)), `closed session ${saved.id}: movedChildren is invalid`);
    return { ...saved, prev: v.prev ?? null, next: v.next ?? null, movedChildren: [...new Set((v.movedChildren as string[] | undefined) ?? [])] };
  });
  const top = parsed[0]!;
  check(workspaceIds.has(top.workspace), `closed session ${top.id}: unknown workspace`);
  const ids = new Set<string>();
  for (const [i, s] of parsed.entries()) {
    check(s.workspace === top.workspace, `closed session ${s.id}: another workspace`);
    check(!ids.has(s.id), `closed session ${s.id} is listed twice`);
    if (i === 0) check(s.parent === null || !parsed.some((x) => x.id === s.parent), `closed session ${s.id}: parent in its entry`);
    else check(s.parent !== null && ids.has(s.parent), `closed session ${s.id}: parent outside its entry`);
    ids.add(s.id);
  }
  const byId = new Map(parsed.map((s) => [s.id, s]));
  const order = treeOrder([...ids], (id) => (id === top.id ? null : byId.get(id)!.parent));
  return { by, at, sessions: order.map((id) => byId.get(id)!) };
}

/**
 * Checks a parsed `state.json` and returns the model state; throws (with the reason) when its
 * shape is wrong, it breaks a rule the Model keeps (ID shapes, names, absolute cwds, session
 * names unique per workspace) or it is inconsistent (sessions and workspaces must reference
 * each other). A session's parent that is not a session listed before it in the same workspace
 * is dropped (the session becomes top-level) rather than making the file corrupt, and each
 * workspace's list is then put in pre-order (each session followed by its descendants). Splits
 * naming missing, foreign or repeated sessions lose them, and are dropped when fewer than 2 are
 * left (see `checkSplits`); ended split IDs (`retiredSplitIds`) that are not `sp_` IDs are dropped.
 * The list of closed sessions is read leniently (`parseClosed`), and so are their processes
 * (`closedRuns`): an entry that is not valid is dropped.
 */
export function parseSavedState(value: unknown): ModelState {
  check(isObject(value), 'the state is not an object');
  check(value.version === STATE_VERSION, `unsupported version: ${JSON.stringify(value.version)}`);
  check(Array.isArray(value.workspaces), 'workspaces is not an array');
  check(Array.isArray(value.sessions), 'sessions is not an array');
  const retiredIds = value.retiredIds;
  check(retiredIds === undefined || (Array.isArray(retiredIds) && retiredIds.every((id) => isWorkspaceId(id) || isSessionId(id))), 'retiredIds is invalid');
  const workspaces = value.workspaces.map(parseWorkspace);
  const sessions = value.sessions.map(parseSession);

  const wsById = new Map<string, Workspace>();
  for (const ws of workspaces) {
    check(!wsById.has(ws.id), `duplicate workspace ${ws.id}`);
    wsById.set(ws.id, ws);
  }
  const sessionById = new Map<string, SavedSession>();
  for (const s of sessions) {
    check(!sessionById.has(s.id), `duplicate session ${s.id}`);
    sessionById.set(s.id, s);
    check(wsById.get(s.workspace)?.sessions.includes(s.id), `session ${s.id} is not listed in its workspace ${s.workspace}`);
  }
  const listed = new Set<string>();
  for (const ws of workspaces) {
    const names = new Set<string>();
    for (const id of ws.sessions) {
      const s = sessionById.get(id);
      check(s !== undefined && s.workspace === ws.id, `workspace ${ws.id} lists an unknown session ${id}`);
      check(!listed.has(id), `session ${id} is listed twice`);
      listed.add(id);
      check(!names.has(s.name), `workspace ${ws.id} has two sessions named ${JSON.stringify(s.name)}`);
      names.add(s.name);
    }
  }
  for (const ws of workspaces) {
    const before = new Set<string>();
    for (const id of ws.sessions) {
      const s = sessionById.get(id)!;
      if (s.parent !== null && !before.has(s.parent)) s.parent = null;
      before.add(id);
    }
    ws.sessions = treeOrder(ws.sessions, (id) => sessionById.get(id)!.parent);
  }
  // A session without children is never folded (a child created later would be hidden).
  const parents = new Set(sessions.map((s) => s.parent));
  for (const s of sessions) if (s.folded && !parents.has(s.id)) s.folded = false;
  checkSplits(workspaces);
  // Sessions in sidebar order (the workspaces' lists), whatever the order in the file.
  const ordered = workspaces.flatMap((ws) => ws.sessions.map((id) => sessionById.get(id)!));
  const state: ModelState = { workspaces, sessions: ordered, retiredIds: [...((retiredIds as string[] | undefined) ?? [])] };
  const retiredSplitIds = Array.isArray(value.retiredSplitIds) ? value.retiredSplitIds.filter((id) => isString(id) && isId('sp', id)) : [];
  if (retiredSplitIds.length > 0) state.retiredSplitIds = retiredSplitIds as string[];
  const closed = parseClosed(value.closed, new Set(wsById.keys()), new Set(sessionById.keys()));
  if (closed.length > 0) {
    state.closed = closed;
    // A closed ID stays retired; a file written by hand may miss it there.
    const retired = new Set(state.retiredIds);
    for (const entry of closed) for (const s of entry.sessions) if (!retired.has(s.id)) state.retiredIds.push(s.id);
  }
  if (isObject(value.closedRuns)) {
    const runs = Object.entries(value.closedRuns).filter((entry): entry is [string, string] => isSessionId(entry[0]) && isString(entry[1]));
    if (runs.length > 0) state.closedRuns = Object.fromEntries(runs);
  }
  return state;
}

// ---------------------------------------------------------------------------------------------

/** `20261207-153012` in local time: the suffix of a corrupt state copy. */
export function fileTimestamp(date: Date): string {
  const t = localTimeParts(date);
  return `${t.year}${t.month}${t.day}-${t.hours}${t.minutes}${t.seconds}`;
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
  private immediate: NodeJS.Immediate | null = null;
  /** `whenSaved`. */
  private savedWaiters: Array<() => void> = [];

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
   * `state.json.corrupt-<timestamp>`, the history folder is moved to `history.corrupt-<timestamp>`
   * (the snapshots belong to the corrupted state's sessions) and it is reported as `corrupt` (the
   * next save overwrites the state file).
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
      return { kind: 'corrupt', ...this.keepCorruptCopy(), reason };
    }
  }

  private keepCorruptCopy(): { copy: string; historyCopy: string | null } {
    const suffix = `.corrupt-${fileTimestamp(this.now())}`;
    let copy = `${this.statePath}${suffix}`;
    let historyCopy = `${this.historyDir}${suffix}`;
    for (let n = 2; existsSync(copy) || existsSync(historyCopy); n++) {
      copy = `${this.statePath}${suffix}-${n}`;
      historyCopy = `${this.historyDir}${suffix}-${n}`;
    }
    copyFileSync(this.statePath, copy);
    if (!existsSync(this.historyDir)) return { copy, historyCopy: null };
    try {
      renameSync(this.historyDir, historyCopy);
      return { copy, historyCopy };
    } catch (error) {
      // The snapshots stay in place; the next startup that loads a state prunes them.
      console.error('Persistence: moving the history folder aside failed:', error);
      return { copy, historyCopy: null };
    }
  }

  /** Saves the state after the debounce period (several calls in a row write once). */
  scheduleSave(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.save(), this.debounceMs);
  }

  /** Saves the state as soon as what is being done now is done: all changes in one turn of the event loop write once. */
  saveSoon(): void {
    this.immediate ??= setImmediate(() => this.save());
  }

  /** Resolves when nothing that `saveSoon` was called for waits any more: it was written, or that failed (`onError`). */
  whenSaved(): Promise<void> {
    return this.immediate ? new Promise((resolve) => this.savedWaiters.push(resolve)) : Promise.resolve();
  }

  private save(): void {
    try {
      this.saveNow();
    } catch (error) {
      this.onError(error);
    }
  }

  /** Writes the state now, instead of a save that waits. */
  saveNow(): void {
    this.cancelPendingSave();
    try {
      const saved: SavedState = { version: STATE_VERSION, ...this.options.getState() };
      writeFileAtomic(this.statePath, `${JSON.stringify(saved, null, 2)}\n`);
    } finally {
      this.releaseWaiters();
    }
  }

  private cancelPendingSave(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.immediate) clearImmediate(this.immediate);
    this.timer = this.immediate = null;
  }

  private releaseWaiters(): void {
    for (const resolve of this.savedWaiters.splice(0)) resolve();
  }

  // -------------------------------------------------------------------------------------------
  // History snapshots

  snapshotPath(id: string): string {
    return join(this.historyDir, `${id}.snap`);
  }

  /** Writes a session's snapshot without blocking the event loop. */
  saveSnapshot(id: string, data: string): Promise<void> {
    return writeFileAtomicAsync(this.snapshotPath(id), data);
  }

  /** The saved snapshot of a session, or null when there is none. */
  loadSnapshot(id: string): string | null {
    try {
      return readFileSync(this.snapshotPath(id), 'utf8');
    } catch {
      return null;
    }
  }

  /** The saved snapshot of a session, or null when there is none, read without blocking the event loop. */
  async loadSnapshotAsync(id: string): Promise<string | null> {
    try {
      return await readFile(this.snapshotPath(id), 'utf8');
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
      // `<id>.snap`, or a leftover temp file of atomic-write.ts: `<id>.snap.<pid>.tmp` (sync) or
      // `<id>.snap.<pid>-<n>.tmp` (async).
      const match = /^([^.]+)\.snap(\.\d+(?:-\d+)?\.tmp)?$/.exec(name);
      if (match && (match[2] || !kept.has(match[1]!))) rmSync(join(this.historyDir, name), { force: true });
    }
  }

  /** Drops a save that waits, without writing. */
  dispose(): void {
    this.cancelPendingSave();
    this.releaseWaiters();
  }
}
