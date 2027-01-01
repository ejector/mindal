// startCore({dataDir, shellOverride, api, …}) wires Model + SessionHost + Persistence (and, with
// `api`, the ApiServer) and returns the dispatch function shared by the window (IPC) and the agent
// API, and `shutdown()`.
// The core follows the Model's events to drive the SessionHost (start on `session.created`, kill
// on `session.closed`) and forwards the SessionHost's reports (cwd, title, exit) to the Model. It
// also turns the shells' command starts and ends into restore lines and Claude ids in the Model,
// and at startup types the saved lines into the restored shells (`typeSavedLines`). Sessions whose
// process went on without Mindal (it crashed, was killed or got a signal) are taken on as they are
// (`adopt`): each process keeps a note for that (`noteOf`, `session-note.ts`). A closed
// session the Model lists for a reopen keeps its history in `history/<id>.snap`; `session.reopen`
// starts it again with that history, the `── reopened ·` separator and its Claude resume line.
import { randomBytes } from 'node:crypto';
import { promises as fsp, realpathSync, statSync, unwatchFile, watch, watchFile, type FSWatcher, type Stats } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ApiServer, MAX_TIMEOUT_MS, socketPathFor } from './api-server';
import { Model, programName, type ClosedEntry, type ClosedSession, type KeptAt, type ModelState, type Params, type ReopenLine, type RestoreLine, type SavedSession } from './model';
import { hasRunLine } from './command-marks';
import { isId } from './ids';
import { Overlays } from './overlays';
import { Persistence, STATE_FILE } from './persistence';
import { MindalError, SHUTTING_DOWN, type EventMessage, type Session, type SessionId, type SettingsState, type ViewerKind } from './protocol';
import type { FoundSession, SessionBackend, SessionProcess } from './session-backend';
import { encodeNote, parseNote, shortNote, type SessionNote } from './session-note';
import { HISTORY_WAIT_MS, inTime, parseOsc7, SessionHost, WRITE_TIMEOUT_MS, type HostedSession, type SessionHostOptions, type ShellStart } from './session-host';
import { choiceSearchesPath, defaultShellChoice, namesItsProgram, parseShellOverride, resolveShellChoice, runningShellKind, type ShellChoiceLookup, type ShellSpec } from './shell';
import { captureLoginEnv, type Env } from './shell-env';
import { installShellIntegration } from './shell-integration';
import { BACKGROUND, KeptReports } from './kept-reports';
import { keySequence } from './keys';
import { localTimeParts } from './local-time';
import { claudeLineId, claudeResumeLine, isClaudeAttachLine, jobControlLine, keptLine, programOf, withoutAssignments, type LineSyntax } from './restore';
import { backgroundClaudeJobs, claudeProcessCheck, claudeProjectDir, listClaudeSessions, type BackgroundClaudeJob } from './claude-sessions';
import { attachedSessions } from './claude-attach';
import { createProcessTableReader, type ProcessEntry, type ProcessTableReader } from './process-table';
import type { ClaudeSessionRow } from './types';
import { ensureSettingsFile, linkTarget, readSettingsChoice, SETTINGS_FILE, settingsPath, themeFileName, THEMES_FOLDER } from './settings';
import { DARK_THEME, type TerminalTheme } from './terminal-theme';
import { scopedPath, viewerFileUrl, viewerResponse, viewerScope, viewerUrlToken, type ViewerEntry, type ViewerResponse } from './viewer';
import { viewerKind, viewerKindError } from './viewer-target';

/** History snapshots of sessions with new output are saved this often. */
export const SNAPSHOT_INTERVAL_MS = 30_000;
/** Line written into a restored session that gets no process. */
export const RESTARTED_EXITED_LINE = 'Session exited: the app was restarted';
/** Changes to `settings.yaml` are read this long after the last one (an editor's save is several events). */
export const SETTINGS_DEBOUNCE_MS = 100;
/**
 * A shell choice's resolution (a PATH walk) is reused this long; a shell installed or removed since
 * is seen after it (or at once after a read of `settings.yaml`).
 */
export const SHELL_CACHE_MS = 5_000;
/** Sessions a routed background report was applied to are checked this often for a command that ended without OSC 133 marks. */
export const ROUTED_CHECK_MS = 2_000;
/**
 * Exit codes of a command line a signal from outside ended (128 + SIGHUP, SIGKILL, SIGTERM): its
 * restore line is kept. Not 130 (SIGINT): that is the user's Ctrl+C.
 */
export const KILLED_EXIT_CODES: ReadonlySet<number> = new Set([129, 137, 143]);
/**
 * Exit codes a shell reports for a command line the job control stopped (128 + SIGTSTP, SIGTTIN,
 * SIGTTOU of this platform: Ctrl+Z, a background read or write): the program is still alive, so
 * its restore line is kept.
 */
export const JOB_STOP_EXIT_CODES: ReadonlySet<number> = new Set(
  (['SIGTSTP', 'SIGTTIN', 'SIGTTOU'] as const).flatMap((name) => {
    const signal = (osConstants.signals as Partial<Record<string, number>>)[name];
    return signal === undefined ? [] : [128 + signal];
  }),
);
/** The exit code of `fg`/`%…` for a job that does not exist (bash's and zsh's "no such job"). */
const FG_NO_SUCH_JOB_EXIT_CODE = 1;
/**
 * A restored shell gets this long to show its first prompt (an OSC 133 A prompt mark, not the quiet
 * fallback) for its saved line; without one the line is not typed (as on a timeout).
 */
export const RESTORE_READY_TIMEOUT_MS = 60_000;
/**
 * The start waits this long for the processes that an earlier Mindal left, so that the window and
 * the first requests find the sessions as they are; one that answers later is taken on then.
 */
export const ADOPT_WAIT_MS = 1_000;
/** By then a watch that was just made has begun to report changes. */
const WATCH_BEGIN_MS = 250;
/** How often a file viewer's file is checked for a change (`fs.watchFile`'s interval). */
export const VIEWER_WATCH_INTERVAL_MS = 500;
/** How long the question before a close or a quit waits to learn what runs in the sessions. */
export const PROGRAM_CHECK_MS = 3_000;

export interface CoreOptions {
  /** The data folder (absolute): state, history, the CLI shim, shell integration, the socket. */
  dataDir: string;
  /**
   * A shell command line used as is instead of the user's login shell (tests): it stands for the
   * shell choice `default` only (another `terminal.shell` or `session.create` shell wins).
   */
  shellOverride?: string | ShellSpec;
  /** The API socket / named pipe path given to sessions (and served with `api`); default `socketPathFor(dataDir)`. */
  socketPath?: string;
  /**
   * Serve the agent API on the socket. The socket is taken before the state is loaded, so a second
   * core on the same data folder fails without touching it.
   */
  api?: boolean;
  /**
   * Runs once the socket is taken (with `api`) and before the state is loaded and sessions start,
   * e.g. to write the CLI shim only when no other core serves the data folder.
   */
  beforeStart?: () => void | Promise<void>;
  /** Home folder (the default workspace's cwd and the fallback cwd); default `os.homedir()`. */
  home?: string;
  /** Base environment of shell sessions (and the PATH a shell's bare name is looked up on after the login env's); default `process.env`. */
  shellEnv?: Record<string, string | undefined>;
  /**
   * Base environment of exec sessions, and the PATH a shell's bare name is looked up on first
   * (macOS/Linux); default: the login-shell environment, captured once.
   */
  loginEnv?: Env | Promise<Env>;
  /** Claude Code's config folder (its session files); default `CLAUDE_CONFIG_DIR` of the login-shell environment, or `<home>/.claude`. */
  claudeConfigDir?: string;
  /** Starts and finds the processes that hold the sessions (`HostBackend`, or a test's fake). */
  backend: SessionBackend;
  /** The process table (`session.route` of background Claude reports); default a cached `ps`/PowerShell reader. */
  processTable?: ProcessTableReader;
  /** Period of history snapshots for sessions with new output; default 30 s. */
  snapshotIntervalMs?: number;
  /** Period of the check that resets routed sessions whose command ended without OSC 133 marks; default 2 s. */
  routedCheckMs?: number;
  /** Debounce of state saves; default 200 ms. */
  saveDebounceMs?: number;
  /** Current time (the restart separator, the corrupt copy's name); overridable for tests. */
  now?: () => Date;
  /** Delay of re-reading `settings.yaml` after it changed; default 100 ms. */
  settingsDebounceMs?: number;
  /** How long a shell choice's resolution is reused; default `SHELL_CACHE_MS`. */
  shellCacheMs?: number;
  /**
   * Selects a session in the window (`session.select`): the app shows it, unfolding the sessions
   * above it. Without it (run-core) `session.select` fails with `Mindal has no window`.
   */
  onSelect?: (session: SessionId) => void;
  /**
   * Origins a viewer never shows (`view.open` refuses them): main passes the app page's own origin
   * under `npm run dev` (the Vite dev server), so no viewer page shares it.
   */
  refusedViewerOrigins?: readonly string[];
  /** How often a file viewer's file is checked for a change; default `VIEWER_WATCH_INTERVAL_MS`. */
  viewerWatchIntervalMs?: number;
  /** Further SessionHost settings (readiness and kill timings in tests). */
  host?: Partial<Pick<SessionHostOptions, 'cols' | 'rows' | 'killGraceMs' | 'readyQuietMs' | 'integratedReadyQuietMs' | 'promptSettleMs' | 'execReadyMaxMs' | 'platform'>>;
}

/**
 * What a shutdown does with the sessions' programs: `stop` ends them, `leave` lets those that run go
 * on for the next Mindal, `leaveFound` only those that this Mindal found running at its start (it
 * could not start and undoes what it did).
 */
export type ProgramsAtShutdown = 'stop' | 'leave' | 'leaveFound';

export type Dispatch = (method: string, params?: Params) => Promise<unknown>;

export interface Core {
  readonly model: Model;
  readonly host: SessionHost;
  readonly persistence: Persistence;
  readonly dataDir: string;
  /** Folder of the `mindal` shim (first on every session's PATH). */
  readonly binDir: string;
  readonly socketPath: string;
  /** The agent API server (`api: true`), else null. */
  readonly api: ApiServer | null;
  /** The kept copy of a corrupted `state.json` (the app says so in the window), else null. */
  readonly corruptStateCopy: string | null;
  /** Why nobody can tell whether an earlier Mindal left programs running (the app says so in the window), else null. */
  readonly leftoversError: string | null;
  /** The app settings in use (`<dataDir>/settings.yaml`) and the file's problems. */
  settings(): SettingsState;
  /** Runs a protocol method; rejects with a `MindalError` (`invalid_params` for an unknown method). */
  dispatch: Dispatch;
  /**
   * The programs that closing these sessions would stop (the window asks before closing them; not
   * part of the agent API): a running exec session's program, the program in a shell's
   * foreground (`''` when its name is unknown). Sessions with nothing running, exited or unknown
   * ones are left out. Null where nobody can tell: the session's process is still looked for, or its
   * connection is being made again, and that or the answer takes longer than `timeoutMs` (default
   * `PROGRAM_CHECK_MS`). The sessions are checked in parallel.
   */
  runningPrograms(ids: Iterable<SessionId>, timeoutMs?: number): Promise<Map<SessionId, string | null>>;
  /**
   * The programs of all sessions that would be lost if Mindal quit and ended them (the quit question
   * names them; not part of the agent API): as `runningPrograms`, and also jobs of an idle shell, in
   * the background or stopped, and commands that only the shell itself works on. Null where nobody
   * can tell whether something runs, also when the answer takes longer than `timeoutMs` (default
   * `PROGRAM_CHECK_MS`). In the order of `session list`; last, with null, the sessions that the saved
   * state does not know and whose process has not answered by then: the Model does not have them
   * yet. `shutdown('stop')` ends those only when this named them. Never rejects.
   */
  programsToLose(timeoutMs?: number): Promise<Map<SessionId, string | null>>;
  /** The recent Claude Code sessions of a folder (newest first; none when there is no history). */
  claudeSessions(cwd: string): Promise<ClaudeSessionRow[]>;
  /**
   * The Claude Code sessions running under Claude's background supervisor now
   * (`<config>/sessions/*.json`, `kind: "bg"`, whose pid the process table shows as Claude Code;
   * only alive when the table cannot be read).
   */
  backgroundClaudeJobs(): Promise<BackgroundClaudeJob[]>;
  /**
   * The Mindal sessions that show each of these background Claude sessions (by Claude session id):
   * a `claude attach <ref>` client of it runs in their PTY (see `session.route`; unlike it, no
   * session joins `routes`). All jobs are matched in one (cached) process table, with no fresh read.
   */
  claudeAttachSessions(jobs: ReadonlyArray<{ sessionId: string; jobId: string }>): Promise<Map<string, SessionId[]>>;
  /**
   * Types a line into a session and presses Enter once the session is ready (its first prompt;
   * `timeoutMs`, default 10 s), through the host: unlike `session.write`, it is no agent's input,
   * so a blocked/done status stays and `session.wait` is not reset. The text and Enter go as one
   * input task; nothing is typed when the shutdown started or the session was closed during the
   * wait. Rejects `not_found` for an unknown session, `exited` and `timeout`.
   */
  typeLine(session: SessionId, text: string, timeoutMs?: number): Promise<void>;
  /**
   * Settles once the saved lines of this start are typed (or found not to be typed); for tests.
   * Resolves at once when nothing was saved or `restore.enabled` is false.
   */
  whenRestored(): Promise<void>;
  /**
   * Settles once the reopens asked so far are done and their Claude lines typed (or found not to
   * be typed); for tests.
   */
  whenReopened(): Promise<void>;
  /**
   * Saves the history snapshots of all sessions started in this run now (not those restored as
   * exited); resolves when they and those of sessions closed before are written.
   */
  saveSnapshots(): Promise<void>;
  /**
   * The URL a session's viewer frame loads: a file viewer's `mindal-view://<token>/<the file's
   * absolute path>`, a URL viewer's target; null when the session has no viewer.
   */
  viewerFrameUrl(session: SessionId): string | null;
  /**
   * The answer to a request of the viewer's scheme (main's protocol handler): `viewerResponse` with
   * the open viewer whose token is the URL's host, the active terminal theme and the core's home
   * folder (a scope that resolves to it serves only the opened file); `range` is the request's
   * `Range` header.
   */
  viewerResponse(url: string, range?: string | null): Promise<ViewerResponse>;
  /**
   * The file a viewer URL names (Open in Browser opens it by its own `file://` address): null for
   * an unknown or closed token, a path out of the viewer's scope or a missing file.
   */
  viewerPath(url: string): Promise<string | null>;
  /** The session whose open file viewer a viewer URL belongs to (by its token), or null. */
  viewerSession(url: string): SessionId | null;
  /** The sessions that show a viewer now, with its kind and target (main's frame navigation rules). */
  openViewers(): Array<{ session: SessionId; kind: ViewerKind; target: string }>;
  /**
   * Closes the API server, ends the overlays, saves the snapshots and the state, then ends the
   * sessions' programs or leaves them running (default: `stop`). Runs once: a later call gets the promise of the first.
   */
  shutdown(programs?: ProgramsAtShutdown): Promise<void>;
}

