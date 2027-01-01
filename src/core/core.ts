// startCore({dataDir, shellOverride, api, …}) wires Model + SessionHost + Persistence (and, with
// `api`, the ApiServer) and returns the dispatch function shared by the window (IPC) and the agent
// API, and `shutdown()`.
// The core follows the Model's events to drive the SessionHost (start on `session.created`, kill
// on `session.closed`) and forwards the SessionHost's reports (cwd, title, exit) to the Model. It
// also turns the shells' command starts and ends into restore lines and Claude ids in the Model,
// and what the programs state (OSC 7501, `ProgramStatus`) into statuses,
// and at startup types the saved lines into the restored shells (`typeSavedLines`). A closed
// session the Model lists for a reopen keeps its history in `history/<id>.snap`; `session.reopen`
// starts it again with that history, the `── reopened ·` separator and its Claude resume line.
import { randomBytes } from 'node:crypto';
import { constants, promises as fsp, realpathSync, statSync, unwatchFile, watch, watchFile, type FSWatcher, type Stats } from 'node:fs';
import { constants as osConstants, homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ApiServer, MAX_TIMEOUT_MS, socketPathFor } from './api-server';
import { filePosition, Model, programName, type ClosedEntry, type ClosedSession, type FilePosition, type ModelState, type Params, type ReopenLine, type RestoreLine } from './model';
import { Persistence } from './persistence';
import { ProgramStatus, type Effect, type ProgramEnds, type ProgramReport } from './program-status';
import { MindalError, type EventMessage, type Session, type SessionId, type SettingsState, type StatusState, type ViewerKind } from './protocol';
import { NodePtyBackend, type Env, type PtyBackend } from './pty-backend';
import { SessionHost, WRITE_TIMEOUT_MS, type HostedSession, type SessionHostOptions, type ShellStart } from './session-host';
import { choiceSearchesPath, defaultShellChoice, isWslShell, parseShellOverride, resolveShellChoice, runningShellKind, type ShellChoiceLookup, type ShellSpec } from './shell';
import { captureLoginEnv } from './shell-env';
import { installShellIntegration } from './shell-integration';
import { diffProblem, plainDiff } from '../diff-view/diff-text';
import { keySequence } from './keys';
import { localTimeParts } from './local-time';
import { claudeLineId, claudeResumeLine, isClaudeAttachLine, jobControlLine, keptLine, programOf, withoutAssignments, type LineSyntax } from './restore';
import { backgroundClaudeJobs, claudeProcessCheck, claudeProjectDir, listClaudeSessions, type BackgroundClaudeJob } from './claude-sessions';
import { ClaudeSearch } from './claude-search';
import { agentSessions, attachedSessions } from './claude-attach';
import { createProcessTableReader, type ProcessEntry, type ProcessTableReader } from './process-table';
import type { ClaudeSearchUpdate, ClaudeSessionRow } from './types';
import { ensureSettingsFile, linkTarget, readSettingsChoice, SETTINGS_FILE, settingsPath, themeFileName, THEMES_FOLDER } from './settings';
import { DARK_THEME, type TerminalTheme } from './terminal-theme';
import type { PathKind } from './terminal-links';
import { findTerminalPath, terminalPathContext, type TerminalPathContext } from './terminal-paths';
import { openedFileKind, scopedPath, viewerEntryUrl, viewerResponse, viewerScope, viewerUrlToken, type ViewerEntry, type ViewerResponse } from './viewer';
import { isUrlTarget, viewerKind, viewerKindError } from './viewer-target';
import { stopCounting } from './viewer-text';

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
/** How often a file viewer's file is checked for a change (`fs.watchFile`'s interval). */
export const VIEWER_WATCH_INTERVAL_MS = 500;
/** What the page of a diff without a title is called. */
const DEFAULT_DIFF_TITLE = 'Changes';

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
  beforeStart?: () => void;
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
  backend?: PtyBackend;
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

export type Dispatch = (method: string, params?: Params) => Promise<unknown>;

export interface Core {
  readonly model: Model;
  readonly host: SessionHost;
  readonly persistence: Persistence;
  readonly dataDir: string;
  /** Folder of the `mindal` shim (first on every session's PATH). */
  readonly binDir: string;
  readonly socketPath: string;
  /** Random per core start; every session gets it as `MINDAL_RUN_ID`. */
  readonly runId: string;
  /** The agent API server (`api: true`), else null. */
  readonly api: ApiServer | null;
  /** The kept copy of a corrupted `state.json` (the app says so in the window), else null. */
  readonly corruptStateCopy: string | null;
  /** The app settings in use (`<dataDir>/settings.yaml`) and the file's problems. */
  settings(): SettingsState;
  /** Runs a protocol method; rejects with a `MindalError` (`invalid_params` for an unknown method). */
  dispatch: Dispatch;
  /**
   * The programs that closing these sessions would stop (the window asks before closing them; not
   * part of the agent API): a running exec session's program, the program in a shell's
   * foreground (`''` when its name is unknown). Sessions with nothing running, exited or unknown
   * ones are left out. The sessions are checked in parallel.
   */
  runningPrograms(ids: Iterable<SessionId>): Promise<Map<SessionId, string>>;
  /** The recent Claude Code sessions of a folder (newest first; none when there is no history). */
  claudeSessions(cwd: string): Promise<ClaudeSessionRow[]>;
  /**
   * Searches what was said in the Claude Code conversations of every project (`ClaudeSearch`; not
   * part of the agent API): `onUpdate` gets the rows found so far, until the search is done or
   * `signal` ends it.
   */
  searchClaude(query: string, onUpdate: (update: ClaudeSearchUpdate) => void, signal: AbortSignal): Promise<void>;
  /** The folder of a Claude Code conversation (`cwd` null when unknown); null when there is no such conversation. */
  claudeFolder(id: string): Promise<{ cwd: string | null } | null>;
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
  /** Saves the history snapshots of all sessions started in this run now (not those restored as exited). */
  saveSnapshots(): Promise<void>;
  /**
   * The URL a session's viewer frame loads: a file viewer's `mindal-view://<token>/<the file's
   * absolute path>`, a diff viewer's `mindal-view://<token>/diff`, a URL viewer's target; null when
   * the session has no viewer.
   */
  viewerFrameUrl(session: SessionId): string | null;
  /**
   * The answer to a request of the viewer's scheme (main's protocol handler): `viewerResponse` with
   * the open viewer whose token is the URL's host and its position, the terminal's theme and font
   * and the core's home folder (a scope that resolves to it serves only the opened file); `range`
   * is the request's `Range` header.
   */
  viewerResponse(url: string, range?: string | null): Promise<ViewerResponse>;
  /**
   * The file a viewer URL names (Open in Browser opens it by its own `file://` address): null for
   * an unknown or closed token, a diff viewer, a path out of the viewer's scope or a missing file.
   */
  viewerPath(url: string): Promise<string | null>;
  /** The session whose open file or diff viewer a viewer URL belongs to (by its token), or null. */
  viewerSession(url: string): SessionId | null;
  /** The sessions that show a viewer now, with its kind and target (main's frame navigation rules). */
  openViewers(): Array<{ session: SessionId; kind: ViewerKind; target: string }>;
  /**
   * What each path printed in a session's terminal names (`terminal-paths.ts`): a regular file, a
   * folder, or null for nothing (not part of the agent API). `stat` only.
   */
  findPaths(session: SessionId, texts: readonly string[]): Promise<Array<PathKind | null>>;
  /**
   * A path clicked in a session's terminal, looked up again: a file the viewer can show
   * (`openedFileKind`) opens over the session (`shown: 'viewer'`); for any other file and a folder
   * the caller shows `path` in the file manager (`shown: 'folder'`). `not_found` when nothing is there.
   */
  openPath(session: SessionId, text: string, position: FilePosition): Promise<{ shown: 'viewer' | 'folder'; path: string }>;
  /** Closes the API server, saves the snapshots and the state, then kills every session. */
  shutdown(): Promise<void>;
}

/** An open file or diff viewer in the core: what the scheme serves it with, and its watcher's stop. */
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