/** An open file viewer in the core: what the scheme serves it with, and its watcher's stop. */
interface ViewerRecord {
  entry: ViewerEntry;
  stop: () => void;
}

/** A URL's origin (`http://host:port`), or the text itself when it is no URL. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** `── restarted · 2026-12-07 15:30 ──` in local time. */
export function restartSeparator(date: Date): string {
  const t = localTimeParts(date);
  return `── restarted · ${t.year}-${t.month}-${t.day} ${t.hours}:${t.minutes} ──`;
}

/** `── reopened · 2026-12-07 15:30 ──` in local time: under a reopened session's history. */
export function reopenSeparator(date: Date): string {
  const t = localTimeParts(date);
  return `── reopened · ${t.year}-${t.month}-${t.day} ${t.hours}:${t.minutes} ──`;
}

function optionalNumber(params: Params, key: string): number | undefined {
  const value = params?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new MindalError('invalid_params', `${key} must be a non-negative number`);
  }
  return value;
}

function optionalText(params: Params, key: string): string | undefined {
  const value = params?.[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new MindalError('invalid_params', `${key} must be a string`);
  return value;
}

function requiredText(params: Params, key: string): string {
  const value = params?.[key];
  if (typeof value !== 'string') throw new MindalError('invalid_params', `${key} must be a string`);
  return value;
}

/** Starts the core in `options.dataDir`: restores the saved state, or creates the first-launch workspace. */
export async function startCore(options: CoreOptions): Promise<Core> {
  const socketPath = options.socketPath ?? socketPathFor(options.dataDir);
  // Taken first: a second Mindal on this data folder fails here, before it reads or writes the state.
  const api = options.api ? await ApiServer.listen({ dataDir: options.dataDir, socketPath }) : null;
  try {
    return await startCoreWith(options, socketPath, api);
  } catch (error) {
    await api?.close();
    throw error;
  }
}

async function startCoreWith(options: CoreOptions, socketPath: string, api: ApiServer | null): Promise<Core> {
  const dataDir = options.dataDir;
  const home = options.home ?? homedir();
  const now = options.now ?? (() => new Date());
  // Its socket answers since a moment ago.
  const openedAt = now().getTime();
  // Claude in a session runs with the login shell's environment, so its CLAUDE_CONFIG_DIR is read from there.
  const loginEnv = options.loginEnv ?? captureLoginEnv();
  /** The login environment once captured (null before, and when the capture failed): a shell's bare name is looked up on its PATH. */
  let loginEnvValue: Env | null = null;
  let loginEnvSettled = false;
  /**
   * Shell choices resolved lately (`resolveChoice`), by their trimmed value: a lookup walks the
   * PATH's folders with synchronous file checks on main's event loop. Cleared when the login env
   * is captured and at each read of `settings.yaml`; an entry is used for `shellCacheMs` and
   * dropped once older (at the next lookup that misses).
   */
  const shellCacheMs = options.shellCacheMs ?? SHELL_CACHE_MS;
  const shellCache = new Map<string, { spec: ShellSpec | null; at: number }>();
  const loginEnvReady: Promise<void> = Promise.resolve(loginEnv).then(
    (env) => {
      loginEnvValue = env;
      loginEnvSettled = true;
      shellCache.clear();
    },
    () => {
      loginEnvSettled = true;
      shellCache.clear();
    },
  );
  const resolveClaudeConfigDir = async (): Promise<string> => {
    if (options.claudeConfigDir) return options.claudeConfigDir;
    const fromEnv = (await loginEnv).CLAUDE_CONFIG_DIR;
    return fromEnv ? resolve(fromEnv) : join(home, '.claude');
  };
  const binDir = join(dataDir, 'bin');
  const shellIntegrationDir = join(dataDir, 'shell-integration');
  await options.beforeStart?.();
  installShellIntegration(shellIntegrationDir);
  try {
    ensureSettingsFile(dataDir);
  } catch (error) {
    console.error(`Mindal: writing the default ${SETTINGS_FILE} failed:`, error);
  }
  // Snapshot writes and deletes run one after another (`chain`): two writes of one session's file
  // could finish in either order, so an older snapshot could replace a newer one. Only files are
  // waited for in there, never a session's process: one that does not answer holds up nobody else.
  let lastRound: Promise<void> = Promise.resolve();
  const chain = (task: () => Promise<void> | void): Promise<void> => (lastRound = lastRound.catch(() => undefined).then(task));
  // The settings are read once the watcher runs (below): until then the Model holds the defaults.
  // A session's restore line and Claude session id send no event: their changes schedule the save.
  const model = new Model({
    defaultCwd: home,
    now: () => Math.floor(now().getTime() / 1000),
    nowMs: () => now().getTime(),
    onSavedChange: () => persistence.scheduleSave(),
    onKeptChange: (id) => noteChanged(id),
    // Entries that left the list without a reopen lose their history (after any write of it).
    onClosedDropped: (ids) => {
      void chain(() => {
        for (const id of ids) if (!model.isListedClosed(id) && !model.getSession(id)) persistence.deleteSnapshot(id);
      }).catch((error: unknown) => console.error('Mindal: deleting the history of closed sessions failed:', error));
    },
    reopenLine: (id) => reopenLine(id),
  });
  /** The processes of closed sessions, until they are certainly gone (`ModelState.closedRuns`). */
  const closedRuns = new Map<SessionId, string>();
  /** Whether the process of a session is one that was closed. When that cannot be told it is not: in doubt a program goes on. */
  const isClosedRun = (id: SessionId): boolean => closedRuns.has(id) && backend.runOf(id) === closedRuns.get(id);
  const stateNow = (): ModelState => {
    for (const [id, run] of closedRuns) {
      const present = backend.runOf(id);
      if (present !== undefined && present !== run) closedRuns.delete(id);
    }
    return { ...model.exportState(), ...(closedRuns.size > 0 && { closedRuns: Object.fromEntries(closedRuns) }) };
  };
  const persistence = new Persistence({
    dataDir,
    getState: stateNow,
    debounceMs: options.saveDebounceMs,
    now,
  });
  const processTable = options.processTable ?? createProcessTableReader();
  /**
   * Sessions that `session.route` named for a background Claude job (a `claude attach` client of
   * it runs there) since their last command end, with those jobs: a `background` setStatus/setBar
   * applies only to a session routed for its job, so a routed report that arrives after the end,
   * or one of a job the session no longer shows, changes nothing.
   */
  const routes = new Map<SessionId, Map<string, RoutedJob>>();
  /**
   * Sessions a background setStatus/setBar was applied to, each with the stamp and the job of the
   * latest one: when that command ends, the session goes back to `idle` with an empty bar.
   */
  const routed = new Map<SessionId, RoutedEntry>();
  /** Command ends (OSC 133) seen per session: a check that awaited across one is out of date. */
  const commandEnds = new Map<SessionId, number>();
  /** Command starts (OSC 133 C) seen per session: a saved line is not typed once one has started (see `typeSavedLines`). */
  const commandStarts = new Map<SessionId, number>();
  /** The kind of job-control line (`fg`, `bg`, …) each session runs now (see `commandStarted`). */
  const jobLines = new Map<SessionId, 'foreground' | 'other'>();
  /**
   * The `claude` line (`claude attach` included) running in each session now, with its folder,
   * whatever `restore.enabled` and `restore.commands` say: set as the restore line is (see
   * `commandStarted`) and cleared at every end of the line but a job stop's (see `lineEnded`), in
   * memory only. A close records it for a reopen (`reopenLine`).
   */
  const claudeLines = new Map<SessionId, RestoreLine>();
  /**
   * The `claude` line of the last job the job control stopped in each session (Ctrl+Z), with the
   * Claude id it had then: kept across later commands until the end of an `fg`/`%…` that resumed a
   * job (assumed to be that one), in memory only. A close records it when no `claude` line runs
   * (`reopenLine`), so a Claude stopped, then a command, then `fg`, is still resumed by a reopen.
   */
  const stoppedClaude = new Map<SessionId, ReopenLine>();
  /** The Claude line of each session that a reopen started, until it is typed or given up (`typeReopenLines`). */
  const reopenLines = new Map<SessionId, ReopenLine>();
  /** The shutdown has started. */
  let stopping = false;
  /** The programs are being ended: restore lines stay as they are (see `commandStarted`). */
  let endingPrograms = false;
  /** What a note of another version held that this one does not know: it goes back with the next one. */
  const unknownNotes = new Map<SessionId, Record<string, unknown>>();
  /** What the session's process keeps for the next Mindal. */
  const noteOf = (id: SessionId): SessionNote | null => {
    const session = model.getSession(id);
    const kept = model.kept(id);
    const hosted = host.get(id);
    if (!session || !kept || !hosted) return null;
    const { name, mode, exec, shell } = session;
    // A line that waits to be typed, as long as nothing was sent or ran at the shell's first prompt.
    const isFresh = hosted.isUntouched && !commandStarts.has(id);
    const isSaved = kept.restoreLine !== null && model.isLoaded(id, 'line');
    // It does not run, and it is not to be typed any more.
    if (isSaved && !isFresh) {
      kept.restoreLine = null;
      if (model.isLoaded(id, 'claudeId')) kept.claudeSession = null;
    }
    return {
      session: { name, mode, exec, shell },
      kept,
      restoreLineWaits: isSaved && isFresh,
      reopenLine: isFresh ? (reopenLines.get(id) ?? null) : null,
      claudeLine: claudeLines.get(id) ?? null,
      stoppedClaude: stoppedClaude.get(id) ?? null,
      job: jobLines.get(id) ?? null,
      background: routed.get(id)?.job ?? null,
      commands: hosted.commandState,
      shell: hosted.shell && { file: hosted.shell.file, integrated: hosted.integrated },
      exited: hosted.state === 'exited' ? { code: hosted.exitCode } : null,
      closing: false,
      closed: false,
      rest: unknownNotes.get(id) ?? {},
    };
  };
  /** The sessions whose note is out of date. */
  const notesToSave = new Set<SessionId>();
  const saveNotes = (): void => {
    for (const id of notesToSave) host.get(id)?.saveNote();
    notesToSave.clear();
  };
  /** Leaves the new note with the session's process once what is being done now is done. */
  const noteChanged = (id: SessionId): void => {
    if (notesToSave.size === 0) setImmediate(saveNotes);
    notesToSave.add(id);
  };
  /** Resets a routed session (its command ended); the caller clears the process-table cache. */
  const endRouted = (id: SessionId): void => {
    routes.delete(id);
    if (!routed.delete(id)) return;
    if (model.getSession(id)?.state !== 'running') return;
    model.setStatus({ session: id, state: 'idle' }, 'ended');
    model.setBar({ session: id, items: [] }, 'ended');
  };
  const { backend } = options;
  /**
   * Any session's command start or end (OSC 133 C, D/A after C) forgets the cached process table
   * and the backend's cached foreground table: a `claude attach` started or ended there shows in
   * the next read. Unchanged, reports keep the
   * cached table; in a shell that sends no C (cmd.exe, PowerShell without PSReadLine) a new attach
   * may be seen up to the cache time late.
   * A started line that `restore.commands` keeps (OSC 633 E), split with the quoting of the
   * session's shell, becomes the session's restore line, with the folder it runs in, while
   * `restore.enabled` is true (a line started while it is false is not saved). A running `claude`
   * line (`claudeLines`, whether `restore.commands` keeps it or not) also sets the session's Claude
   * session id to the one it names (none: cleared until its status line reports one). A C without such a line (a program printed it) changes neither. The
   * shell's own end of the line (`lineEnded`: an OSC 133 D with the session's nonce; a D or A a
   * program printed, e.g. through `ssh` or `tmux`, ends no line) clears it, unless a signal from outside ended it (`KILLED_EXIT_CODES`: a logout or system shutdown
   * signals the programs and Mindal at once) or the job control stopped it (`JOB_STOP_EXIT_CODES`,
   * Ctrl+Z: the program is still alive). A job-control line (`fg`, `%1`, `bg`, `jobs`) leaves the
   * line as it is; the end of `fg`/`%…` is the end of the job it resumed, so it counts as above
   * (an end with 1, the shell's "no such job" for a mistyped job, leaves the line: the stopped job
   * is still alive; a resumed job that exits with 1 keeps its line too), while the end of
   * `bg`/`jobs` leaves the line too. Once the shutdown starts, restore lines no
   * longer change: the line that comes back is the one running when the user quit.
   */
  const commandStarted = (id: SessionId, line: string | null): void => {
    commandStarts.set(id, (commandStarts.get(id) ?? 0) + 1);
    processTable.clear();
    backend.clearForegroundCache();
    const session = model.getSession(id);
    noteChanged(id);
    if (!session || endingPrograms || line === null) return;
    const syntax = syntaxOf(id);
    const job = jobControlLine(line, syntax);
    if (job !== null) {
      jobLines.set(id, job);
      return;
    }
    jobLines.delete(id);
    const claudeLine = keptLine(line, ['claude'], syntax);
    if (claudeLine !== null && programOf(claudeLine, syntax) === 'claude') claudeLines.set(id, { line: claudeLine, cwd: session.cwd });
    else claudeLines.delete(id);
    const restore = model.getSettings().values.restore;
    const kept = keptLine(line, restore.commands, syntax);
    // The line itself (its prompt, its `VAR=value` words) is saved only while restore is on.
    model.setRestoreLine(id, kept === null || !restore.enabled ? null : { line: kept, cwd: session.cwd });
    // Whatever `restore.commands` says: a reopen's resume line must not name an earlier conversation.
    if (claudeLines.has(id)) model.setClaudeSession(id, claudeLineId(claudeLines.get(id)!.line, syntax));
  };
  const commandEnded = (id: SessionId, exitCode: number | null): void => {
    commandEnds.set(id, (commandEnds.get(id) ?? 0) + 1);
    processTable.clear();
    backend.clearForegroundCache();
    endRouted(id);
    noteChanged(id);
  };
  const lineEnded = (id: SessionId, exitCode: number | null): void => {
    noteChanged(id);
    const job = jobLines.get(id);
    jobLines.delete(id);
    const jobStop = exitCode !== null && JOB_STOP_EXIT_CODES.has(exitCode);
    const keepCode = exitCode !== null && (KILLED_EXIT_CODES.has(exitCode) || jobStop);
    // `fg %9` / `%9` for a job that does not exist ends with 1 (the shell's "no such job"): the
    // stopped job is still alive, so its line stays.
    const noSuchJob = job === 'foreground' && exitCode === FG_NO_SUCH_JOB_EXIT_CODE;
    // The program that set a kept-aside status message is gone (also when it ended without its
    // hooks; the fallback for a later `claude` whose UserPromptSubmit hook could not read its JSON
    // and so sent `keepMsg`), unless it is still a live job: the job control only stopped it (Ctrl+Z: `fg`
    // resumes it, message and all), or the line was `jobs`/`bg` or `fg` for no such job.
    if (!jobStop && job !== 'other' && !noSuchJob) model.dropKeptMsg(id);
    if (!endingPrograms && job !== 'other' && !noSuchJob && !keepCode) model.setRestoreLine(id, null);
    // A reopen happens within the run: a `claude` killed from outside (`KILLED_EXIT_CODES`) is no
    // longer running, so only a live job (stopped, or left by a job-control line) keeps its line.
    if (!endingPrograms && job !== 'other' && !noSuchJob && !jobStop) claudeLines.delete(id);
    const claudeLine = claudeLines.get(id);
    if (!endingPrograms && jobStop && claudeLine) {
      stoppedClaude.set(id, { line: claudeLine, claudeId: model.isLoaded(id, 'claudeId') ? null : model.claudeSessionOf(id) });
    }
    // The job an `fg`/`%…` resumed ended (not stopped again, nor "no such job").
    if (!endingPrograms && job === 'foreground' && !noSuchJob && !jobStop) stoppedClaude.delete(id);
  };
  const forget = (id: SessionId): void => {
    routes.delete(id);
    routed.delete(id);
    commandEnds.delete(id);
    commandStarts.delete(id);
    jobLines.delete(id);
    claudeLines.delete(id);
    stoppedClaude.delete(id);
    reopenLines.delete(id);
    unknownNotes.delete(id);
  };
  /** True while the Model applies a title reported by the host (see `onEvent`). */
  let titleChange = false;
  /** The active terminal theme (`terminal.theme`), which the sessions' processes answer colour queries from. */
  let terminalTheme: TerminalTheme = DARK_THEME;
  /** Whether the last read of `settings.yaml` turns restore off (`restoreTurnedOff`). */
  let restoreOff = false;
  const shellOverride = options.shellOverride ? parseShellOverride(options.shellOverride) : undefined;
  const platform = options.host?.platform ?? process.platform;
  const choiceLookup = (): ShellChoiceLookup => ({ platform, env: options.shellEnv ?? process.env, loginEnv: loginEnvValue, override: shellOverride });
  /**
   * Resolves a shell choice, with the login env's PATH when it is captured (`resolveShellChoice`):
   * from `shellCache` when it was resolved less than `shellCacheMs` ago, except a choice found
   * missing when `fresh` (`session.create`'s check sees a shell installed just before).
   */
  const resolveChoice = (value: string, fresh = false): ShellSpec | null => {
    const key = value.trim();
    const now = performance.now();
    const cached = shellCache.get(key);
    let spec: ShellSpec | null;
    if (cached && now - cached.at < shellCacheMs && !(fresh && cached.spec === null)) spec = cached.spec;
    else {
      // Expired entries go, so the cache holds only what was resolved in the last `shellCacheMs`.
      for (const [k, entry] of shellCache) if (now - entry.at >= shellCacheMs) shellCache.delete(k);
      spec = resolveShellChoice(value, choiceLookup());
      shellCache.set(key, { spec, at: now });
    }
    return spec && { file: spec.file, args: [...spec.args] };
  };
  /**
   * The shell a choice starts now: the shell it names, else the default shell with Mindal's line
   * saying so (a path that does not exist, a choice not installed or not on this OS).
   */
  const shellStart = (value: string): ShellStart => {
    const shell = resolveChoice(value);
    if (shell) return { shell, notice: null };
    return {
      shell: resolveChoice('default') ?? defaultShellChoice(choiceLookup()),
      notice: `mindal: shell not found: ${value.trim()}; started the default shell\r\n`,
    };
  };
  /** Whether a choice must wait for the login env before it is resolved (macOS/Linux: a name looked up on its PATH). */
  const waitsForLoginEnv = (value: string): boolean => !loginEnvSettled && platform !== 'win32' && choiceSearchesPath(value, platform);
  /**
   * The shell a shell session starts (`SessionHostOptions.shellFor`): its own shell, else
   * `terminal.shell` of now. A name looked up on a PATH waits for the login environment first.
   */
  const shellFor = (own: string | null): ShellStart | Promise<ShellStart> => {
    const value = own ?? model.getSettings().values.terminal.shell;
    return waitsForLoginEnv(value) ? loginEnvReady.then(() => shellStart(value)) : shellStart(value);
  };
  /** A shell given to `session.create`, resolved (null: not found), after the login env when it needs it. */
  const findShell = async (value: string): Promise<ShellSpec | null> => {
    if (waitsForLoginEnv(value)) await loginEnvReady;
    return resolveChoice(value, true);
  };
  const host = new SessionHost({
    ...options.host,
    backend,
    theme: () => terminalTheme,
    shellFor: (spec) => shellFor(spec.shell),
    shellEnv: options.shellEnv,
    loginEnv,
    socket: socketPath,
    binDir,
    home,
    shellIntegrationDir,
    savedHistory: (id) => persistence.loadSnapshotAsync(id),
    noteOf: (id) => {
      const note = noteOf(id);
      return note ? { whole: encodeNote(note), short: shortNote(note) } : { whole: null, short: null };
    },
    events: {
      onCwd: (id, cwd) => model.setCwd(id, cwd),
      onTitle: (id, title) => {
        titleChange = true;
        try {
          model.setTitle(id, title);
        } finally {
          titleChange = false;
        }
      },
      onExit: (id, code) => {
        forget(id);
        model.setExited(id, code);
        // Together with the line that says so: it is not to be shown twice.
        host.get(id)?.saveNote();
      },
      onLetAlone: (id) => {
        forget(id);
        model.setLetAlone(id);
      },
      onCommandStart: commandStarted,
      onCommandEnd: commandEnded,
      onLineEnd: lineEnded,
      onUnsaved: (id) => {
        if (tracked.has(id)) dirty.add(id);
      },
    },
  });
  const overlays = new Overlays(model, host, () => stopping);
  /** How a session's shell quotes its command lines (PowerShell's, or POSIX for any other shell). */
  const syntaxOf = (id: SessionId): LineSyntax => (host.get(id)?.shellKind === 'pwsh' ? 'pwsh' : 'posix');
  /**
   * The quoting of the shell a session with this own shell (null: it follows `terminal.shell`)
   * would start now, where it does not run yet (a reopen, a closed session's line): the shell
   * `shellStart` gives it, the default shell when the choice is not found.
   */
  const choiceSyntax = (choice: string | null): LineSyntax =>
    runningShellKind(shellStart(choice ?? model.getSettings().values.terminal.shell).shell.file, host.platform) === 'pwsh' ? 'pwsh' : 'posix';
  /** Whether a closed-lines rewrite waits for the login env (`dropClosedAssignments`). */
  let closedRewritePending = false;
  /**
   * A closed session's line without its `VAR=value` words (restore turned off), read with
   * `choiceSyntax`. A choice looked up on the login env's PATH is not known before that env is
   * captured (a bare `pwsh` would read as not found, so as the default shell's quoting): its line
   * stays as it is until then, and all closed lines are rewritten again once the env is captured
   * while restore is still off.
   */
  const dropClosedAssignments = (line: string, closed: ClosedSession): string => {
    if (!waitsForLoginEnv(closed.shell ?? model.getSettings().values.terminal.shell)) return withoutAssignments(line, choiceSyntax(closed.shell));
    if (!closedRewritePending) {
      closedRewritePending = true;
      void loginEnvReady.then(() => {
        closedRewritePending = false;
        if (!stopping && restoreOff) model.rewriteClosedLines(dropClosedAssignments);
      });
    }
    return line;
  };
  /**
   * The running `claude` line of an exec session whose program is `claude` (`--exec "claude …"`,
   * kept as `restore.commands: [claude]` would keep it), with the quoting it is read with: `sh -c`'s
   * off Windows; on Windows (cmd.exe) the shell's that types its resume line. Null for any other
   * session, and once the program exited.
   */
  const execClaudeLine = (id: SessionId): { line: RestoreLine; syntax: LineSyntax } | null => {
    const session = model.getSession(id);
    if (!session || session.mode !== 'exec' || session.exec === null || session.state !== 'running') return null;
    // An exec session has no own shell (the Model refuses exec with shell): its reopened shell
    // session follows `terminal.shell`.
    const syntax: LineSyntax = process.platform === 'win32' ? choiceSyntax(null) : 'posix';
    const line = keptLine(session.exec, ['claude'], syntax);
    if (line === null || programOf(line, syntax) !== 'claude') return null;
    return { line: { line, cwd: session.cwd }, syntax };
  };
  /**
   * The line a close of the session records for a reopen (`ModelOptions.reopenLine`): its running
   * `claude attach` line as it is; its running `claude` line as its resume line (`claudeResumeLine`:
   * the prompt left out, so no prompt is saved), only with a Claude id of this run; else none. The
   * running `claude` line of an exec session is its program (`execClaudeLine`); the reopened
   * shell types its resume line.
   * While `restore.enabled` is false the line also loses its `VAR=value` words (`withoutAssignments`):
   * the entry reaches state.json, which then holds no line as typed. Returned with the Claude id the
   * resume line names, which the entry keeps as its Claude id.
   */
  const reopenLine = (id: SessionId): ReopenLine | null => {
    const exec = execClaudeLine(id);
    // Without a running `claude` line, the one of a Claude the job control stopped (`stoppedClaude`).
    const stopped = exec || claudeLines.has(id) ? undefined : stoppedClaude.get(id);
    const line = exec?.line ?? claudeLines.get(id) ?? stopped?.line;
    if (!line) return null;
    const syntax = exec?.syntax ?? syntaxOf(id);
    const saved = (text: string): RestoreLine => ({
      line: model.getSettings().values.restore.enabled ? text : withoutAssignments(text, syntax),
      cwd: line.cwd,
    });
    if (isClaudeAttachLine(line.line, syntax)) return { line: saved(line.line), claudeId: null };
    // A stopped Claude's own id: the Model's may be that of a later `claude` that ended since.
    const claudeId = stopped ? stopped.claudeId : model.isLoaded(id, 'claudeId') ? null : model.claudeSessionOf(id);
    return claudeId === null ? null : { line: saved(claudeResumeLine(line.line, claudeId.toLowerCase(), syntax)), claudeId };
  };

  /**
   * Types a line once the session is ready (see `Core.typeLine`; with `prompt`, once its shell
   * showed a prompt mark): the text and Enter as one host input task. Nothing is typed when the
   * shutdown started, the session was closed during the wait, or `cancelled` says so, nor (with
   * `prompt`) into a program that runs in a session which went on without Mindal. `typing` is called
   * right before: the session's process then gets the note without the line that waited, before the
   * line itself, so that no later Mindal types it again. Resolves whether it was typed.
   */
  const typeLine = async (
    id: SessionId,
    text: string,
    options: { timeoutMs?: number; cancelled?: () => boolean; prompt?: boolean; typing?: () => void } = {},
  ): Promise<boolean> => {
    const hosted = host.get(id);
    if (!hosted) throw new MindalError('not_found', `Session not found: ${id}`);
    const { timeoutMs = WRITE_TIMEOUT_MS, cancelled, prompt = false, typing } = options;
    if (prompt && hosted.isAdopted) {
      await hosted.whenReady(timeoutMs, true);
      if ((await hosted.runningProgram()) !== null) return false;
    }
    const claim = (): boolean => {
      typing?.();
      return !typing || hosted.saveNote();
    };
    return hosted.writeLine(text, { timeoutMs, prompt, claim, cancelled: () => stopping || host.get(id) !== hosted || (cancelled?.() ?? false) });
  };
  /**
   * Types the lines saved by the last run into their restored shells (`restore.enabled`): a
   * `claude` line as its resume line (`claudeResumeLine`), only when a Claude id was saved and
   * Claude has that conversation's file (a session that got no message cannot be resumed); a
   * `claude attach` line and other programs' lines as they were typed; a line whose program
   * `restore.commands` no longer lists is not typed. A line is typed only at the shell's first
   * prompt mark (OSC 133 A), never after the quiet fallback alone: a startup file may wait for
   * input then. A taken line and its Claude id stay in the Model until this decision, so a quit
   * before it saves them as they were, and the note of the session's process says that the line
   * waits (`restoreLineWaits`), for a Mindal that takes the session on: a line not typed is then
   * dropped, and so is the Claude id of a line that is not a `claude` resume line. A typed line is dropped as well (each saved line
   * is used once; the shell's OSC 633 E of the typed line saves it again), its Claude id kept for a
   * resume line. Lines are split with the quoting of the session's shell.
   * Nothing is typed or dropped once the shutdown has started, nothing is typed into a session
   * closed or exited meanwhile, nothing once the user turned `restore.enabled` off, nothing into a
   * shell Mindal does not inject (it never shows a prompt mark), nothing into a session where a
   * command has started since startup (the user ran one first: the taken line and its Claude id are
   * dropped unless that command set them again), and, the same way, nothing into a session the
   * user typed into after its shell's first prompt mark (`typedAtPrompt`: the line would be typed
   * onto the user's unfinished line). Another failure (no prompt mark in
   * `RESTORE_READY_TIMEOUT_MS`) is logged and drops the line and its Claude id: a saved line gets
   * one attempt. Each drop removes a value only while it is still the one loaded at startup
   * (`Model.isLoaded`): a command the user started, or Claude's report, keeps its own.
   */
  const typeSavedLines = async (lines: readonly SavedLine[]): Promise<void> => {
    let configDir: Promise<string> | null = null;
    await Promise.all(
      lines.map(async (saved) => {
        const { session, line, claudeId } = saved;
        const starts = commandStarts.get(session) ?? 0;
        // The user ran a command or typed at the prompt first, or turned restore off: nothing is typed.
        const started = (): boolean =>
          (commandStarts.get(session) ?? 0) !== starts || restoreOff || (host.get(session)?.typedAtPrompt ?? false);
        try {
          // Its shell may still wait for the login environment (a bare name): its kind and
          // integration are known once it started.
          await host.get(session)?.whenSpawned();
          const syntax = syntaxOf(session);
          let text: string | null = keptLine(line.line, model.getSettings().values.restore.commands, syntax) === null ? null : line.line;
          const resumes = programOf(line.line, syntax) === 'claude' && !isClaudeAttachLine(line.line, syntax);
          if (text !== null && resumes) {
            configDir ??= resolveClaudeConfigDir();
            text = claudeId === null ? null : await claudeRestoreText(line, claudeId.toLowerCase(), await configDir, syntax);
          }
          if (stopping || !host.get(session)) return;
          if (started() || !host.get(session)?.integrated) text = null;
          if (text === null || !resumes) dropTaken(model, saved, { line: text === null, claudeId: true });
          if (text === null) return;
          // Dropped before it is typed: the shell's E of the typed line comes later, with the PTY's output.
          const typing = (): void => dropTaken(model, saved, { line: true, claudeId: false });
          const typed = await typeLine(session, text, { timeoutMs: RESTORE_READY_TIMEOUT_MS, cancelled: started, prompt: true, typing });
          if (stopping || !host.get(session)) return;
          dropTaken(model, saved, { line: true, claudeId: !typed });
        } catch (error) {
          if (stopping || !host.get(session) || (error instanceof MindalError && error.code === 'exited')) return;
          dropTaken(model, saved, { line: true, claudeId: true });
          console.error(`Mindal: typing the saved line of ${session} failed:`, error);
        }
      }),
    );
  };

  /**
   * Types the Claude lines of reopened sessions (`reopenLines`), whatever `restore.enabled` and
   * `restore.commands` say: a `claude` line (recorded as its resume line) with the session's Claude
   * id, only when Claude still has that conversation's file (`claudeRestoreText`), then the Claude
   * id is set again; a `claude attach` line as it is; no other line. Typed at the new shell's first
   * prompt mark (`RESTORE_READY_TIMEOUT_MS`), never when the user ran a command or typed at the
   * prompt first, nor into a shell Mindal does not inject (it never shows a prompt mark). Until then
   * the session's process has the line in its note, for a Mindal that takes the session on.
   */
  const typeReopenLines = async (sessions: readonly SessionId[]): Promise<void> => {
    let configDir: Promise<string> | null = null;
    await Promise.all(
      sessions.map(async (id) => {
        const waiting = reopenLines.get(id);
        const hosted = host.get(id);
        if (!waiting || !hosted) return;
        const { line, claudeId } = waiting;
        /** It does not wait any more, unless another reopen of the session has its own. */
        const typing = (): void => {
          if (reopenLines.get(id) === waiting) reopenLines.delete(id);
          noteChanged(id);
        };
        const starts = commandStarts.get(id) ?? 0;
        const cancelled = (): boolean => (commandStarts.get(id) ?? 0) !== starts || hosted.typedAtPrompt;
        try {
          await hosted.whenSpawned();
          if (!hosted.integrated) return;
          const syntax = syntaxOf(id);
          if (programOf(line.line, syntax) !== 'claude') return;
          const attach = isClaudeAttachLine(line.line, syntax);
          let text: string | null = line.line;
          if (!attach) {
            configDir ??= resolveClaudeConfigDir();
            text = claudeId === null ? null : await claudeRestoreText(line, claudeId.toLowerCase(), await configDir, syntax);
          }
          if (text === null || stopping || host.get(id) !== hosted || cancelled()) return;
          const typed = await typeLine(id, text, { timeoutMs: RESTORE_READY_TIMEOUT_MS, cancelled, prompt: true, typing });
          if (typed && !attach && !stopping && host.get(id) === hosted) model.setClaudeSession(id, claudeId);
        } catch (error) {
          if (stopping || host.get(id) !== hosted || (error instanceof MindalError && error.code === 'exited')) return;
          console.error(`Mindal: typing the Claude line of reopened ${id} failed:`, error);
        } finally {
          // The next Mindal types it when this one goes before.
          if (!stopping) typing();
        }
      }),
    );
  };
  /** The typing of reopened sessions' Claude lines still running (`whenReopened`). */
  const reopenTyping = new Set<Promise<void>>();
  const typeReopened = (sessions: readonly SessionId[]): void => {
    const typing = typeReopenLines(sessions).finally(() => reopenTyping.delete(typing));
    reopenTyping.add(typing);
  };

  /** Sessions whose history is not saved as it is now. */
  const dirty = new Set<SessionId>();
  /**
   * Sessions started in this run. The others were restored without a program: their terminal
   * never changes, and their saved snapshot (without the restart separator and the exit line
   * shown under it) stays as it is, so each restart shows one such pair, not one more each time.
   */
  const tracked = new Set<SessionId>();

  /** The history and separator of each session a reopen is about to start (`session.reopen`). */
  const preludes = new Map<SessionId, string>();
  /** The histories of closed sessions the Model lists, asked for and not written yet; of each session the last close. */
  const historyWrites = new Map<SessionId, Promise<void>>();
  /**
   * Writes a listed closed session's history to its snapshot once it is there, after the snapshot
   * writes before it (`chain`); not when the session left the list meanwhile (its drop deletes the
   * file) or was reopened and closed again.
   */
  const keepHistory = (id: SessionId, history: Promise<string | null>): void => {
    const write = history.then((text) =>
      chain(async () => {
        if (text !== null && historyWrites.get(id) === write && model.isListedClosed(id)) await persistence.saveSnapshot(id, text);
      }),
    );
    historyWrites.set(id, write);
    void write
      .catch((error: unknown) => console.error(`Mindal: saving the history of closed ${id} failed:`, error))
      .finally(() => {
        if (historyWrites.get(id) === write) historyWrites.delete(id);
      });
  };

  // Viewers: each open file viewer's random token (the host of its `mindal-view:` URLs, never shown)
  // and scope, and the watcher of its file. Kept in step with `session.viewer` and `session.closed`.
  const viewerWatchIntervalMs = options.viewerWatchIntervalMs ?? VIEWER_WATCH_INTERVAL_MS;
  const refusedViewerOrigins = new Set((options.refusedViewerOrigins ?? []).map(originOf));
  /** The open file viewers by session. */
  const viewerRecords = new Map<SessionId, ViewerRecord>();
  /** The session of each open file viewer's token. */
  const viewerTokens = new Map<string, SessionId>();
  const forgetViewer = (id: SessionId): void => {
    const record = viewerRecords.get(id);
    if (!record) return;
    record.stop();
    viewerRecords.delete(id);
    viewerTokens.delete(record.entry.token);
  };
  /**
   * Watches a viewer's file (polling, so a rename over it, a delete and a re-create are seen as
   * well as a write): a change loads the page again (`bumpViewer`). Returns the stop.
   */
  const watchViewerFile = (id: SessionId, file: string): (() => void) => {
    const listener = (curr: Stats, prev: Stats): void => {
      if (curr.mtimeMs === prev.mtimeMs && curr.ctimeMs === prev.ctimeMs && curr.size === prev.size && curr.ino === prev.ino) return;
      model.bumpViewer(id, file);
    };
    watchFile(file, { interval: viewerWatchIntervalMs, persistent: false }, listener);
    return () => unwatchFile(file, listener);
  };
  /**
   * A session's viewer changed (`session.viewer`): a file viewer that shows the same file with the
   * same `js` keeps its token and watcher (a revision bump); any other file viewer gets a new token,
   * scope and watcher; a URL viewer or none has neither.
   */
  const syncViewer = (session: Session): void => {
    const viewer = session.viewer;
    const record = viewerRecords.get(session.id);
    if (viewer && viewer.kind !== 'url' && record && record.entry.file === viewer.target && record.entry.js === viewer.js) return;
    forgetViewer(session.id);
    if (!viewer || viewer.kind === 'url') return;
    const token = randomBytes(16).toString('hex');
    const entry: ViewerEntry = { token, file: viewer.target, scope: viewerScope(viewer.target, home), js: viewer.js };
    viewerRecords.set(session.id, { entry, stop: watchViewerFile(session.id, viewer.target) });
    viewerTokens.set(token, session.id);
  };
  /** The open file viewer whose token is a viewer URL's host. */
  const viewerEntryOf = (url: string): ViewerEntry | undefined => {
    const token = viewerUrlToken(url);
    const id = token === null ? undefined : viewerTokens.get(token);
    return id === undefined ? undefined : viewerRecords.get(id)?.entry;
  };
  /**
   * `view.open {session, workspace?, target, js?}`: the target is checked again (the CLI checks it
   * before it connects): its kind (`viewerKind`), an absolute path of a regular file or an http(s)
   * URL whose origin is not refused, `js` only for an HTML file. A file's path is normalized, a
   * URL is kept as its `href`. Returns the session with its viewer.
   */
  const openViewer = async (params: Params): Promise<Session> => {
    model.resolveSession(params);
    const given = requiredText(params, 'target');
    if (given.trim() === '') throw new MindalError('invalid_params', 'target is required');
    const js = params?.js ?? false;
    if (typeof js !== 'boolean') throw new MindalError('invalid_params', 'js must be true or false');
    const kind = viewerKind(given);
    if (kind === null) throw new MindalError('invalid_params', viewerKindError(given));
    if (js && kind !== 'html') throw new MindalError('invalid_params', 'js applies to HTML files only');
    let target: string;
    if (kind === 'url') {
      const url = new URL(given);
      if (refusedViewerOrigins.has(url.origin)) throw new MindalError('invalid_params', `cannot show ${given}: it is Mindal's own page`);
      target = url.href;
    } else {
      if (!isAbsolute(given)) throw new MindalError('invalid_params', `target must be an absolute path or an http(s) URL: ${given}`);
      target = resolve(given);
      let stat: Stats;
      try {
        stat = await fsp.stat(target);
      } catch {
        throw new MindalError('invalid_params', `File not found: ${target}`);
      }
      if (!stat.isFile()) throw new MindalError('invalid_params', `Not a file: ${target}`);
    }
    if (stopping) throw new MindalError('internal', SHUTTING_DOWN);
    return model.openViewer({ session: params?.session, workspace: params?.workspace, kind, target, js });
  };

  const onEvent = (message: EventMessage): void => {
    switch (message.event) {
      case 'session.created': {
        const { id } = message.data;
        const found = foundSessions.get(id);
        if (found) {
          foundSessions.delete(id);
          adopt(message.data, host.prepare(message.data), found.process, found.note);
          break;
        }
        const prelude = preludes.get(id);
        preludes.delete(id);
        tracked.add(id);
        host.start(message.data, { prelude });
        break;
      }
      case 'session.viewer':
        syncViewer(message.data);
        break;
      case 'session.closed': {
        const id = message.data.id;
        const run = backend.runOf(id);
        if (run) closedRuns.set(id, run);
        forgetViewer(id);
        overlays.sessionClosed(id);
        // A session the Model lists for a reopen keeps its history, as it was at the close.
        const listed = model.isListedClosed(id);
        const history = host.close(id, { history: listed });
        forget(id);
        dirty.delete(id);
        tracked.delete(id);
        if (listed) keepHistory(id, history);
        else persistence.deleteSnapshot(id);
        void keptReports.drop(id);
        break;
      }
    }
    // Statuses are not saved. A title change alone schedules no save either: programs animate
    // their titles (Claude Code several times a second), and the title is only restored for an
    // exited session, so it is written with the next other change, the exit or the shutdown.
    // Bars, viewers, overlays and settings are not saved either.
    if (
      message.event === 'session.status' ||
      message.event === 'session.bar' ||
      message.event === 'session.viewer' ||
      message.event === 'session.overlay' ||
      message.event === 'settings.changed' ||
      titleChange
    ) {
      return;
    }
    // A Mindal that is killed right after a session or workspace was made, closed or moved must not
    // bring back what was closed, nor put what was made into another place.
    if (message.event.startsWith('workspace') || message.event === 'session.created' || message.event === 'session.closed') persistence.saveSoon();
    else persistence.scheduleSave();
  };

  // Startup: restore the saved state, or start like a first launch.
  const loaded = persistence.load();
  const corruptStateCopy = loaded.kind === 'corrupt' ? loaded.copy : null;
  if (loaded.kind === 'corrupt') {
    const history = loaded.historyCopy ? ` and its history at ${loaded.historyCopy}` : '';
    console.error(`Mindal: the saved state was corrupted (${loaded.reason}); a copy was kept at ${loaded.copy}${history}`);
  }
  // Started after the steps above that may throw, and before the first read of the settings, so a
  // change saved while the core starts still reaches the Model. Nobody listens yet: the read sends
  // its settings.changed to no one.
  // Each read resolves the theme and watches the theme file it names.
  const applySettings = (): void => {
    const read = readSettingsChoice(dataDir);
    // A shell installed or removed before an edit of the settings is seen by the next session.
    shellCache.clear();
    const state = read.state;
    restoreOff = read.restoreOff;
    // Rendered markdown and the helper pages are drawn in it: the window reloads the viewer
    // frames that show them on the `settings.changed` event (`bridge.ts`).
    terminalTheme = state.terminalTheme;
    host.themeChanged();
    model.setSettings(state, { restoreOff });
    // Restore turned off while Mindal runs: the closed sessions' lines lose their `VAR=value` words
    // as at a startup with restore off (see `closedWithoutAssignments`), so state.json holds no
    // line as typed.
    if (restoreOff) model.rewriteClosedLines(dropClosedAssignments);
    settingsWatcher.watchTheme(themeFileName(state.values));
  };
  const settingsWatcher = watchSettings(dataDir, options.settingsDebounceMs ?? SETTINGS_DEBOUNCE_MS, applySettings);
  applySettings();
  const unsubscribe = model.subscribe(onEvent);
  let leftoversError: string | null = null;
  /** The typing of saved lines still running (`whenRestored`). */
  const restoreTyping = new Set<Promise<void>>();
  const typeSaved = (lines: readonly SavedLine[]): void => {
    if (lines.length === 0) return;
    const typing = typeSavedLines(lines).finally(() => restoreTyping.delete(typing));
    restoreTyping.add(typing);
  };
  /** What becomes of the lines that the last run saved (`takeSavedLines`). */
  const savedLinesMode = (): 'type' | 'drop' | 'keep' => (model.getSettings().values.restore.enabled ? 'type' : restoreOff ? 'drop' : 'keep');
  /**
   * Starts a session of the saved state anew, because no process of it is left: a shell that ran
   * gets a new one under its history, and its saved line is typed; any other is shown as exited.
   */
  const restoreSession = (saved: SavedSession, prepared?: HostedSession): void => {
    const { id } = saved;
    const prelude = `${persistence.loadSnapshot(id) ?? ''}\x1b[0m\r\n${restartSeparator(now())}\r\n`;
    const isNewShell = saved.state === 'running' && saved.mode === 'shell';
    if (isNewShell) {
      tracked.add(id);
      // That of the program that is gone; the new shell sets its own.
      model.setTitle(id, '');
      host.start(saved, { prelude }, prepared);
    } else {
      host.restoreExited(saved, `${prelude}${RESTARTED_EXITED_LINE}\r\n`, saved.exitCode, prepared);
      model.setExited(id, saved.exitCode);
    }
    typeSaved(takeSavedLines(model, [saved], new Set(isNewShell ? [id] : []), savedLinesMode()));
  };
  /**
   * The process that an earlier Mindal left takes its session on. The Model gets what the note says
   * (a missing field: as after a restart), then the events bring what happened since. A line that
   * the last Mindal had not typed yet is typed now, unless a line has run since.
   */
  const adopt = (session: Session | SavedSession, hosted: HostedSession, process: SessionProcess, note: SessionNote): void => {
    const { id } = session;
    const { programPid, exit, failed, title } = process.facts;
    const hadProgram = programPid !== null || exit !== null || failed !== null;
    // It could not be told that it was closed, and is in use again: the next start must not end it.
    closedRuns.delete(id);
    if (hadProgram) tracked.add(id);
    unknownNotes.set(id, note.rest);
    const isRunning = hadProgram && note.exited === null;
    const waits = isRunning && note.restoreLineWaits;
    model.adoptSession(id, {
      ...note.kept,
      restoreLine: restoreOff ? null : note.kept.restoreLine,
      isLoaded: waits,
      state: isRunning ? 'running' : 'exited',
      exitCode: note.exited?.code ?? null,
      // The host of an exited session that was restored never saw its program's title.
      title: title?.data ?? (hadProgram ? '' : session.title),
    });
    if (isRunning) {
      if (note.claudeLine) claudeLines.set(id, note.claudeLine);
      if (note.stoppedClaude) stoppedClaude.set(id, note.stoppedClaude);
      if (note.job) jobLines.set(id, note.job);
      if (note.background) {
        routes.set(id, new Map([[note.background.jobId, note.background]]));
        routed.set(id, { stamp: 0, job: note.background });
      }
    }
    const isFresh = !note.commands.open && !hasRunLine(process.facts.marks, process.facts.nonce ?? '');
    if (isRunning && isFresh && note.reopenLine) reopenLines.set(id, note.reopenLine);
    host.adopt(hosted, session, process, note);
    if (waits && isFresh) typeSaved(takeSavedLines(model, [session], new Set([id]), savedLinesMode()));
    else if (waits) dropTaken(model, { session: id, line: note.kept.restoreLine!, claudeId: note.kept.claudeSession }, { line: true, claudeId: true });
    typeReopened([id]);
    noteChanged(id);
  };
  const routeContext: RouteContext = { processTable, routes, routed, commandEnds, nextStamp: 1 };
  const reportHandlers = createReportHandlers(model, host, routeContext);
  /** The sessions that were taken on with their process, and those whose process cannot be used now. */
  const takenOn = new Set<SessionId>();
  const letAlone = new Set<SessionId>();
  const keptReports = new KeptReports({
    dataDir,
    now: () => now().getTime(),
    openedAt,
    call: (method, params, kept) => reportHandlers.handle(method, params, kept),
    fate: (id) => (letAlone.has(id) ? 'leave' : !model.getSession(id) ? 'drop' : takenOn.has(id) ? 'apply' : 'live'),
    keepNote: async (id) => host.get(id)?.keepNote(),
    isStopping: () => stopping,
  });
  /** `app.takeReports`: `mindal-host keep` has kept a report, and found Mindal open after that. */
  const takeReports = async (params: Params): Promise<object> => {
    const name = requiredText(params, 'name');
    if (name !== BACKGROUND && !isId('s', name)) throw new MindalError('invalid_params', `${name} is no session ID`);
    await (name === BACKGROUND ? host.whenAllFound() : host.whenFound(name));
    await keptReports.replayLate(name);
    return {};
  };
  /** Takes a session on, with what its program reported meanwhile. */
  const takeOn = (...adopted: Parameters<typeof adopt>): Promise<void> => {
    const { id } = adopted[0];
    adopt(...adopted);
    takenOn.add(id);
    return keptReports.replay(id);
  };
  /** The processes that are about to become sessions which the state does not know (`session.created`). */
  const foundSessions = new Map<SessionId, { process: SessionProcess; note: SessionNote }>();
  /** The sessions of processes that the saved state does not know, or knows as closed although the process is a later one. */
  const unknownSessions: SessionId[] = [];
  /** Those of them that were still being looked for when the quit question was asked: it named them. */
  let askedUnknown: ReadonlySet<SessionId> = new Set();
  /**
   * Mindal goes: a process that is found only now goes the way of the others, unless nobody could
   * know that a quit would end it (`isAsked`). One that cannot be used is let alone, and nothing is
   * started any more.
   */
  const foundTooLate = (id: SessionId, found: FoundSession | null, isAsked: boolean): void | Promise<void> => {
    if (!found?.process) return;
    if (!endingPrograms || !isAsked) return found.process.leave();
    host.endLeftover(id, found, false);
  };
  /**
   * Ends the process that an earlier Mindal left of a session which was closed, and maybe reopened.
   * What it still knows of the history is kept while the session can be reopened.
   */
  const endClosed = (id: SessionId, found: FoundSession | null): void => {
    if (!found) return;
    const isListed = model.isListedClosed(id);
    host.endLeftover(id, found, !model.getSession(id), isListed ? (history) => keepHistory(id, history) : undefined);
  };
  // What becomes of a process that an earlier Mindal left is decided in `decide` and `decideUnknown`
  // alone; `tests/unit/left-processes.test.ts` has every case. It is ended only when the state
  // (`wasClosed`, see `isClosedRun`), a close in this run or its own note says so.
  /** What becomes of a session of the saved state, once it is known what an earlier Mindal left of it. */
  const decide = (saved: SavedSession, hosted: HostedSession, found: FoundSession | null, wasClosed: boolean): void | Promise<void> => {
    const { id } = saved;
    // Closed meanwhile, and maybe reopened: that session starts when this process is gone.
    if (!model.getSession(id) || hosted.isClosed) return endClosed(id, found);
    if (stopping) return wasClosed ? endClosed(id, found) : foundTooLate(id, found, true);
    if (!found) return restoreSession(saved, hosted);
    if (!found.process && !wasClosed) {
      if (restoreOff) model.setRestoreLine(id, null);
      letAlone.add(id);
      return host.letAlone(hosted, found, persistence.loadSnapshot(id) ?? '');
    }
    const note = parseNote(found.process?.facts.note);
    if (found.process && !note.closing && !wasClosed) return takeOn(saved, hosted, found.process, note);
    // The last Mindal was killed before the process was gone: after a close that is not in the state
    // yet, after one that was followed by a reopen (`wasClosed`: the process may not know of either), or in a quit.
    if (note.closing && !note.closed && note.reopenLine) reopenLines.set(id, note.reopenLine);
    if (note.closed) {
      model.closeSession({ session: id });
      return endClosed(id, found);
    }
    host.endLeftover(id, found, false);
    restoreSession(saved, hosted);
    typeReopened([id]);
  };
  /** What becomes of a process whose session is not in the list of the saved state. */
  const decideUnknown = (id: SessionId, found: FoundSession | null, wasClosed: boolean): void | Promise<void> => {
    if (wasClosed) return endClosed(id, found);
    if (stopping) return foundTooLate(id, found, askedUnknown.has(id));
    if (!found) return;
    if (!found.process) {
      letAlone.add(id);
      console.error(`Mindal: a process of a session ${id} that is not in ${STATE_FILE} is there, but ${found.reason}; it is let alone`);
      return;
    }
    const note = parseNote(found.process.facts.note);
    if (note.closing) return host.endLeftover(id, found, note.closed);
    const { name, mode, exec, shell } = note.session ?? { name: 'shell', mode: 'shell' as const, exec: null, shell: null };
    const cwd = (found.process.facts.folder !== null && parseOsc7(found.process.facts.folder, platform)) || home;
    foundSessions.set(id, { process: found.process, note });
    model.addFoundSession({ id, name, mode, exec, shell, cwd });
    // Its `session.created` took it on.
    takenOn.add(id);
    return keptReports.replay(id);
  };
  /**
   * The sessions and overlays that an earlier Mindal may have left a process for. When nobody can
   * tell, each of the sessions that the state names: a program that still runs must not be taken for ended.
   */
  const findLeft = async (named: readonly SessionId[]): Promise<string[]> => {
    try {
      return await backend.find();
    } catch (error) {
      console.error('Mindal: looking for programs left running failed:', error);
      leftoversError = messageOf(error);
      return [...named];
    }
  };
  try {
    const state = loaded.kind === 'loaded' ? loaded.state : null;
    const savedIds = (state?.sessions ?? []).map((s) => s.id);
    for (const [id, run] of Object.entries(state?.closedRuns ?? {})) closedRuns.set(id, run);
    const left = await findLeft([...savedIds, ...closedRuns.keys()]);
    const found = new Set(left.filter((id) => isId('s', id)));
    if (state) {
      // The user turned restore off: the closed sessions' lines lose their `VAR=value` words too
      // (a close made while restore was on kept them), so state.json holds no line as typed.
      if (savedLinesMode() === 'drop' && state.closed) state.closed = closedWithoutAssignments(state.closed, dropClosedAssignments);
      model.load(restoredState(state, found));
    }
    // The listed closed sessions keep their history for a reopen. A corrupted state's history was moved aside with it.
    const closedIds = (state?.closed ?? []).flatMap((entry) => entry.sessions.map((s) => s.id));
    if (loaded.kind !== 'corrupt') persistence.pruneSnapshots([...savedIds, ...closedIds, ...found]);
    // Each on its own: one that does not answer holds up neither the others nor, for long, the start.
    for (const saved of state?.sessions ?? []) {
      if (!found.has(saved.id)) restoreSession(saved);
      else {
        const { id } = saved;
        const hosted = host.prepare(saved);
        // Then it was reopened: a new shell, which only waits until the process is gone.
        const wasClosed = isClosedRun(id);
        host.lookUp(id, (process) => decide(saved, hosted, process, wasClosed || isClosedRun(id)), wasClosed ? undefined : hosted);
      }
    }
    for (const id of found) {
      if (savedIds.includes(id)) continue;
      // That the state calls the session closed is not enough: it may have been reopened, and that not be saved.
      const wasClosed = isClosedRun(id);
      if (!wasClosed) unknownSessions.push(id);
      host.lookUp(id, (process) => decideUnknown(id, process, wasClosed || isClosedRun(id)));
    }
    await inTime(host.whenAllFound(), ADOPT_WAIT_MS);
    // Overlays of a Mindal that was killed: they end, and nobody waits for that.
    for (const id of left.filter((name) => isId('ov', name))) {
      host.lookUp(id, (process) => {
        if (process) host.endLeftover(id, process, true);
      });
    }
    if (!state && model.listSessions().length === 0) {
      const ws = model.listWorkspaces()[0] ?? model.createWorkspace({ name: 'default', cwd: home });
      model.createSession({ workspace: ws.id });
    }
    // Saved with the lines that will not be typed dropped: they never come back at a later launch.
    persistence.saveNow();
  } catch (error) {
    // Shells that were just started would be left without a handle to stop them; programs that ran before go on.
    stopping = true;
    settingsWatcher.close();
    unsubscribe();
    persistence.dispose();
    saveNotes();
    await host.leave((session) => session.isAdopted);
    throw error;
  }

  /** The histories that sessions were asked for and that are not written yet. */
  const saves = new Map<SessionId, Promise<void>>();
  const saveSnapshot = async (id: SessionId, session: HostedSession): Promise<void> => {
    dirty.delete(id);
    try {
      // The cursor ends on the last row with text: the separator after a restart goes below it.
      const history = await session.history();
      // Without a process what is saved already stays.
      if (history === null) return;
      await chain(async () => {
        // Closed meanwhile. The shutdown closes sessions too, and theirs is still the one to save.
        if (host.get(id) !== session && !stopping) return;
        await persistence.saveSnapshot(id, history);
        // Closed while the file was being written: `session.closed` deleted it before it existed. A
        // listed closed session's history is written after this (`keepHistory`), and a reopened one's
        // file is its own.
        if (host.get(id) !== session && !model.isListedClosed(id) && !model.getSession(id)) persistence.deleteSnapshot(id);
      });
    } catch (error) {
      // Tried again in the next round: the session does not say again that something is not saved.
      if (host.get(id) === session) dirty.add(id);
      console.error(`Mindal: saving the history of ${id} failed:`, error);
    }
  };
  /** Saves the histories of these sessions, each on its own: all are asked at once. Never rejects. */
  const saveSnapshots = async (ids: Iterable<SessionId> = host.ids().filter((id) => tracked.has(id))): Promise<void> => {
    await Promise.all(
      [...ids].map((id) => {
        const session = host.get(id);
        if (!session) return;
        const save = saveSnapshot(id, session).finally(() => {
          if (saves.get(id) === save) saves.delete(id);
        });
        saves.set(id, save);
        return save;
      }),
    );
  };
  const snapshotTimer = setInterval(() => {
    // One that has not answered since an earlier round is not asked again.
    void saveSnapshots([...dirty].filter((id) => !saves.has(id)));
  }, options.snapshotIntervalMs ?? SNAPSHOT_INTERVAL_MS);
  snapshotTimer.unref();

  /**
   * `session.reopen {session?, by?}`: the entry `Model.closedEntry` finds comes back once its
   * history writes are done; each of its sessions starts with its history, a reset and the
   * `── reopened ·` separator (`preludes`, read by the `session.created` handler), then its Claude
   * line is typed in the background (`typeReopenLines`). Returns the session named by `session`, or
   * the entry's top session.
   */
  const reopenNow = async (params: Params): Promise<Session> => {
    if (stopping) throw new MindalError('internal', SHUTTING_DOWN);
    const first = model.closedEntry(params);
    const target = optionalText(params, 'session') ?? first.sessions[0]!.id;
    // The state called them closed, and a process that nobody closed is there: they come back with it.
    const returning = first.sessions.map((s) => s.id).filter((id) => unknownSessions.includes(id));
    await Promise.all(returning.map((id) => host.whenFound(id)));
    if (stopping) throw new MindalError('internal', SHUTTING_DOWN);
    const returned = model.getSession(target);
    if (returned) return returned;
    const unusable = returning.find((id) => letAlone.has(id));
    if (unusable) throw new MindalError('internal', `The process of session ${unusable} is still there and cannot be used; start Mindal again to try once more`);
    // Not for long: other reopens wait behind this one. Without it the history saved last is shown.
    await inTime(Promise.all(first.sessions.map((s) => historyWrites.get(s.id)?.catch(() => undefined))), HISTORY_WAIT_MS);
    if (stopping) throw new MindalError('internal', SHUTTING_DOWN);
    // Found again: the entry may have left the list meanwhile (`not_found` then).
    const entry = model.closedEntry({ session: target });
    const separator = `\x1b[0m\r\n${reopenSeparator(now())}\r\n`;
    const histories = await Promise.all(entry.sessions.map((s) => persistence.loadSnapshotAsync(s.id)));
    if (stopping) throw new MindalError('internal', SHUTTING_DOWN);
    // An entry that left the list during the reads makes `model.reopenSession` throw `not_found`.
    const ids = entry.sessions.map((s) => s.id);
    entry.sessions.forEach((s, i) => {
      preludes.set(s.id, (histories[i] ?? '') + separator);
      if (s.restoreLine) reopenLines.set(s.id, { line: s.restoreLine, claudeId: s.claudeSession ?? null });
    });
    let session: Session;
    try {
      session = model.reopenSession({ session: target });
    } catch (error) {
      for (const id of ids) reopenLines.delete(id);
      throw error;
    } finally {
      for (const id of ids) preludes.delete(id);
    }
    typeReopened(ids);
    return session;
  };
  // Reopens run one at a time: each waits for its entry's history before it starts the sessions.
  let reopenQueue: Promise<unknown> = Promise.resolve();
  const reopen = (params: Params): Promise<Session> => {
    const run = reopenQueue.then(() => reopenNow(params));
    reopenQueue = run.catch(() => undefined);
    return run;
  };

  const dispatchNow = createDispatch(model, host, reportHandlers, takeReports, reopen, findShell, openViewer, overlays, () => stopping, options.onSelect);
  // Whoever has the answer to a close may rely on it: Mindal may be killed right after that.
  const dispatch: Dispatch = async (method, params) => {
    const result = await dispatchNow(method, params);
    await persistence.whenSaved();
    return result;
  };

  // A command can end without OSC 133 marks (a shell without Mindal's integration, where the PTY's
  // foreground or the cached process table let `session.route` in): routed sessions (a background
  // report applied) are checked on a
  // timer as well, and one whose command no longer runs is reset as a command end would. Where the
  // session cannot tell (no foreground, no pending C), or a program runs in a session that never
  // sent an OSC 133 C (it may be another program than the attach client), a fresh process table
  // decides: a session with no `claude attach` client of its routed job under its root is reset
  // (an attach client of another job does not keep it); an unreadable table keeps it. A check
  // skips a session that was routed again or saw a command end while it awaited.
  let routedCheckPending = false;
  const checkRouted = async (): Promise<void> => {
    const fresh = freshTable(processTable);
    await Promise.all(
      [...routed].map(async ([id, entry]) => {
        const ends = commandEnds.get(id) ?? 0;
        const hosted = host.get(id);
        const activity = hosted ? await hosted.commandActivity() : false;
        // It is checked when its process is there again.
        if (hosted?.isUnknown) return;
        // Without command marks a running foreground program may be another one (`vim` after the
        // attach client ended): the fresh table must still name an attach client under the session.
        const unmarked = activity === true && hosted !== undefined && !hosted.marksCommands;
        let active = activity;
        if (activity === null || unmarked) {
          const table = await fresh();
          active = table === null || attachedSessions(table, host.rootPids(), entry.job.claudeSession, entry.job.jobId).includes(id);
        }
        if (!active && routed.get(id) === entry && (commandEnds.get(id) ?? 0) === ends) {
          processTable.clear();
          endRouted(id);
        }
      }),
    );
  };
  const routedTimer = setInterval(() => {
    if (routedCheckPending || routed.size === 0) return;
    routedCheckPending = true;
    void checkRouted()
      .catch((error: unknown) => console.error('Mindal: checking routed sessions failed:', error))
      .finally(() => {
        routedCheckPending = false;
      });
  }, options.routedCheckMs ?? ROUTED_CHECK_MS);
  routedTimer.unref();

  /** The answer about a session's program once the session is known (`HostedSession.isUnknown`), or null when that takes too long. */
  const whenKnown = async <T>(id: SessionId, late: Promise<null>, answer: () => Promise<T>): Promise<T | null> =>
    Promise.race([(host.get(id)?.whenKnown() ?? Promise.resolve()).then(answer), late]);
  const runningPrograms = async (ids: Iterable<SessionId>, timeoutMs = PROGRAM_CHECK_MS): Promise<Map<SessionId, string | null>> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)));
    /** Null when nobody can tell, undefined when nothing runs. */
    const programIn = async (id: SessionId): Promise<string | null | undefined> => {
      const session = model.getSession(id);
      if (session?.state !== 'running') return undefined;
      if (session.mode === 'exec' && session.exec !== null) return programName(session.exec);
      return whenKnown(id, late, async () => {
        const hosted = host.get(id);
        const program = hosted ? await hosted.runningProgram() : null;
        return program === null ? undefined : (program ?? null);
      });
    };
    const checked = [...new Set(ids)];
    const programs = await Promise.all(checked.map(programIn));
    clearTimeout(timer);
    const running = new Map<SessionId, string | null>();
    checked.forEach((id, i) => {
      const program = programs[i];
      // It may have ended or been closed meanwhile.
      if (program !== undefined && model.getSession(id)?.state === 'running') running.set(id, program);
    });
    return running;
  };
  /** What `programsToLose` says of one session; undefined: nothing would be lost. */
  const programToLose = async (id: SessionId): Promise<string | null | undefined> => {
    const session = model.getSession(id);
    const hosted = host.get(id);
    const isExec = session?.mode === 'exec' && session.exec !== null;
    if (isExec && namesItsProgram(session.exec!, platform)) return programName(session.exec!, platform);
    const program = hosted && (await hosted.programToLose());
    // Its line runs, whether or not a program is found below it.
    if (isExec) return program === null ? '' : (program ?? null);
    if (!hosted || program === null) return undefined;
    // Windows tells the names of processes, and the shell the line: `claude` rather than `node`.
    const { running, line } = hosted.commandState;
    if (platform === 'win32' && running && line !== null) return programOf(line, syntaxOf(id)) ?? '';
    return program ?? null;
  };
  const programsToLose = async (timeoutMs = PROGRAM_CHECK_MS): Promise<Map<SessionId, string | null>> => {
    let timer: NodeJS.Timeout | undefined;
    let isLate = false;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        isLate = true;
        resolve(null);
      }, timeoutMs);
    });
    const lookedFor = (): SessionId[] => unknownSessions.filter((id) => host.isLookedFor(id));
    const isRunning = (id: SessionId): boolean => model.getSession(id)?.state === 'running';
    const programs = new Map<SessionId, string | null | undefined>();
    for (;;) {
      // Again for those that were made during the check.
      const ids = model.listSessions().map((s) => s.id).filter((id) => isRunning(id) && !programs.has(id));
      if (ids.length === 0) {
        const open = lookedFor();
        if (isLate || open.length === 0) break;
        // Once it is found, it is a session like the others.
        await Promise.race([...open.map((id) => host.whenFound(id)), late]);
        continue;
      }
      const found = await Promise.all(ids.map((id) => whenKnown(id, late, () => programToLose(id)).catch(() => null)));
      ids.forEach((id, i) => programs.set(id, found[i]));
    }
    clearTimeout(timer);
    const lost = new Map<SessionId, string | null>();
    for (const { id } of model.listSessions()) {
      const program = programs.get(id);
      if (program !== undefined && isRunning(id)) lost.set(id, program);
    }
    askedUnknown = new Set(lookedFor());
    for (const id of askedUnknown) lost.set(id, null);
    return lost;
  };
  api?.serve({ model, dispatch, openOverlayAndWait: (params, signal) => overlays.openAndWait(params, signal) });
  // Reports that were written after their folder was read, by a hook that had found Mindal closed.
  const lateReports = host.whenAllFound().then(() => keptReports.replayAllLate());

  /**
   * A reopened session's Claude line that still waits to be typed becomes its saved line, where no
   * process keeps it in its note: the next start types it, if restore is on.
   */
  const keepReopenLines = (hasNote: (session: HostedSession) => boolean): void => {
    if (!model.getSettings().values.restore.enabled) return;
    for (const [id, { line, claudeId }] of reopenLines) {
      const hosted = host.get(id);
      if (!hosted || hasNote(hosted) || !hosted.isUntouched || commandStarts.has(id)) continue;
      model.setRestoreLine(id, line);
      model.setClaudeSession(id, claudeId);
    }
  };

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (programs: ProgramsAtShutdown = 'stop'): Promise<void> => {
    shutdownPromise ??= (async () => {
      stopping = true;
      endingPrograms = programs === 'stop';
      // Killed from here on, this Mindal leaves the next one what was asked for.
      if (endingPrograms) for (const id of host.ids()) host.get(id)?.announceEnd();
      keepReopenLines((session) => !endingPrograms && session.pid !== null);
      clearInterval(snapshotTimer);
      clearInterval(routedTimer);
      settingsWatcher.close();
      for (const id of [...viewerRecords.keys()]) forgetViewer(id);
      // Before anything is waited for: at a logout the system may end Mindal at any moment.
      try {
        persistence.saveNow();
      } catch (error) {
        console.error('Mindal: saving the state failed; it is tried again:', error);
      }
      // Asked at once and in parallel; one that does not answer in time costs only its own history.
      const histories = saveSnapshots();
      // Agents get "shutting down" answers and then "not running", never a half-stopped core.
      await api?.close();
      // After the answers to those who wait for one, and however the programs of the sessions go on.
      overlays.end();
      try {
        await inTime(histories, HISTORY_WAIT_MS);
        // Sessions stay `running` in the saved state, so they get a new shell after the restart, or go on.
        unsubscribe();
        persistence.saveNow();
      } finally {
        // The programs are ended (or left) even when saving failed; the error is then reported to the caller.
        unsubscribe();
        persistence.dispose();
        if (programs === 'stop') await host.dispose();
        else {
          saveNotes();
          await host.leave(programs === 'leave' ? undefined : (session) => session.isAdopted);
        }
        // A history that came after all, or the one of a session that was closed just before.
        await lastRound.catch(() => undefined);
      }
    })();
    return shutdownPromise;
  };

  return {
    model,
    host,
    persistence,
    dataDir,
    binDir,
    socketPath,
    api,
    corruptStateCopy,
    leftoversError,
    settings: () => model.getSettings(),
    dispatch,
    runningPrograms,
    programsToLose,
    claudeSessions: async (cwd) => {
      const dir = await claudeProjectDir(await resolveClaudeConfigDir(), cwd);
      return listClaudeSessions(dir);
    },
    backgroundClaudeJobs: async () => {
      const [configDir, table] = await Promise.all([resolveClaudeConfigDir(), processTable.read()]);
      return backgroundClaudeJobs(configDir, claudeProcessCheck(table));
    },
    claudeAttachSessions: async (jobs) => {
      // One table for every job (`backgroundClaudeJobs` read this one just before).
      const endsBefore = new Map(commandEnds);
      const table = await processTable.read();
      const roots = host.rootPids();
      const result = new Map<string, SessionId[]>();
      await Promise.all(
        jobs.map(async (job) => {
          const sessions =
            table === null ? [] : await attachedNow(model, host, routeContext, endsBefore, attachedSessions(table, roots, job.sessionId, job.jobId));
          result.set(job.sessionId, sessions);
        }),
      );
      return result;
    },
    typeLine: async (session, text, timeoutMs) => {
      await typeLine(session, text, { timeoutMs });
    },
    whenRestored: async () => {
      await host.whenAllFound();
      await lateReports;
      await Promise.all([...restoreTyping]);
    },
    whenReopened: async () => {
      await reopenQueue;
      await Promise.all([...reopenTyping]);
    },
    saveSnapshots: async () => {
      await Promise.all([saveSnapshots(), ...[...historyWrites.values()].map((write) => write.catch(() => undefined))]);
      await lastRound.catch(() => undefined);
    },
    viewerFrameUrl: (id) => {
      const viewer = model.getSession(id)?.viewer;
      if (!viewer) return null;
      if (viewer.kind === 'url') return viewer.target;
      const record = viewerRecords.get(id);
      return record ? viewerFileUrl(record.entry.token, record.entry.file) : null;
    },
    viewerResponse: (url, range) => viewerResponse(viewerEntryOf(url), url, terminalTheme, { home, range }),
    viewerPath: async (url) => {
      const entry = viewerEntryOf(url);
      if (!entry) return null;
      const found = await scopedPath(entry.scope, entry.file, new URL(url).pathname, { home });
      return 'path' in found ? found.path : null;
    },
    viewerSession: (url) => {
      const token = viewerUrlToken(url);
      const id = token === null ? undefined : viewerTokens.get(token);
      return id !== undefined && viewerRecords.has(id) ? id : null;
    },
    openViewers: () => model.openViewers(),
    shutdown,
  };
}

/**
 * Watches the data folder for changes to `settings.yaml` and calls `changed` once they have
 * settled for `debounceMs`. The folder is watched, not the file: an editor's save and
 * `atomicWrite` replace the file by a rename, which ends a watch on the file itself. When
 * `settings.yaml` is a symbolic link (into a dotfiles repository), the linked file's folder is
 * watched too: `settings set` and an editor change the linked file there. The link is followed
 * again after each change, so a link made (or pointed elsewhere) while Mindal runs is watched from
 * then on. The active theme file (`watchTheme`, after each read) is watched the same way through
 * its folder `themes/`, and through the linked file's folder when it is a symbolic link; a
 * `themes/` folder made (or removed and made again) later is noticed in the data folder, and its
 * watch moves to the new folder. A watch that fails (or cannot start) is reported and closed
 * alone; the settings stay as they are.
 */
function watchSettings(dataDir: string, debounceMs: number, changed: () => void): { close(): void; watchTheme(file: string | null): void } {
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let dataWatcher: FSWatcher | null = null;
  /** The linked file's folder, name and watcher (null when it failed) while `settings.yaml` links out of the data folder. */
  let linked: { folder: string; name: string; watcher: FSWatcher | null } | null = null;
  /**
   * The active theme file: its name in `themes/`, the folder's identity (`dev:ino`, null while it
   * is missing) and watcher (null while the folder is missing or the watch failed), and the linked
   * file's folder, name and watcher while the theme file is a symbolic link.
   */
  let theme: {
    name: string;
    folderId: string | null;
    watcher: FSWatcher | null;
    linked: { folder: string; name: string; watcher: FSWatcher | null } | null;
  } | null = null;
  /** Set when the data folder's watch reports `themes`: the folder may be another one now. */
  let themesFolderChanged = false;
  const themesFolder = join(dataDir, THEMES_FOLDER);

  const settled = (): void => {
    timer = undefined;
    followLink();
    try {
      changed();
    } catch (error) {
      console.error(`Mindal: reading ${SETTINGS_FILE} failed:`, error);
    }
  };
  const watchFolder = (folder: string, names: readonly string[], seen?: (name: string | null) => void): FSWatcher | null => {
    const files = (): string =>
      names
        .map((name) => {
          const stat = statSync(join(folder, name), { throwIfNoEntry: false });
          return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : '';
        })
        .join();
    try {
      let isQuiet = true;
      const noticed = (name: string | null): void => {
        isQuiet = false;
        seen?.(name);
        clearTimeout(timer);
        timer = setTimeout(settled, debounceMs);
        timer.unref();
      };
      const watcher = watch(folder, { persistent: false }, (_event, filename) => {
        // Some platforms give no file name: any change may be the settings then.
        const name = filename === null ? null : filename.toString();
        if (name === null || names.includes(name)) noticed(name);
      });
      // macOS begins to watch a little later, and says nothing about a change until then.
      const first = files();
      const check = setTimeout(() => {
        try {
          if (isQuiet && files() !== first) noticed(null);
        } catch {
          // It cannot be read: the next change tells.
        }
      }, WATCH_BEGIN_MS);
      check.unref();
      watcher.on('close', () => clearTimeout(check));
      watcher.on('error', (error) => {
        // Only this watch stops: the data folder's (or the linked or themes folder's) goes on.
        console.error(`Mindal: watching ${join(folder, names[0]!)} stopped:`, error);
        watcher.close();
        if (dataWatcher === watcher) dataWatcher = null;
        if (linked?.watcher === watcher) linked.watcher = null;
        if (theme?.watcher === watcher) theme.watcher = null;
        if (theme?.linked?.watcher === watcher) theme.linked.watcher = null;
      });
      return watcher;
    } catch (error) {
      console.error(`Mindal: watching ${join(folder, names[0]!)} failed:`, error);
      return null;
    }
  };
  /** Watches the folder `settings.yaml` links to, when that changed since the last look. */
  const followLink = (): void => {
    if (closed) return;
    let target: string | null;
    try {
      const path = settingsPath(dataDir);
      const resolved = linkTarget(path);
      // A missing file comes back as given, not resolved (the data folder's path may hold a link).
      target = resolved === path || resolved === join(realpathSync(dataDir), SETTINGS_FILE) ? null : resolved;
    } catch (error) {
      console.error(`Mindal: following the ${SETTINGS_FILE} link failed:`, error);
      return;
    }
    const folder = target === null ? null : dirname(target);
    const name = target === null ? null : basename(target);
    if (folder === (linked?.folder ?? null) && name === (linked?.name ?? null)) return;
    linked?.watcher?.close();
    linked = folder === null || name === null ? null : { folder, name, watcher: watchFolder(folder, [name]) };
  };
  /** The identity (`dev:ino`) of the `themes/` folder, or null while there is none. */
  const themesFolderId = (): string | null => {
    try {
      const stat = statSync(themesFolder);
      return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
    } catch {
      // Missing: the data folder's watch notices `themes/` when it is made.
      return null;
    }
  };
  /** The file a theme file links to (followed to its end), or null when it is no link. */
  const themeLinkTarget = (file: string): string | null => {
    const path = join(themesFolder, file);
    try {
      const resolved = linkTarget(path);
      // A missing file comes back as given, not resolved (the folder's path may hold a link).
      return resolved === path || resolved === join(realpathSync(themesFolder), file) ? null : resolved;
    } catch (error) {
      console.error(`Mindal: following the ${THEMES_FOLDER}/${file} link failed:`, error);
      return null;
    }
  };
  const closeTheme = (): void => {
    theme?.watcher?.close();
    theme?.linked?.watcher?.close();
    theme = null;
  };
  /**
   * Watches `themes/` for this theme file (null: a built-in theme, nothing to watch), and the
   * linked file's folder when it is a symbolic link. The watches are made again when the folder is
   * another one (removed and made again), the link points elsewhere, or a watch is gone; a missing
   * folder is tried again at the next call.
   */
  const watchTheme = (file: string | null): void => {
    if (closed) return;
    const folderChanged = themesFolderChanged;
    themesFolderChanged = false;
    if (file === null) {
      closeTheme();
      return;
    }
    const folderId = themesFolderId();
    const target = folderId === null ? null : themeLinkTarget(file);
    const folder = target === null ? null : dirname(target);
    const name = target === null ? null : basename(target);
    if (
      theme !== null &&
      !folderChanged &&
      theme.name === file &&
      theme.folderId === folderId &&
      theme.watcher !== null &&
      (theme.linked?.folder ?? null) === folder &&
      (theme.linked?.name ?? null) === name
    ) {
      return;
    }
    closeTheme();
    theme = {
      name: file,
      folderId,
      watcher: folderId === null ? null : watchFolder(themesFolder, [file]),
      linked: folder === null || name === null ? null : { folder, name, watcher: watchFolder(folder, [name]) },
    };
  };

  dataWatcher = watchFolder(dataDir, [SETTINGS_FILE, THEMES_FOLDER], (name) => {
    if (name === null || name === THEMES_FOLDER) themesFolderChanged = true;
  });
  followLink();
  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      dataWatcher?.close();
      dataWatcher = null;
      linked?.watcher?.close();
      linked = null;
      closeTheme();
    },
    watchTheme,
  };
}