/** An internal boolean parameter; false when it is not given. */
function flag(params: Params, key: string): boolean {
  const value = params?.[key];
  if (value !== undefined && typeof value !== 'boolean') throw new MindalError('invalid_params', `${key} must be a boolean`);
  return value === true;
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
  const claudeSearch = new ClaudeSearch(resolveClaudeConfigDir, { home });
  const binDir = join(dataDir, 'bin');
  const runId = randomBytes(8).toString('hex');
  const shellIntegrationDir = join(dataDir, 'shell-integration');
  options.beforeStart?.();
  installShellIntegration(shellIntegrationDir);
  try {
    ensureSettingsFile(dataDir);
  } catch (error) {
    console.error(`Mindal: writing the default ${SETTINGS_FILE} failed:`, error);
  }
  // Snapshot writes and deletes run one after another (`chain`): two writes of one session's file
  // could finish in either order, so an older snapshot could replace a newer one.
  let lastRound: Promise<void> = Promise.resolve();
  const chain = (task: () => Promise<void> | void): Promise<void> => (lastRound = lastRound.catch(() => undefined).then(task));
  // The settings are read once the watcher runs (below): until then the Model holds the defaults.
  // A session's restore line and Claude session id send no event: their changes schedule the save.
  const model = new Model({
    defaultCwd: home,
    now: () => Math.floor(now().getTime() / 1000),
    onSavedChange: () => persistence.scheduleSave(),
    // Entries that left the list without a reopen lose their history (after any write of it).
    onClosedDropped: (ids) => {
      void chain(() => {
        for (const id of ids) if (!model.isListedClosed(id) && !model.getSession(id)) persistence.deleteSnapshot(id);
      }).catch((error: unknown) => console.error('Mindal: deleting the history of closed sessions failed:', error));
    },
    reopenLine: (id) => reopenLine(id),
  });
  const persistence = new Persistence({
    dataDir,
    getState: () => model.exportState(),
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
  const stoppedClaude = new Map<SessionId, { line: RestoreLine; claudeId: string | null }>();
  /** What each session's programs stated (OSC 7501), from the first report or job stop on. */
  const programs = new Map<SessionId, ProgramStatus>();
  const programStatus = (id: SessionId): ProgramStatus => {
    let program = programs.get(id);
    if (!program) programs.set(id, (program = new ProgramStatus()));
    return program;
  };
  /** Sessions where a command line runs that the shell itself announced (OSC 633 E): its end will be seen. */
  const announced = new Set<SessionId>();
  /** The shutdown has started: restore lines stay as they are (see `commandStarted`). */
  let stopping = false;
  /** Sets the status that what a program stated, or its end, calls for. */
  const applyEffect = (id: SessionId, effect: Effect | undefined): void => {
    if (!effect || model.getSession(id)?.state !== 'running') return;
    if ('set' in effect) model.setStatedStatus(id, effect.set);
    else model.settleIdle(id);
  };
  const programStated = (id: SessionId, report: ProgramReport): void => {
    const ends: ProgramEnds = model.getSession(id)?.mode === 'exec' ? 'exec' : announced.has(id) ? 'line' : 'unknown';
    applyEffect(id, programStatus(id).report(report, ends));
  };
  /**
   * Resets a routed session (its command ended); the caller clears the process-table cache. A turn
   * that ended before stays what `session wait` reads. The end of a program that stated its status
   * (`lineEnded`, or its `clear` before) may set the same `idle`: one event then. `keepStatus`: the
   * status is another agent's by now, only the routing and the bar are reset.
   */
  const endRouted = (id: SessionId, keepStatus = false): void => {
    routes.delete(id);
    if (!routed.delete(id)) return;
    if (model.getSession(id)?.state !== 'running') return;
    const reported = model.getReported(id);
    if (!keepStatus) applyEffect(id, reported === 'done' || reported === 'error' ? { settle: true } : { set: 'idle' });
    model.setBar({ session: id, items: [] });
  };
  const backend = options.backend ?? new NodePtyBackend();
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
    backend.clearForegroundCache?.();
    if (line !== null) announced.add(id);
    const session = model.getSession(id);
    if (!session || stopping || line === null) return;
    const syntax = syntaxOf(id);
    const job = jobControlLine(line, syntax);
    if (job !== null) {
      jobLines.set(id, job);
      if (job === 'foreground') applyEffect(id, programs.get(id)?.resumed());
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
    backend.clearForegroundCache?.();
    endRouted(id);
  };
  const lineEnded = (id: SessionId, exitCode: number | null): void => {
    const job = jobLines.get(id);
    jobLines.delete(id);
    announced.delete(id);
    const jobStop = exitCode !== null && JOB_STOP_EXIT_CODES.has(exitCode);
    const keepCode = exitCode !== null && (KILLED_EXIT_CODES.has(exitCode) || jobStop);
    // `fg %9` / `%9` for a job that does not exist ends with 1 (the shell's "no such job"): the
    // stopped job is still alive, so its line stays.
    const noSuchJob = job === 'foreground' && exitCode === FG_NO_SUCH_JOB_EXIT_CODE;
    // No program at the terminal ended with a `jobs`/`bg` line.
    if (jobStop) programStatus(id).lineEnded('stopped');
    else if (job !== 'other') applyEffect(id, programs.get(id)?.lineEnded(noSuchJob ? 'noJob' : 'ended'));
    // The program that set a kept-aside status message is gone (also when it ended without its
    // hooks; the fallback for a later `claude` whose UserPromptSubmit hook could not read its JSON
    // and so sent `keepMsg`), unless it is still a live job: the job control only stopped it (Ctrl+Z: `fg`
    // resumes it, message and all), or the line was `jobs`/`bg` or `fg` for no such job.
    if (!jobStop && job !== 'other' && !noSuchJob) model.dropKeptMsg(id);
    if (!stopping && job !== 'other' && !noSuchJob && !keepCode) model.setRestoreLine(id, null);
    // A reopen happens within the run: a `claude` killed from outside (`KILLED_EXIT_CODES`) is no
    // longer running, so only a live job (stopped, or left by a job-control line) keeps its line.
    if (!stopping && job !== 'other' && !noSuchJob && !jobStop) claudeLines.delete(id);
    const claudeLine = claudeLines.get(id);
    if (!stopping && jobStop && claudeLine) {
      stoppedClaude.set(id, { line: claudeLine, claudeId: model.isLoaded(id, 'claudeId') ? null : model.claudeSessionOf(id) });
    }
    // The job an `fg`/`%…` resumed ended (not stopped again, nor "no such job").
    if (!stopping && job === 'foreground' && !noSuchJob && !jobStop) stoppedClaude.delete(id);
  };
  const forget = (id: SessionId): void => {
    routes.delete(id);
    routed.delete(id);
    commandEnds.delete(id);
    commandStarts.delete(id);
    jobLines.delete(id);
    claudeLines.delete(id);
    stoppedClaude.delete(id);
    programs.delete(id);
    announced.delete(id);
  };
  /** True while the Model applies a title reported by the host (see `onEvent`). */
  let titleChange = false;
  /** The active terminal theme (`terminal.theme`), which main's terminals answer colour queries from. */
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
    runId,
    home,
    shellIntegrationDir,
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
        applyEffect(id, programs.get(id)?.exited());
        forget(id);
        model.setExited(id, code);
      },
      onCommandStart: commandStarted,
      onCommandEnd: commandEnded,
      onLineEnd: lineEnded,
      onProgramStatus: programStated,
    },
  });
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
   * shutdown started, the session was closed during the wait, or `cancelled` says so; resolves
   * whether it was typed.
   */
  const typeLine = async (
    id: SessionId,
    text: string,
    options: { timeoutMs?: number; cancelled?: () => boolean; prompt?: boolean } = {},
  ): Promise<boolean> => {
    const hosted = host.get(id);
    if (!hosted) throw new MindalError('not_found', `Session not found: ${id}`);
    const { timeoutMs = WRITE_TIMEOUT_MS, cancelled, prompt = false } = options;
    return hosted.writeLine(text, { timeoutMs, prompt, cancelled: () => stopping || host.get(id) !== hosted || (cancelled?.() ?? false) });
  };
  /**
   * Types the lines saved by the last run into their restored shells (`restore.enabled`): a
   * `claude` line as its resume line (`claudeResumeLine`), only when a Claude id was saved and
   * Claude has that conversation's file (a session that got no message cannot be resumed); a
   * `claude attach` line and other programs' lines as they were typed; a line whose program
   * `restore.commands` no longer lists is not typed. A line is typed only at the shell's first
   * prompt mark (OSC 133 A), never after the quiet fallback alone: a startup file may wait for
   * input then. A taken line and its Claude id stay in the Model until this decision, so a quit
   * before it saves them as they were: a line not typed is then dropped, and so is the Claude id
   * of a line that is not a `claude` resume line. A typed line is dropped as well (each saved line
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
          const typed = await typeLine(session, text, { timeoutMs: RESTORE_READY_TIMEOUT_MS, cancelled: started, prompt: true });
          // Typed: dropped at once (the shell's E of the typed line comes later, with the PTY's output).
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

  /** Sessions with output since their last snapshot. */
  const dirty = new Set<SessionId>();
  /**
   * Sessions started in this run. The others were restored without a process: their terminal
   * never changes, and their saved snapshot (without the restart separator and the exit line
   * shown under it) stays as it is, so each restart shows one such pair, not one more each time.
   */
  const tracked = new Set<SessionId>();
  const track = (session: HostedSession): void => {
    tracked.add(session.id);
    session.onOutput(() => dirty.add(session.id));
  };

  /** The history and separator of each session a reopen is about to start (`session.reopen`). */
  const preludes = new Map<SessionId, string>();
  /** The history writes of closed sessions the Model lists, until they are done. */
  const historyWrites = new Map<SessionId, Promise<void>>();
  /**
   * Writes a listed closed session's history to its snapshot, after the snapshot writes before it
   * (`chain`); not when the session left the list meanwhile (its drop deletes the file after this).
   */
  const keepHistory = (id: SessionId, history: Promise<string | null>): void => {
    const write = chain(async () => {
      const text = await history;
      if (text !== null && model.isListedClosed(id)) await persistence.saveSnapshot(id, text);
    });
    historyWrites.set(id, write);
    void write
      .catch((error: unknown) => console.error(`Mindal: saving the history of closed ${id} failed:`, error))
      .finally(() => {
        if (historyWrites.get(id) === write) historyWrites.delete(id);
      });
  };

  // Viewers: each open file viewer's random token (the host of its `mindal-view:` URLs, never shown)
  // and scope, and the watcher of its file; a diff viewer's token and its text. Kept in step with
  // `session.viewer` and `session.closed`.
  const viewerWatchIntervalMs = options.viewerWatchIntervalMs ?? VIEWER_WATCH_INTERVAL_MS;
  const refusedViewerOrigins = new Set((options.refusedViewerOrigins ?? []).map(originOf));
  /** The open file and diff viewers by session. */
  const viewerRecords = new Map<SessionId, ViewerRecord>();
  /** The session of each open file or diff viewer's token. */
  const viewerTokens = new Map<string, SessionId>();
  /** The text of a diff on its way from `view.diff` to its viewer's record (`syncViewer`). */
  const arrivingDiffs = new Map<SessionId, string>();
  const forgetViewer = (id: SessionId): void => {
    const record = viewerRecords.get(id);
    if (!record) return;
    record.stop();
    stopCounting(record.entry.token);
    viewerRecords.delete(id);
    viewerTokens.delete(record.entry.token);
  };
  const newViewerToken = (): string => randomBytes(16).toString('hex');
  /** Keeps a session's viewer in place of the one before. */
  const keepViewer = (id: SessionId, entry: ViewerEntry, stop: () => void): void => {
    forgetViewer(id);
    viewerRecords.set(id, { entry, stop });
    viewerTokens.set(entry.token, id);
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
   * same kind and `js` keeps its token and watcher (a revision bump); any other file viewer gets a
   * new token, scope and watcher (no watcher for `text`, whose page follows its file itself). A
   * diff over a diff keeps the token, so that the open page takes the new text. A URL viewer or
   * none has none of them.
   */
  const syncViewer = (session: Session): void => {
    const viewer = session.viewer;
    const record = viewerRecords.get(session.id);
    if (viewer?.kind === 'diff') {
      const shown = record?.entry.kind === 'diff' ? record.entry : null;
      const token = shown?.token ?? newViewerToken();
      // Without a new text the diff viewer keeps the one it has.
      const diff = arrivingDiffs.get(session.id) ?? shown?.diff;
      if (diff === undefined) {
        forgetViewer(session.id);
        throw new Error(`the diff viewer of ${session.id} has no text`);
      }
      arrivingDiffs.delete(session.id);
      keepViewer(session.id, { token, kind: 'diff', title: viewer.target, diff, revision: viewer.revision }, () => undefined);
      return;
    }
    if (viewer && viewer.kind !== 'url' && record && record.entry.kind === viewer.kind && record.entry.file === viewer.target && record.entry.js === viewer.js) return;
    forgetViewer(session.id);
    if (!viewer || viewer.kind === 'url') return;
    const scope = viewer.kind === 'text' ? null : viewerScope(viewer.target, home);
    const stop = viewer.kind === 'text' ? () => undefined : watchViewerFile(session.id, viewer.target);
    keepViewer(session.id, { token: newViewerToken(), kind: viewer.kind, file: viewer.target, scope, js: viewer.js }, stop);
  };
  /** The session of the open file or diff viewer whose token is a viewer URL's host. */
  const viewerSessionOf = (url: string): SessionId | null => {
    const token = viewerUrlToken(url);
    return (token === null ? undefined : viewerTokens.get(token)) ?? null;
  };
  const viewerEntryOf = (url: string): ViewerEntry | undefined => {
    const id = viewerSessionOf(url);
    return id === null ? undefined : viewerRecords.get(id)?.entry;
  };
  /**
   * `view.open {session, workspace?, target, js?, line?, column?}`: the target is checked again (the
   * CLI checks what it can before it connects): an http(s) URL whose origin is not refused, or an
   * absolute path of a regular file that is markdown, HTML or text (`openedFileKind`); `js` only for
   * an HTML file, a line only for a text file. A file's path is normalized, a URL is kept as its
   * `href`. Returns the session with its viewer.
   */
  const openViewer = async (params: Params): Promise<Session> => {
    model.resolveSession(params);
    const given = requiredText(params, 'target');
    if (given.trim() === '') throw new MindalError('invalid_params', 'target is required');
    const js = params?.js ?? false;
    if (typeof js !== 'boolean') throw new MindalError('invalid_params', 'js must be true or false');
    const position = filePosition(params);
    let kind: ViewerKind;
    let target: string;
    if (isUrlTarget(given)) {
      if (viewerKind(given) !== 'url') throw new MindalError('invalid_params', viewerKindError(given));
      kind = 'url';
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
      try {
        await fsp.access(target, constants.R_OK);
      } catch {
        throw new MindalError('invalid_params', `Cannot read ${target}`);
      }
      const opened = await openedFileKind(target);
      if (opened === null) throw new MindalError('invalid_params', viewerKindError(target, 'it is not a text file'));
      if (opened === 'file') throw new MindalError('invalid_params', viewerKindError(target, 'a picture, sound or video opens only by a click on its path'));
      kind = opened;
    }
    if (js && kind !== 'html') throw new MindalError('invalid_params', 'js applies to HTML files only');
    if (position.line !== null && kind !== 'text') throw new MindalError('invalid_params', 'line applies to text files only');
    if (stopping) throw new MindalError('internal', 'Mindal is shutting down');
    return model.openViewer({ session: params?.session, workspace: params?.workspace, kind, target, js, ...position });
  };

  /**
   * `view.diff {session, workspace?, diff, title?}`: shows a diff in the session's viewer, in the
   * open page when that shows a diff already. The text is made plain and checked again (the CLI does
   * both before it connects) and kept in memory with the viewer, never in the Model. Control
   * characters in the title become spaces: it is one line in the strip, and the CLI prints it raw.
   * Returns the session.
   */
  const showDiff = (params: Params): Session => {
    const session = model.resolveSession(params);
    const diff = plainDiff(requiredText(params, 'diff'));
    const title = optionalText(params, 'title')?.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim() || DEFAULT_DIFF_TITLE;
    const problem = diffProblem(diff);
    if (problem !== null) throw new MindalError('invalid_params', problem);
    if (stopping) throw new MindalError('internal', 'Mindal is shutting down');
    arrivingDiffs.set(session.id, diff);
    return model.openViewer({ session: session.id, kind: 'diff', target: title });
  };

  /**
   * Whether a session's shell runs in WSL. One that never spawned here (an exited session of the
   * last run) is judged by the shell it would start now: its own, else `terminal.shell`.
   */
  const inWsl = (session: Session): boolean => {
    const hosted = host.get(session.id);
    if (host.platform !== 'win32' || session.mode === 'exec' || hosted?.shell) return hosted?.inWsl ?? false;
    return isWslShell(shellStart(session.shell ?? model.getSettings().values.terminal.shell).shell.file, host.platform);
  };
  /** Where the paths printed in a session's terminal are looked up. */
  const pathContext = (id: SessionId): Promise<TerminalPathContext> => {
    const session = model.resolveSession({ session: id });
    return terminalPathContext({
      platform: host.platform,
      home,
      hostname: hostname(),
      cwd: session.cwd || null,
      workspaceFolder: model.resolveWorkspace(session.workspace).cwd,
      wsl: inWsl(session),
    });
  };
  const findPaths: Core['findPaths'] = async (id, texts) => {
    const context = await pathContext(id);
    return Promise.all(texts.map(async (text) => (await findTerminalPath(text, context))?.kind ?? null));
  };
  const openPath: Core['openPath'] = async (id, text, position) => {
    const found = await findTerminalPath(text, await pathContext(id));
    if (!found) throw new MindalError('not_found', `File not found: ${text}`);
    const kind = found.kind === 'file' ? await openedFileKind(found.path) : null;
    if (stopping) throw new MindalError('internal', 'Mindal is shutting down');
    if (kind === null) return { shown: 'folder', path: found.path };
    model.openViewer({ session: id, kind, target: found.path, ...position });
    return { shown: 'viewer', path: found.path };
  };

  const onEvent = (message: EventMessage): void => {
    switch (message.event) {
      case 'session.created': {
        const prelude = preludes.get(message.data.id);
        preludes.delete(message.data.id);
        track(host.start(message.data, prelude === undefined ? {} : { prelude }));
        break;
      }
      case 'session.viewer':
        syncViewer(message.data);
        break;
      case 'session.closed': {
        const id = message.data.id;
        forgetViewer(id);
        // A session the Model lists for a reopen keeps its history, as it was at the close.
        const listed = model.isListedClosed(id);
        const history = host.close(id, { history: listed });
        forget(id);
        dirty.delete(id);
        tracked.delete(id);
        if (listed) keepHistory(id, history);
        else persistence.deleteSnapshot(id);
        break;
      }
    }
    // Statuses are not saved. A title change alone schedules no save either: programs animate
    // their titles (Claude Code several times a second), and the title is only restored for an
    // exited session, so it is written with the next other change, the exit or the shutdown.
    // Bars, viewers and settings are not saved either.
    if (
      message.event === 'session.status' ||
      message.event === 'session.bar' ||
      message.event === 'session.viewer' ||
      message.event === 'settings.changed' ||
      titleChange
    ) {
      return;
    }
    persistence.scheduleSave();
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
  /** The lines the last run saved, taken at startup (see `takeSavedLines`). */
  let savedLines: SavedLine[] = [];
  try {
    if (loaded.kind === 'loaded') {
      const restored = restoreState(loaded.state);
      const mode = model.getSettings().values.restore.enabled ? 'type' : restoreOff ? 'drop' : 'keep';
      // The user turned restore off: the closed sessions' lines lose their `VAR=value` words too
      // (a close made while restore was on kept them), so state.json holds no line as typed.
      if (mode === 'drop' && restored.state.closed) restored.state.closed = closedWithoutAssignments(restored.state.closed, dropClosedAssignments);
      model.load(restored.state);
      // The listed closed sessions keep their history for a reopen.
      const closedIds = (restored.state.closed ?? []).flatMap((entry) => entry.sessions.map((s) => s.id));
      persistence.pruneSnapshots([...restored.state.sessions.map((s) => s.id), ...closedIds]);
      const separator = `\x1b[0m\r\n${restartSeparator(now())}\r\n`;
      for (const s of restored.state.sessions) {
        const prelude = (persistence.loadSnapshot(s.id) ?? '') + separator;
        if (restored.newShell.has(s.id)) {
          track(host.start(s, { prelude }));
        } else {
          host.restoreExited(s, `${prelude}${RESTARTED_EXITED_LINE}\r\n`, s.exitCode);
        }
      }
      savedLines = takeSavedLines(model, restored.state.sessions, restored.newShell, mode);
    } else {
      // A corrupted state's history was moved aside with it: only a first launch prunes leftovers.
      if (loaded.kind === 'missing') persistence.pruneSnapshots([]);
      const ws = model.createWorkspace({ name: 'default', cwd: home });
      model.createSession({ workspace: ws.id });
    }
    // Saved with the lines that will not be typed dropped: they never come back at a later launch.
    persistence.saveNow();
  } catch (error) {
    // Do not leave started shells behind without a handle to stop them.
    settingsWatcher.close();
    unsubscribe();
    persistence.dispose();
    await host.dispose();
    throw error;
  }

  // The typing waits for each shell's first prompt in the background.
  const restoring = savedLines.length > 0 ? typeSavedLines(savedLines) : Promise.resolve();

  const saveSnapshot = async (id: SessionId): Promise<void> => {
    // A closed session's exit line marks it dirty again after `session.closed`: drop it here too.
    dirty.delete(id);
    const session = host.get(id);
    if (!session) return;
    await session.flush();
    if (host.get(id) !== session) return; // closed meanwhile
    // The cursor ends on the last row with text: the separator after a restart goes below it.
    await persistence.saveSnapshot(id, session.snapshot());
    // Closed while the file was being written: `session.closed` deleted it before it existed. A
    // listed closed session's history is written after this (`keepHistory`), and a reopened one's
    // file is its own.
    if (host.get(id) !== session && !model.isListedClosed(id) && !model.getSession(id)) persistence.deleteSnapshot(id);
  };
  const saveSnapshots = async (ids: Iterable<SessionId> = host.ids().filter((id) => tracked.has(id))): Promise<void> => {
    for (const id of [...ids]) {
      try {
        await saveSnapshot(id);
      } catch (error) {
        console.error(`Mindal: saving the history of ${id} failed:`, error);
      }
    }
  };
  // Snapshot rounds run one after another, with the closed sessions' history writes (`chain`).
  const runRound = (ids?: Iterable<SessionId>): Promise<void> => chain(() => saveSnapshots(ids));
  let timerRoundPending = false;
  const snapshotTimer = setInterval(() => {
    if (timerRoundPending) return; // the previous timer round is still writing
    timerRoundPending = true;
    void runRound(dirty).finally(() => {
      timerRoundPending = false;
    });
  }, options.snapshotIntervalMs ?? SNAPSHOT_INTERVAL_MS);
  snapshotTimer.unref();

  /**
   * Types the Claude lines of reopened sessions (`session.reopen`), whatever `restore.enabled` and
   * `restore.commands` say: a `claude` line (recorded as its resume line) with the session's Claude
   * id, only when Claude still has that conversation's file (`claudeRestoreText`), then the Claude
   * id is set again; a `claude attach` line as it is; no other line. Typed at the new shell's first
   * prompt mark (`RESTORE_READY_TIMEOUT_MS`), never when the user ran a command or typed at the
   * prompt first, nor into a shell Mindal does not inject (it never shows a prompt mark).
   */
  const typeReopenLines = async (sessions: readonly ClosedSession[]): Promise<void> => {
    let configDir: Promise<string> | null = null;
    await Promise.all(
      sessions.map(async (saved) => {
        const { id, restoreLine: line } = saved;
        const hosted = host.get(id);
        if (!line || !hosted) return;
        const starts = commandStarts.get(id) ?? 0;
        const cancelled = (): boolean => (commandStarts.get(id) ?? 0) !== starts || hosted.typedAtPrompt;
        try {
          await hosted.whenSpawned();
          if (!hosted.integrated) return;
          const syntax = syntaxOf(id);
          if (programOf(line.line, syntax) !== 'claude') return;
          const attach = isClaudeAttachLine(line.line, syntax);
          const claudeId = saved.claudeSession ?? null;
          let text: string | null = line.line;
          if (!attach) {
            configDir ??= resolveClaudeConfigDir();
            text = claudeId === null ? null : await claudeRestoreText(line, claudeId.toLowerCase(), await configDir, syntax);
          }
          if (text === null || stopping || host.get(id) !== hosted || cancelled()) return;
          const typed = await typeLine(id, text, { timeoutMs: RESTORE_READY_TIMEOUT_MS, cancelled, prompt: true });
          if (typed && !attach && !stopping && host.get(id) === hosted) model.setClaudeSession(id, claudeId);
        } catch (error) {
          if (stopping || host.get(id) !== hosted || (error instanceof MindalError && error.code === 'exited')) return;
          console.error(`Mindal: typing the Claude line of reopened ${id} failed:`, error);
        }
      }),
    );
  };
  /** The typing of reopened sessions' Claude lines still running (`whenReopened`). */
  const reopenTyping = new Set<Promise<void>>();
  /**
   * `session.reopen {session?, by?}`: the entry `Model.closedEntry` finds comes back once its
   * history writes are done; each of its sessions starts with its history, a reset and the
   * `── reopened ·` separator (`preludes`, read by the `session.created` handler), then its Claude
   * line is typed in the background (`typeReopenLines`). Returns the session named by `session`, or
   * the entry's top session.
   */
  const reopenNow = async (params: Params): Promise<Session> => {
    if (stopping) throw new MindalError('internal', 'Mindal is shutting down');
    const first = model.closedEntry(params);
    const target = optionalText(params, 'session') ?? first.sessions[0]!.id;
    await Promise.all(first.sessions.map((s) => historyWrites.get(s.id)?.catch(() => undefined)));
    if (stopping) throw new MindalError('internal', 'Mindal is shutting down');
    // Found again: the entry may have left the list meanwhile (`not_found` then).
    const entry = model.closedEntry({ session: target });
    const separator = `\x1b[0m\r\n${reopenSeparator(now())}\r\n`;
    const histories = await Promise.all(entry.sessions.map((s) => persistence.loadSnapshotAsync(s.id)));
    if (stopping) throw new MindalError('internal', 'Mindal is shutting down');
    // An entry that left the list during the reads makes `model.reopenSession` throw `not_found`.
    entry.sessions.forEach((s, i) => preludes.set(s.id, (histories[i] ?? '') + separator));
    let session: Session;
    try {
      session = model.reopenSession({ session: target });
    } finally {
      for (const s of entry.sessions) preludes.delete(s.id);
    }
    const typing = typeReopenLines(entry.sessions).finally(() => reopenTyping.delete(typing));
    reopenTyping.add(typing);
    return session;
  };
  // Reopens run one at a time: each waits for its entry's history before it starts the sessions.
  let reopenQueue: Promise<unknown> = Promise.resolve();
  const reopen = (params: Params): Promise<Session> => {
    const run = reopenQueue.then(() => reopenNow(params));
    reopenQueue = run.catch(() => undefined);
    return run;
  };

  const routeContext: RouteContext = { runId, processTable, routes, routed, commandEnds, nextStamp: 1 };
  const dispatch = createDispatch(model, host, routeContext, programs, reopen, findShell, openViewer, showDiff, () => stopping, options.onSelect);

  // A command can end without OSC 133 marks (a shell without Mindal's integration, where the PTY's
  // foreground or the cached process table let `session.route` in): routed sessions (a background
  // report applied) are checked on a
  // timer as well, and one whose command no longer runs is reset as a command end would. Where the
  // session cannot tell (no foreground, no pending C), or a program runs in a session that never
  // sent an OSC 133 C (it may be another program than the attach client), a fresh process table
  // decides: a session with no `claude attach` client of its routed job under its root is reset
  // (an attach client of another job does not keep it); an unreadable table keeps it. A check
  // skips a session that was routed again or saw a command end while it awaited. What the ended
  // client stated ends too, unless the table names an agent there (a client of another job, a plain
  // `claude`, `codex` or `kiro-cli`) and something is stated: that is this agent's, so it stays with
  // the status.
  let routedCheckPending = false;
  const checkRouted = async (): Promise<void> => {
    const fresh = freshTable(processTable);
    await Promise.all(
      [...routed].map(async ([id, entry]) => {
        const ends = commandEnds.get(id) ?? 0;
        const hosted = host.get(id);
        const activity = hosted ? await hosted.commandActivity() : false;
        // Without command marks a running foreground program may be another one (`vim` after the
        // attach client ended): the fresh table must still name an attach client under the session.
        const unmarked = activity === true && hosted !== undefined && !hosted.marksCommands;
        let active = activity;
        let agentRuns = false;
        if (activity === null || unmarked) {
          const table = await fresh();
          active = table === null || attachedSessions(table, host.rootPids(), entry.job.claudeSession, entry.job.jobId).includes(id);
          agentRuns = !active && table !== null && agentSessions(table, host.rootPids()).includes(id);
        }
        if (!active && routed.get(id) === entry && (commandEnds.get(id) ?? 0) === ends) {
          processTable.clear();
          const program = programs.get(id);
          const keepStatus = agentRuns && program !== undefined && program.stated !== null;
          if (!keepStatus) applyEffect(id, program?.lineEnded('ended'));
          endRouted(id, keepStatus);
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

  const runningPrograms = async (ids: Iterable<SessionId>): Promise<Map<SessionId, string>> => {
    const checks = [...new Set(ids)].map(async (id): Promise<[SessionId, string | null]> => {
      const session = model.getSession(id);
      if (!session || session.state !== 'running') return [id, null];
      if (session.mode === 'exec' && session.exec !== null) return [id, programName(session.exec)];
      return [id, (await host.get(id)?.runningProgram()) ?? null];
    });
    const running = new Map<SessionId, string>();
    for (const [id, program] of await Promise.all(checks)) if (program !== null) running.set(id, program);
    return running;
  };
  api?.serve({ model, dispatch });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    stopping = true;
    shutdownPromise ??= (async () => {
      clearInterval(snapshotTimer);
      clearInterval(routedTimer);
      settingsWatcher.close();
      claudeSearch.dispose();
      for (const id of [...viewerRecords.keys()]) forgetViewer(id);
      // Agents get "shutting down" answers and then "not running", never a half-stopped core.
      await api?.close();
      try {
        // Runs after a timer round already writing, so nothing writes after it or during dispose.
        await runRound();
        // Sessions stay `running` in the saved state, so they get a new shell after the restart.
        unsubscribe();
        // A close during the round (the window's) queued its history write after it.
        await lastRound.catch(() => undefined);
        persistence.saveNow();
      } finally {
        // The sessions are killed even when saving failed; the error is then reported to the caller.
        unsubscribe();
        persistence.dispose();
        await host.dispose();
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
    runId,
    api,
    corruptStateCopy,
    settings: () => model.getSettings(),
    dispatch,
    runningPrograms,
    claudeSessions: async (cwd) => {
      const dir = await claudeProjectDir(await resolveClaudeConfigDir(), cwd);
      return listClaudeSessions(dir);
    },
    searchClaude: (query, onUpdate, signal) => claudeSearch.search(query, onUpdate, signal),
    claudeFolder: (id) => claudeSearch.folderOf(id),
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
    whenRestored: () => restoring,
    whenReopened: async () => {
      await reopenQueue;
      await Promise.all([...reopenTyping]);
    },
    saveSnapshots: () => runRound(),
    viewerFrameUrl: (id) => {
      const viewer = model.getSession(id)?.viewer;
      if (!viewer) return null;
      if (viewer.kind === 'url') return viewer.target;
      const record = viewerRecords.get(id);
      return record ? viewerEntryUrl(record.entry) : null;
    },
    viewerResponse: (url, range) => {
      const id = viewerSessionOf(url);
      const position = id === null ? undefined : (model.getSession(id)?.viewer ?? undefined);
      const { 'font-family': family, 'font-size': size } = model.getSettings().values.terminal;
      return viewerResponse(viewerEntryOf(url), url, terminalTheme, { home, range, position, font: { family, size } });
    },
    viewerPath: async (url) => {
      const entry = viewerEntryOf(url);
      if (!entry || entry.kind === 'diff') return null;
      const found = await scopedPath(entry.scope, entry.file, new URL(url).pathname, { home });
      return 'path' in found ? found.path : null;
    },
    viewerSession: viewerSessionOf,
    openViewers: () => model.openViewers(),
    findPaths,
    openPath,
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
    try {
      const watcher = watch(folder, { persistent: false }, (_event, filename) => {
        // Some platforms give no file name: any change may be the settings then.
        const name = filename === null ? null : filename.toString();
        if (name !== null && !names.includes(name)) return;
        seen?.(name);
        clearTimeout(timer);
        timer = setTimeout(settled, debounceMs);
        timer.unref();
      });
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
 * The state to load after a restart and which sessions get a new shell: shell sessions that were
 * running (title cleared: the new shell sets its own). Exec sessions that were running become
 * exited (their program is not restarted); sessions that had exited stay so. Owners and input
 * locks are kept.
 */
function restoreState(saved: ModelState): { state: ModelState; newShell: Set<SessionId> } {
  const newShell = new Set<SessionId>();
  const sessions = saved.sessions.map((s) => {
    if (s.state === 'running' && s.mode === 'shell') {
      newShell.add(s.id);
      return { ...s, title: '' };
    }
    return s.state === 'running' ? { ...s, state: 'exited' as const } : s;
  });
  return { state: { ...saved, sessions }, newShell };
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
  runId: string;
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

/** The protocol methods served by the core (the API server and the IPC bridge call this). */
function createDispatch(
  model: Model,
  host: SessionHost,
  route: RouteContext,
  programs: ReadonlyMap<SessionId, ProgramStatus>,
  reopen: (params: Params) => Promise<Session>,
  findShell: (value: string) => Promise<ShellSpec | null>,
  openViewer: (params: Params) => Promise<Session>,
  showDiff: (params: Params) => Session,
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

  /**
   * Applies a setStatus/setBar. A routed background report (internal params `background` and
   * `jobId`) applies only to a session `session.route` named for that job since its last command
   * end (else: the session, unchanged; its `claude attach` of the job ended after `session.route`),
   * and marks it routed with the job, so its command end (or the job's attach client gone) resets it;
   * also when `setStatus` found that the hook does not apply.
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
   * (`MINDAL_RUN_ID`): one of another run (a claude started before Mindal restarted) is dropped,
   * `{ skipped: true }` and no error, before its session is resolved.
   */
  const currentRun = (params: Params, apply: () => unknown): unknown => {
    const runId = optionalText(params, 'runId');
    return runId !== undefined && runId !== route.runId ? { skipped: true } : apply();
  };

  /**
   * A setStatus. A hook's (internal params `hook` and, for a Stop hook that names only background
   * shells, `shellsLeft`) yields to what the session's program stated (`ProgramStatus.hook`): one
   * that does not apply gives the session, unchanged.
   */
  const setStatus = (params: Params): Session => {
    const hook = flag(params, 'hook');
    const shellsLeft = flag(params, 'shellsLeft');
    if (hook) {
      const session = model.resolveSession(params);
      // An unknown state applies here: the Model refuses it.
      if (programs.get(session.id)?.hook(params?.state as StatusState, shellsLeft) === false) return session;
    }
    return model.setStatus(params);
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
        if (isStopping()) throw new MindalError('internal', 'Mindal is shutting down');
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
    'session.setStatus': (p) => currentRun(p, () => applyReport(p, () => setStatus(p))),
    'session.setUserInput': (p) => model.setUserInput(p),
    'session.markSeen': (p) => model.markSeen(p),
    // A routed report's Claude session belongs to the background job, not to the attach session,
    // and a Claude session the attach session recorded earlier (an interactive claude) is not open
    // there while `claude attach` runs: it is cleared.
    'session.setBar': (p) =>
      currentRun(p, () => applyReport(p, () => model.setBar(p?.background === true ? { ...p, claudeSession: null } : p))),
    'session.getBar': (p) => currentRun(p, () => model.getBar(p)),
    'session.route': (p) => routeReport(model, host, route, p),
    'view.open': (p) => openViewer(p),
    'view.diff': (p) => showDiff(p),
    'view.close': (p) => model.closeViewer(p),
    'session.read': async (p) => {
      const session = model.resolveSession(p);
      const lines = optionalNumber(p, 'lines');
      const hosted = host.get(session.id);
      if (!hosted) return { text: '' };
      await hosted.flush();
      return { text: hosted.readText(lines === undefined ? undefined : Math.floor(lines)).join('\n') };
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

  // `session.wait` and `events.subscribe` belong to a connection: the ApiServer serves them.
  return async (method, params) => {
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (!handler) throw new MindalError('invalid_params', `Unknown method: ${method}`);
    return handler(params);
  };
}