/**
 * The state to load after a restart. Of the sessions without a process (`found`: those that may have
 * one) an exec session that ran has exited: its program is not started again. Owners and input locks
 * are kept.
 */
function restoredState(saved: ModelState, found: ReadonlySet<SessionId>): ModelState {
  const hasExited = (s: SavedSession): boolean => s.state === 'running' && s.mode === 'exec' && !found.has(s.id);
  return { ...saved, sessions: saved.sessions.map((s) => (hasExited(s) ? { ...s, state: 'exited' as const } : s)) };
}

/** A line the last run saved for a shell restored now, with that session's saved Claude id. */
interface SavedLine {
  session: SessionId;
  line: RestoreLine;
  claudeId: string | null;
}

/**
 * Each saved line is used once: with `type` (`restore.enabled` true), the lines of the shells
 * restored now are taken with their Claude ids and stay in the Model until `typeSavedLines` decides
 * about them; every other session's line and Claude id are dropped now (a new shell runs neither; a
 * line typed again reports itself, and a `claude` line its id, through OSC 633 E when it starts).
 * With `drop` (the user turned restore off) every line and id is dropped (the closed sessions' lines
 * only lose their `VAR=value` words: see `closedWithoutAssignments`). With `keep` (false, but the file
 * does not set `restore.enabled: false`: see `restoreTurnedOff`), the restored shells' lines and ids
 * stay as they are, not typed, for a launch whose settings can be read.
 */
function takeSavedLines(
  model: Model,
  sessions: ReadonlyArray<{ id: SessionId }>,
  newShell: ReadonlySet<SessionId>,
  mode: 'type' | 'drop' | 'keep',
): SavedLine[] {
  const taken: SavedLine[] = [];
  for (const { id } of sessions) {
    const line = model.restoreLineOf(id);
    if (mode === 'keep' && line && newShell.has(id)) continue;
    if (mode === 'type' && line && newShell.has(id)) {
      taken.push({ session: id, line, claudeId: model.claudeSessionOf(id) });
      continue;
    }
    model.setRestoreLine(id, null);
    model.setClaudeSession(id, null);
  }
  return taken;
}

/**
 * The list of closed sessions with each line's `VAR=value` words removed by `drop` (the core's
 * `dropClosedAssignments`): the lines stay, so a reopen still resumes Claude.
 */
function closedWithoutAssignments(closed: readonly ClosedEntry[], drop: (line: string, session: ClosedSession) => string): ClosedEntry[] {
  return closed.map((entry) => ({
    ...entry,
    sessions: entry.sessions.map((s) => (s.restoreLine ? { ...s, restoreLine: { ...s.restoreLine, line: drop(s.restoreLine.line, s) } } : s)),
  }));
}

/**
 * Drops from the Model a taken line (`line`) and its Claude id (`claudeId`); each only while it is
 * still the one loaded at startup (`Model.isLoaded`): a command started in the shell since, the
 * same line included, or a Claude report set its own.
 */
function dropTaken(model: Model, saved: SavedLine, drop: { line: boolean; claudeId: boolean }): void {
  if (drop.line && model.isLoaded(saved.session, 'line')) model.setRestoreLine(saved.session, null);
  if (drop.claudeId && saved.claudeId !== null && model.isLoaded(saved.session, 'claudeId')) model.setClaudeSession(saved.session, null);
}

/**
 * The resume line of a saved `claude` line (`id` in lower case, as Claude names its files), or
 * null when Claude has no conversation file for it: looked up in the line's folder
 * (`<config>/projects/<folder>/<id>.jsonl`) first, then in every project folder (ids are UUIDs, so
 * a file found elsewhere is the same conversation).
 */
async function claudeRestoreText(line: RestoreLine, id: string, configDir: string, syntax: LineSyntax): Promise<string | null> {
  const isFile = async (file: string): Promise<boolean> => {
    try {
      return (await fsp.stat(file)).isFile();
    } catch {
      return false;
    }
  };
  const name = `${id}.jsonl`;
  if (await isFile(join(await claudeProjectDir(configDir, line.cwd), name))) return claudeResumeLine(line.line, id, syntax);
  const projects = join(configDir, 'projects');
  let folders: string[];
  try {
    folders = await fsp.readdir(projects);
  } catch {
    return null;
  }
  for (const folder of folders) if (await isFile(join(projects, folder, name))) return claudeResumeLine(line.line, id, syntax);
  return null;
}

/** A background Claude job `session.route` was called for: its job id (lower case) and, when given, its session UUID. */
interface RoutedJob {
  jobId: string;
  claudeSession: string | undefined;
}

/** A session a background report was applied to: the report's stamp and job. */
interface RoutedEntry {
  stamp: number;
  job: RoutedJob;
}

interface RouteContext {
  processTable: ProcessTableReader;
  /** The sessions `session.route` named for background reports, by job id, until their command ends (`startCore`'s `routes`). */
  routes: Map<SessionId, Map<string, RoutedJob>>;
  /** The sessions given background reports, until their command ends, with the latest one's stamp and job (`startCore`'s `routed`). */
  routed: Map<SessionId, RoutedEntry>;
  /** Command ends seen per session (`startCore`'s `commandEnds`). */
  commandEnds: Map<SessionId, number>;
  /** The stamp of the next routing. */
  nextStamp: number;
}

/**
 * A lazy, shared fresh process-table read (`readFresh`: concurrent ones share one command), null
 * when the table cannot be read. Read at most once per returned function.
 */
function freshTable(processTable: ProcessTableReader): () => Promise<ProcessEntry[] | null> {
  let result: Promise<ProcessEntry[] | null> | undefined;
  return () => (result ??= processTable.readFresh());
}

/**
 * The `candidates` (the sessions a process table names with a `claude attach` client of one
 * Claude session) that are running and run a command now (a cached process table never names a
 * session that already detached; any session's command start or end clears the cache, so a new
 * attach client shows in the next read).
 * Where a session cannot tell whether a command runs (no PTY foreground, no pending OSC 133 C:
 * cmd.exe, PowerShell without PSReadLine), the client the table names under its root counts as
 * the running command (no fresh read: a detach the cached table missed is reset by the 2 s routed
 * check).
 */
async function attachedNow(
  model: Model,
  host: SessionHost,
  context: Pick<RouteContext, 'commandEnds'>,
  endsBefore: ReadonlyMap<SessionId, number>,
  candidates: SessionId[],
): Promise<SessionId[]> {
  // A command that ended since `endsBefore` (taken before the table was read: a read in flight can
  // deliver a table from before a detach) or while its session is checked (OSC 133 D/A parsed
  // during the await) drops the session: routed after the end, it would never be reset.
  const active = await Promise.all(
    candidates.map(async (id) => {
      const ends = endsBefore.get(id) ?? 0;
      if ((context.commandEnds.get(id) ?? 0) !== ends) return false;
      if (model.getSession(id)?.state !== 'running') return false;
      const hosted = host.get(id);
      const activity = hosted ? await hosted.commandActivity() : false;
      if (activity === false) return false;
      return model.getSession(id)?.state === 'running' && (context.commandEnds.get(id) ?? 0) === ends;
    }),
  );
  return candidates.filter((_, i) => active[i]);
}

/**
 * `session.route` (internal, CLI-only; `background: true` required): the Mindal sessions a report
 * of a Claude session under Claude's background supervisor (named by `claudeSession` and/or
 * `jobId`) applies to: every session whose PTY has a `claude attach <ref>` client of it and a
 * command running now (a cached process table never routes to a session that already detached);
 * with a `jobId` they join `routes` for that job (a later `background` setStatus/setBar with the
 * same `jobId` may apply to them).
 */
async function routeReport(model: Model, host: SessionHost, context: RouteContext, params: Params): Promise<{ sessions: SessionId[] }> {
  if (params?.background !== true) throw new MindalError('invalid_params', 'session.route needs background: true');
  const claudeSession = optionalText(params, 'claudeSession');
  const jobId = optionalText(params, 'jobId');
  if (claudeSession === undefined && jobId === undefined) {
    throw new MindalError('invalid_params', 'claudeSession or jobId is required for a background report');
  }
  const endsBefore = new Map(context.commandEnds);
  const table = await context.processTable.read();
  if (table === null) return { sessions: [] };
  const sessions = await attachedNow(model, host, context, endsBefore, attachedSessions(table, host.rootPids(), claudeSession, jobId));
  // A background report names its job by `jobId`: a route without one names sessions only.
  if (jobId !== undefined) {
    const job: RoutedJob = { jobId: jobId.toLowerCase(), claudeSession };
    for (const id of sessions) {
      const jobs = context.routes.get(id) ?? new Map<string, RoutedJob>();
      jobs.set(job.jobId, job);
      context.routes.set(id, jobs);
    }
  }
  return { sessions };
}

/** The methods about what a session's process holds or keeps: right after a start they wait until it is found. */
const WAITS_FOR_SESSION: ReadonlySet<string> = new Set(
  ['setStatus', 'setUserInput', 'markSeen', 'setBar', 'getBar', 'read', 'write', 'press'].map((name) => `session.${name}`),
);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The methods that a hook's or status line's report calls, besides `session.route`. */
interface ReportHandlers {
  /**
   * Applies one. A report that `mindal-host keep` had kept (`kept`) is dropped, `{ skipped: true }`,
   * where what it would change (or, for `getBar`, reads) was changed after it (`Model.isOutdated`).
   */
  handle(method: string, params: Params, kept?: KeptAt): unknown;
}

const REPORT_METHODS = ['session.setStatus', 'session.setBar', 'session.getBar', 'session.route'] as const;

function createReportHandlers(model: Model, host: SessionHost, route: RouteContext): ReportHandlers {
  /**
   * Applies a setStatus/setBar. A routed background report (internal params `background` and
   * `jobId`) applies only to a session `session.route` named for that job since its last command
   * end (else: the session, unchanged; its `claude attach` of the job ended after `session.route`),
   * and marks it routed with the job, so its command end (or the job's attach client gone) resets it.
   */
  const applyReport = (params: Params, apply: () => Session): Session => {
    if (params?.background !== true) return apply();
    const jobId = optionalText(params, 'jobId');
    if (jobId === undefined) throw new MindalError('invalid_params', 'jobId is required for a background report');
    const session = model.resolveSession(params);
    const job = route.routes.get(session.id)?.get(jobId.toLowerCase());
    if (job === undefined) return session;
    const result = apply();
    route.routed.set(session.id, { stamp: route.nextStamp++, job });
    return result;
  };

  /**
   * A setStatus/getBar/setBar of a hook or status line report carries the internal param `runId`
   * (`MINDAL_RUN_ID`): one of another program than the session's present one (a claude started
   * before the session was restored) is dropped, `{ skipped: true }` and no error, and so is one for
   * a session that is gone.
   */
  const currentRun = (params: Params, apply: () => unknown): unknown => {
    const runId = optionalText(params, 'runId');
    if (runId === undefined) return apply();
    let session: Session;
    try {
      session = model.resolveSession(params);
    } catch (error) {
      if (error instanceof MindalError && error.code === 'not_found') return { skipped: true };
      throw error;
    }
    return host.get(session.id)?.runId === runId ? apply() : { skipped: true };
  };

  const handlers: Record<(typeof REPORT_METHODS)[number], (params: Params, kept?: KeptAt) => unknown> = {
    'session.setStatus': (p, kept) => currentRun(p, () => applyReport(p, () => model.setStatus(p, kept))),
    // A routed report's Claude session belongs to the background job, not to the attach session,
    // and a Claude session the attach session recorded earlier (an interactive claude) is not open
    // there while `claude attach` runs: it is cleared.
    'session.setBar': (p, kept) =>
      currentRun(p, () => applyReport(p, () => model.setBar(p?.background === true ? { ...p, claudeSession: null } : p, kept))),
    'session.getBar': (p) => currentRun(p, () => model.getBar(p)),
    'session.route': (p) => routeReport(model, host, route, p),
  };
  return {
    handle: (method, params, kept) => {
      const isOutdated = kept !== undefined && method !== 'session.route' && model.isOutdated(String(params?.session), method === 'session.setStatus' ? 'status' : 'bar', kept);
      return isOutdated ? { skipped: true } : handlers[method as keyof typeof handlers](params, kept);
    },
  };
}

/** The protocol methods served by the core (the API server and the IPC bridge call this). */
function createDispatch(
  model: Model,
  host: SessionHost,
  reports: ReportHandlers,
  takeReports: (params: Params) => Promise<object>,
  reopen: (params: Params) => Promise<Session>,
  findShell: (value: string) => Promise<ShellSpec | null>,
  openViewer: (params: Params) => Promise<Session>,
  overlays: Overlays,
  isStopping: () => boolean,
  onSelect?: (session: SessionId) => void,
): Dispatch {
  /** A session's running process host; `exited` when it has exited. */
  const running = (session: Session): HostedSession => {
    const hosted = host.get(session.id);
    if (!hosted || hosted.state === 'exited' || session.state === 'exited') {
      throw new MindalError('exited', `Session ${session.id} has exited`);
    }
    return hosted;
  };

  const handlers: Record<string, (params: Params) => unknown> = {
    'app.ping': () => ({ pong: true }),
    'workspace.list': () => model.listWorkspaces(),
    'workspace.create': (p) => model.createWorkspace(p),
    'workspace.rename': (p) => model.renameWorkspace(p),
    'workspace.move': (p) => model.moveWorkspace(p),
    'workspace.close': (p) => model.closeWorkspace(p),
    'session.list': (p) => model.listSessions(p),
    'session.get': (p) => model.resolveSession(p),
    // A shell given for the session must be found first: none is made otherwise (nor once Mindal
    // stops meanwhile). A shell given with an exec, or not a non-empty string, is left to the
    // Model's checks.
    'session.create': async (p) => {
      const shell = p?.shell;
      const exec = p?.exec;
      const withExec = typeof exec === 'string' && exec.trim() !== '';
      if (typeof shell === 'string' && shell.trim() !== '' && !withExec) {
        const found = await findShell(shell);
        // The lookup may have waited for the login env: a shutdown meanwhile makes no session.
        if (isStopping()) throw new MindalError('internal', SHUTTING_DOWN);
        if (found === null) throw new MindalError('invalid_params', `Shell not found: ${shell.trim()}`);
      }
      return model.createSession(p);
    },
    'session.rename': (p) => model.renameSession(p),
    'session.move': (p) => model.moveSession(p),
    'session.close': (p) => model.closeSession(p),
    'session.reopen': (p) => reopen(p),
    'session.fold': (p) => model.foldSession(p),
    'session.unsplit': (p) => model.unsplitSession(p),
    'session.join': (p) => model.joinSession(p),
    'split.resize': (p) => model.resizeSplit(p),
    // The window selects the session (and shows itself when hidden); run-core has no window.
    'session.select': (p) => {
      const session = model.resolveSession(p);
      if (!onSelect) throw new MindalError('no_window', 'Mindal has no window');
      onSelect(session.id);
      return session;
    },
    ...Object.fromEntries(REPORT_METHODS.map((method) => [method, (p: Params) => reports.handle(method, p)])),
    'app.takeReports': (p) => takeReports(p),
    'session.setUserInput': (p) => model.setUserInput(p),
    'session.markSeen': (p) => model.markSeen(p),
    'view.open': (p) => openViewer(p),
    'view.close': (p) => model.closeViewer(p),
    'overlay.open': (p) => (p?.block === true ? overlays.openAndWait(p) : overlays.open(p)),
    'overlay.close': (p) => overlays.close(p),
    'session.read': async (p) => {
      const session = model.resolveSession(p);
      const lines = optionalNumber(p, 'lines');
      const hosted = host.get(session.id);
      if (!hosted) return { text: '' };
      return { text: await hosted.readText(lines === undefined ? undefined : Math.floor(lines)) };
    },
    'session.write': async (p) => {
      const session = model.resolveSession(p);
      const text = requiredText(p, 'text');
      const timeoutMs = optionalNumber(p, 'timeoutMs');
      if (timeoutMs !== undefined && timeoutMs > MAX_TIMEOUT_MS) {
        throw new MindalError('invalid_params', `timeoutMs must be a number from 0 to ${MAX_TIMEOUT_MS}`);
      }
      const hosted = running(session);
      model.agentInput(session.id);
      await hosted.write(text, { timeoutMs });
      return { ok: true };
    },
    'session.press': async (p) => {
      const session = model.resolveSession(p);
      const key = requiredText(p, 'key');
      keySequence(key); // an unknown key is rejected before anything changes
      const hosted = running(session);
      model.agentInput(session.id);
      await hosted.press(key);
      return { ok: true };
    },
  };

  /** The session that params name, or '' (what is wrong with them the method itself says). */
  const sessionIdOf = (params: Params): SessionId => {
    try {
      return model.resolveSession(params).id;
    } catch {
      return '';
    }
  };

  // `session.wait` and `events.subscribe` belong to a connection: the ApiServer serves them.
  return async (method, params) => {
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (!handler) throw new MindalError('invalid_params', `Unknown method: ${method}`);
    // What its process kept would take the place of what is set now, and its screen is not there yet.
    if (WAITS_FOR_SESSION.has(method) && host.isLookingFor) await host.whenFound(sessionIdOf(params));
    return handler(params);
  };
}
