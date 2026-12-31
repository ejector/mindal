// Per session: the process that holds its program and its screen (`session-backend.ts`), and what
// Mindal itself has to know of it at any moment: state, size, input modes, command lines. The
// screen is in that process, which also answers the program's terminal queries; reads and the
// window's snapshots ask it. Its events bring the output while somebody needs it, OSC 0/2 (title),
// OSC 7 (cwd), OSC 133 (prompt marks: readiness for `write`; a D with the session's nonce ends a
// command line for good) and OSC 633 E (the command line a C runs, taken only with the session's
// nonce). A session whose process cannot be started or is gone shows plain text instead.
// The SessionHost never changes the Model itself: it reports through `SessionHostEvents`.
import { randomBytes, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { catchUp, followMark, isPromptMark, NO_COMMAND, type CommandChange, type CommandState } from './command-marks';
import { keySequence } from './keys';
import { plainText } from './plain-text';
import { MindalError, type Session, type SessionId } from './protocol';
import {
  HostError,
  type FoundSession,
  type InputModes,
  type Osc,
  type ProgramExit,
  type SessionBackend,
  type SessionNow,
  type SessionProcess,
  type SessionScreen,
  type SessionStart,
  type UnreachableSession,
} from './session-backend';
import { execPlan, isMissingOnWindows, runningShellKind, shellIntegration, type IntegratedShell, type ShellSpec } from './shell';
import { sessionEnv, type Env } from './shell-env';
import { DARK_THEME, type TerminalTheme } from './terminal-theme';

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
/** Readiness without shell integration: this long without output after the first output. */
export const READY_QUIET_MS = 1000;
/** Readiness of a shell with injected integration that never reports a prompt (broken by rc files). */
export const INTEGRATED_READY_QUIET_MS = 5000;
/**
 * After an OSC 133 A prompt mark: ready once the output has been quiet this long, so the line
 * editor has finished drawing the prompt and turned bracketed paste on (zsh does it after the
 * prompt, bash before it).
 */
export const PROMPT_SETTLE_MS = 150;
/** Exec sessions are ready at the latest this long after their first output, even when it never stops. */
export const EXEC_READY_MAX_MS = 3000;
/** Default time `write` waits for readiness. */
export const WRITE_TIMEOUT_MS = 10_000;
/** How long a close, a reopen and the shutdown wait for a history: a process may not answer. */
export const HISTORY_WAIT_MS = 1000;
/**
 * A connection that was made again this often within this time and is lost once more is given up:
 * another Mindal took the session over, and two that take it from each other would go on for ever.
 * The one that lost it first gives up first.
 */
export const MAX_RECONNECTS = 5;
export const RECONNECTS_WITHIN_MS = 5000;

/** What the SessionHost reports back (the core forwards it to the Model). */
export interface SessionHostEvents {
  /** OSC 7, or the home folder a session started in because its cwd was missing. */
  onCwd?(id: SessionId, cwd: string): void;
  /** OSC 0 / OSC 2. */
  onTitle?(id: SessionId, title: string): void;
  onExit?(id: SessionId, exitCode: number): void;
  /** Its process is there, or may be, and cannot be used (`SessionHost.letAlone`): the session shows what was saved of it. */
  onLetAlone?(id: SessionId): void;
  /**
   * A command line starts: OSC 133 C while no command line runs, with the line the shell sent in an
   * OSC 633 E with the session's nonce right before it (null when it sent none). A C right after
   * such an E while a command without a line runs reports it again, with the line: the user's own
   * shell integration sent its C first.
   */
  onCommandStart?(id: SessionId, line: string | null): void;
  /**
   * A command line ended: OSC 133 D (with its exit code, null when it carries none) or A after a C
   * (the shell shows its prompt again; null). A program's output can hold these marks too (a
   * passed-through `ssh`/`tmux`, `cat` of a recorded log): this end may come while the line runs.
   */
  onCommandEnd?(id: SessionId, exitCode: number | null): void;
  /**
   * The shell itself says its command line ended: an OSC 133 D with the session's nonce
   * (`D;<code>;<nonce>`), which no program can print. Comes after `onCommandEnd` for the same D,
   * or alone when a program's mark ended the command earlier.
   */
  onLineEnd?(id: SessionId, exitCode: number | null): void;
  /** Something was shown since the last `history`; said once until the next one. */
  onUnsaved?(id: SessionId): void;
}

/** What the last Mindal knew of a session's program (`HostedSession.adopt`). */
export interface KnownProgram {
  commands: CommandState;
  /** The shell that runs, and whether it got Mindal's integration; null for an exec session, or when it is not known. */
  shell: { file: string; integrated: boolean } | null;
  /** Its end was shown already. */
  exited: { code: number | null } | null;
}

/** What an event says besides the session. */
type EventArgs<K extends keyof SessionHostEvents> = Parameters<NonNullable<SessionHostEvents[K]>> extends [SessionId, ...infer Rest] ? Rest : never;

/** The shell a shell session starts, and Mindal's line shown before it starts (null: none). */
export interface ShellStart {
  shell: ShellSpec;
  notice: string | null;
}

export interface SessionHostOptions {
  backend: SessionBackend;
  /**
   * The shell of a shell session, asked when it starts: at once, or a promise (a shell looked up
   * on the login environment's PATH), which the spawn waits for as an exec session waits for
   * `loginEnv`. Its `notice` is shown before the shell's output.
   */
  shellFor(spec: SessionSpec): ShellStart | Promise<ShellStart>;
  /** Base environment of shell sessions; defaults to `process.env`. Sanitized before use. */
  shellEnv?: Record<string, string | undefined>;
  /** The login environment captured once at startup; the base of exec sessions. */
  loginEnv: Env | Promise<Env>;
  /** API socket / named pipe path (`MINDAL_SOCKET`). */
  socket: string;
  /** Folder with the `mindal` shim (`MINDAL_BIN`, first on PATH). */
  binDir: string;
  home?: string;
  cols?: number;
  rows?: number;
  /** Time between SIGHUP and SIGKILL when a session is closed; default 2 s. */
  killGraceMs?: number;
  /** Folder with the installed shell-integration scripts; shell sessions load them when set. */
  shellIntegrationDir?: string;
  /** Readiness without shell integration (see `READY_QUIET_MS`). */
  readyQuietMs?: number;
  /** Readiness fallback of shells with injected integration (see `INTEGRATED_READY_QUIET_MS`). */
  integratedReadyQuietMs?: number;
  /** Quiet period after an OSC 133 A prompt mark (see `PROMPT_SETTLE_MS`). */
  promptSettleMs?: number;
  /** Upper bound of exec readiness after the first output (see `EXEC_READY_MAX_MS`). */
  execReadyMaxMs?: number;
  platform?: NodeJS.Platform;
  /** The active terminal theme (`terminal.theme`): colour queries are answered from it (`themeChanged` after a change); default `dark`. */
  theme?: () => TerminalTheme;
  /** The saved history of a session, shown when its process is gone. */
  savedHistory?: (id: SessionId) => Promise<string | null>;
  /**
   * What a session's process is to keep for the next Mindal: the whole note, and a short one for
   * when that is too long. Asked at the start of the process and by `HostedSession.saveNote`.
   */
  noteOf?: (id: SessionId) => { whole: unknown; short: unknown };
  events?: SessionHostEvents;
}

/** The fields of a Session the host needs to start it, and what is different for an overlay. */
export type SessionSpec = Pick<Session, 'id' | 'workspace' | 'cwd' | 'mode' | 'exec' | 'shell'> & { covers?: OverlaySpec };

/** A program over a session (`overlays.ts`): it is run like an exec session, but is none. */
export interface OverlaySpec {
  /** The session it covers: `MINDAL_SESSION_ID` of its program. */
  session: SessionId;
  /** Takes what is reported of it, in place of `SessionHostOptions.events`. */
  events: SessionHostEvents;
  /** The size that its terminal starts with; the host's default without one. */
  size?: { cols: number; rows: number };
}

export type OutputListener = (data: string) => void;

/** How a session starts its program. */
interface Launch {
  /** What the user knows it by. */
  name: string;
  file: string;
  args: string[] | string;
  env: Env;
  readiness: Readiness;
  /** The exit code to show for the program's, after a line about it if there is one to say. */
  mapExit?: (exitCode: number) => { code: number; notice?: string };
}

export interface WriteOptions {
  /** How long to wait for the session to become ready; default 10 s. */
  timeoutMs?: number;
}

/**
 * How a session becomes ready for agent input (besides an OSC 133 A prompt mark followed by a short
 * quiet period, always honoured).
 */
export interface Readiness {
  /** Ready after this long without program output. */
  quietMs: number;
  /** The quiet period also counts from the spawn, not only from the first output (exec sessions). */
  fromStart: boolean;
  /** Ready at the latest this long after the first output, even when the output never stops (exec sessions). */
  maxMs?: number;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The path of an OSC 7 `file://host/path` URL, or null (on Windows also for a path that is not a Windows folder). */
export function parseOsc7(data: string, platform: NodeJS.Platform = process.platform): string | null {
  const match = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
  if (!match) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  if (platform !== 'win32') return path;
  // Windows: `file:///C:/Users/x` → `C:/Users/x`; Git Bash (MSYS) `/c/Users/x`, WSL
  // `/mnt/c/Users/x` and Cygwin `/cygdrive/c/Users/x` → `C:/Users/x`; a UNC path (`//server/share`) stays. Any other path (WSL's
  // `/home/u`, MSYS's own `/usr/bin`) is no Windows folder: ignored.
  if (/^\/[A-Za-z]:/.test(path)) return path.slice(1);
  const drive = /^(?:\/mnt|\/cygdrive)?\/([A-Za-z])(?:\/(.*))?$/.exec(path);
  if (drive) return `${drive[1]!.toUpperCase()}:/${drive[2] ?? ''}`;
  if (/^\/\/[^/]/.test(path)) return path;
  return null;
}

/**
 * Where a session's process is: not asked for yet, being started, connected, its connection lost
 * and being made again, or certainly not there (it could not be started, or it is gone).
 */
type Phase = 'preparing' | 'starting' | 'connected' | 'lost' | 'none';

/** One session: its process and what Mindal knows of it. */
export class HostedSession {
  readonly id: SessionId;
  private phase: Phase = 'preparing';
  /** The process that an earlier Mindal left of it is being looked for (set by `SessionHost.lookUp`). */
  isLookedFor = false;
  private process: SessionProcess | null = null;
  /** The process is there and cannot be used (`goWithout`): only a close touches it. */
  private unreachable: UnreachableSession | null = null;
  /** The note that the process has, as JSON; null: not known. */
  private savedNote: string | null = null;
  /** When the connection was made again lately (`reattach`). */
  private reattachedAt: number[] = [];
  /** What the terminal shows while the process is not there: the text before the program starts, or why there is none. */
  private text = '';
  /** What is to be sent to the process once it is there. */
  private unsent: Array<(process: SessionProcess) => void> = [];
  private readonly processWaiters: Array<(process: SessionProcess | null) => void> = [];
  private _cols: number;
  private _rows: number;
  /** The window said how large the terminal is. */
  private isSized = false;
  private _isAdopted = false;
  private sentTheme: TerminalTheme | null = null;
  private modes: InputModes = { bracketedPaste: false, applicationCursor: false };
  /** Output is reported (`updateWatch`). */
  private watching = true;
  /** Who gets the output, each with what it does when some was dropped. */
  private readonly listeners = new Map<OutputListener, () => void>();
  private _state: 'starting' | 'running' | 'exited' = 'starting';
  private _exitCode: number | null = null;
  private mapExit: Launch['mapExit'];
  private killRequested = false;
  private _isClosed = false;
  /** Its process knows that the program is to end (`announceEnd`). */
  private isEnding = false;
  private ended: Promise<void> | null = null;
  /** Ends the grace period of a kill, and most of the patience with its process (`killNow`). */
  private hurry: () => void = () => {};
  readonly hurried = new Promise<void>((resolve) => (this.hurry = resolve));
  private readonly exitWaiters: Array<() => void> = [];
  private readonly startWaiters: Array<() => void> = [];
  private _ready = false;
  /** Waiters of `whenReady`; `prompt`: they wait for a settled prompt mark (see `promptReady`). */
  private readyWaiters: Array<{ prompt: boolean; resolve: () => void; reject: (error: Error) => void }> = [];
  private quietTimer: NodeJS.Timeout | null = null;
  /** Settles a prompt mark that came after the session became ready without one (see `restartPromptTimer`). */
  private promptTimer: NodeJS.Timeout | null = null;
  /** A prompt mark (OSC 133 A) arrived and its prompt settled: unlike `_ready`, never set by the quiet fallback. */
  private _promptReady = false;
  private maxTimer: NodeJS.Timeout | null = null;
  private readiness: Readiness | null = null;
  /** An OSC 133 A arrived: ready after the short prompt settle period instead of the quiet period. */
  private promptSeen = false;
  /** The user typed into the session (`input` with `typed`) after its first prompt mark (see `typedAtPrompt`). */
  private _typedAtPrompt = false;
  /** The user or an agent sent it input after its first prompt mark (see `isUntouched`). */
  private isTouched = false;
  private sawOutput = false;
  /** The command lines, as the marks reported until now tell them. */
  private commands: CommandState = NO_COMMAND;
  /** An OSC 133 C arrived at least once: the shell marks its command lines. */
  private sawCommandStart = false;
  /** An exec session (a program, not a shell): changes only the timeout message. */
  private readonly isExec: boolean;
  /** Set for an overlay: its end gets no line here, since only `Overlays` knows whether it stays to show one. */
  readonly covers: OverlaySpec | undefined;
  /** Its program was started (or a shell for it, which may not find it: see `hasRun`). */
  private isStarted = false;
  /** See `isLost`. */
  private _isLost = false;
  /** The user typed something into it. */
  private isTypedInto = false;
  /**
   * The secret the shell integration sends after the line of an OSC 633 E and the exit code of an
   * OSC 133 D (`MINDAL_NONCE`, which the script reads and unsets; PowerShell's `-Command` text, see
   * `shellIntegration`): an E without it was printed by a program, not the shell, and is ignored,
   * as in VS Code; a D without it ends no restore line.
   */
  private _nonce: string = randomUUID();
  /** `MINDAL_RUN_ID` of the program: it tells the reports of this program from those of an earlier one of the session. */
  private _runId: string = randomBytes(8).toString('hex');
  /** Agent input (`write`, `press`) runs in order: a press never overtakes a waiting write (`ctrl+c` aside). */
  private inputChain: Promise<void> = Promise.resolve();
  /** The shell this session started (null for an exec session, and before its spawn). */
  private _shell: ShellSpec | null = null;
  /** Its shell got Mindal's integration (see `integrated`). */
  private _integrated = false;

  constructor(
    spec: SessionSpec,
    private readonly host: SessionHost,
    cols: number,
    rows: number,
  ) {
    this.id = spec.id;
    this.isExec = spec.mode === 'exec' && spec.exec !== null;
    this.covers = spec.covers;
    this._cols = cols;
    this._rows = rows;
  }

  /** An OSC of the program. A closed session still gets some during the kill's grace period: nothing is reported then. */
  private onOsc(osc: Osc): void {
    if (osc.osc === 133 || osc.osc === 633) {
      this.commandsChanged(followMark(this.commands, osc, this.nonce));
      if (isPromptMark(osc)) this.promptShown();
    } else if (osc.osc === 7) {
      const cwd = parseOsc7(osc.data, this.host.platform);
      if (cwd) this.report('onCwd', cwd);
    } else this.report('onTitle', osc.data);
  }

  private report<K extends keyof SessionHostEvents>(name: K, ...args: EventArgs<K>): void {
    if (!this.killRequested) this.host.report(name, this.id, ...args);
  }

  private commandsChanged({ state, events }: CommandChange): void {
    this.commands = state;
    for (const event of events) {
      if (event.kind === 'start') {
        this.sawCommandStart = true;
        this.report('onCommandStart', event.line);
      } else this.report(event.kind === 'end' ? 'onCommandEnd' : 'onLineEnd', event.exitCode);
    }
  }

  /**
   * A prompt starts (OSC 133 A). The first one since the start makes the session ready once the
   * prompt has settled (the line editor may turn bracketed paste on after it, in later output).
   */
  private promptShown(): void {
    if (this._promptReady) return;
    this.promptSeen = true;
    // Ready without a mark (the quiet fallback): the prompt now settles on its own timer.
    if (this._ready) this.restartPromptTimer();
    else this.restartQuietTimer();
  }

  /** True once the program showed its first prompt (or went quiet, or an exec program printed long enough) since it started. */
  get ready(): boolean {
    return this._ready;
  }

  get state(): 'starting' | 'running' | 'exited' {
    return this._state;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  /**
   * Whether the program of an ended exec session or overlay ever ran. It did not when it could not
   * be started, or when it ended with 126 or 127 (its shell cannot run or find it) before the user
   * typed anything: a shell ends with the code of its last command.
   */
  get hasRun(): boolean {
    return this.isStarted && (this.isTypedInto || (this._exitCode !== 126 && this._exitCode !== 127));
  }

  /** Its process ended unexpectedly while the program ran: nobody knows how that ended, and `exitCode` only says that it failed. */
  get isLost(): boolean {
    return this._isLost;
  }

  get nonce(): string {
    return this._nonce;
  }

  get runId(): string {
    return this._runId;
  }

  /** Its process was started by an earlier Mindal. */
  get isAdopted(): boolean {
    return this._isAdopted;
  }

  /** What `saveNote` keeps of the command lines. */
  get commandState(): CommandState {
    return this.commands;
  }

  /** The PID of the program that the session started; null before that, and without one. */
  get pid(): number | null {
    return this.process?.facts.programPid ?? null;
  }

  get cols(): number {
    return this._cols;
  }

  get rows(): number {
    return this._rows;
  }

  /**
   * Subscribes to the output (Mindal's own lines included); returns the unsubscribe function. What
   * comes after an answer of `screen` goes on where that ends. `dropped`: output is missing, and
   * none comes until `screen` is asked again.
   */
  onOutput(listener: OutputListener, dropped: () => void = () => {}): () => void {
    this.listeners.set(listener, dropped);
    this.updateWatch();
    return () => {
      this.listeners.delete(listener);
      this.updateWatch();
    };
  }

  /** Gives output to the listeners. */
  private emit(data: string): void {
    for (const listener of [...this.listeners.keys()]) {
      try {
        listener(data);
      } catch (error) {
        console.error(`SessionHost: an output listener of ${this.id} failed:`, error);
      }
    }
  }

  /**
   * Has output reported only while somebody needs it: a listener, or the timers that tell when the
   * session is ready and its prompt has settled.
   */
  private updateWatch(): void {
    if (!this.process) return;
    const isNeeded = this.listeners.size > 0 || (this._state === 'running' && (!this._ready || this.promptTimer !== null));
    if (isNeeded === this.watching) return;
    this.watching = isNeeded;
    this.process.watch(isNeeded);
  }

  // The process ------------------------------------------------------------------------------

  /** What the process starts with; from here on what is shown goes through it. */
  startRequest(): Omit<SessionStart, 'program'> {
    this.phase = 'starting';
    this.sentTheme = this.host.theme();
    const { id, nonce, runId, text, sentTheme: theme } = this;
    return { id, cols: this._cols, rows: this._rows, text, theme, nonce, runId, note: this.host.noteOf(id)?.whole };
  }

  /** The process is there. Called with `launch` once it was started with a program. */
  attach(process: SessionProcess, launch: Launch | null): void {
    this.connect(process);
    // It may have changed while the process was being started.
    this.saveNote();
    if (!launch) return this.updateWatch();
    this.mapExit = launch.mapExit;
    if (process.facts.failed === null) this.runs(launch.readiness);
    else this.startFailed(launch.name, launch.file, process.facts.failed);
  }

  /** The program runs. */
  private runs(readiness: Readiness): void {
    this._state = 'running';
    this.isStarted = true;
    this.readiness = readiness;
    this.updateWatch();
    for (const resolve of this.startWaiters.splice(0)) resolve();
    if (readiness.fromStart) this.restartQuietTimer();
  }

  private startFailed(name: string, file: string, failed: string): void {
    // The reason may begin with the file, which the line names already.
    const reason = failed.startsWith(`${file}: `) ? failed.slice(file.length + 2) : failed;
    this.notice(`mindal: failed to start ${name}: ${reason}\r\n`);
    this.finish(1);
  }

  /**
   * The process that an earlier Mindal left takes the session on: nothing is started or typed. What
   * happened since `known` is reported as if it happened now, an end of the program with its line.
   */
  adopt(process: SessionProcess, known: KnownProgram, launch: Pick<Launch, 'name' | 'readiness' | 'mapExit'>): void {
    const { runId, nonce, cols, rows, failed, programPid, exit, watching, marks } = process.facts;
    this._isAdopted = true;
    if (runId !== null) this._runId = runId;
    if (nonce !== null) this._nonce = nonce;
    if (!this.isSized) [this._cols, this._rows] = [cols, rows];
    if (known.shell) this.setShell({ file: known.shell.file, args: [] }, known.shell.integrated);
    this.mapExit = launch.mapExit;
    this.commands = known.commands;
    this.sawCommandStart = known.commands.open || marks.some((mark) => mark.osc === 133 && mark.data.startsWith('C'));
    const isOver = known.exited !== null || (programPid === null && exit === null && failed === null);
    if (isOver) this.markRestoredExited(known.exited?.code ?? null);
    this.connect(process);
    if (!isOver && failed !== null) {
      this.startFailed(launch.name, known.shell?.file ?? '', failed);
    } else if (!isOver) {
      // Its first prompt is long past, unless it was started just now.
      if (!watching && marks.some(isPromptMark)) {
        this.promptSeen = this._promptReady = this._ready = true;
        // Somebody may wait since before the process was found.
        this.resolveWaiters();
      }
      this.runs(launch.readiness);
      this.catchUp(process);
    }
    this.updateWatch();
    // Whoever shows the session has shown nothing until now.
    this.showAgain();
  }

  /** Reports what happened while nobody was connected to the process. */
  private catchUp(process: SessionProcess): void {
    this.takeNow(process.facts);
    if (process.facts.exit) this.programExited(process.facts.exit);
  }

  /** Reports what is new in how things are now. */
  private takeNow({ title, folder, marks, modes }: SessionNow): void {
    this.modes = modes;
    if (title) this.onOsc(title);
    if (folder !== null) this.onOsc({ osc: 7, data: folder });
    this.commandsChanged(catchUp(this.commands, marks, this.nonce));
    if (marks.some(isPromptMark)) this.promptShown();
  }

  /** Resolves when the process has the note of now, and what its program printed until now was reported. */
  async keepNote(): Promise<void> {
    this.saveNote();
    await this.process?.sync();
  }

  /** Leaves the note of now with the process, if it has another one. Returns whether it has that of now, or a short one. */
  saveNote(): boolean {
    if (!this.process || this.killRequested || this.isEnding) return false;
    const note = this.host.noteOf(this.id);
    if (!note) return false;
    const json = JSON.stringify(note.whole);
    if (json === this.savedNote) return true;
    if (!this.process.setNote(note.whole) && !this.process.setNote(note.short)) return false;
    this.savedNote = json;
    return true;
  }

  private connect(process: SessionProcess): void {
    this.phase = 'connected';
    this.process = process;
    this.text = '';
    const { facts } = process;
    this.modes = facts.modes;
    this.watching = facts.watching;
    process.listen({
      onOutput: (text) => this.takeOutput(text),
      onOsc: (osc) => this.onOsc(osc),
      onModes: (modes) => (this.modes = modes),
      onDirty: () => this.report('onUnsaved'),
      onResync: (now) => {
        if (now) this.takeNow(now);
        this.outputDropped();
      },
      onExit: (exit) => this.programExited(exit),
      onClosed: () => this.connectionLost(process),
    });
    if (facts.cols !== this._cols || facts.rows !== this._rows) process.resize(this._cols, this._rows);
    this.setTheme(this.host.theme());
    for (const send of this.unsent.splice(0)) send(process);
    for (const resolve of this.processWaiters.splice(0)) resolve(process);
  }

  private takeOutput(data: string): void {
    const { readiness } = this;
    if (readiness && this._state === 'running') {
      if (!this._ready) {
        if (!this.sawOutput) {
          this.sawOutput = true;
          if (readiness.maxMs !== undefined) this.maxTimer = setTimeout(() => this.markReady(), readiness.maxMs);
        }
        this.restartQuietTimer();
      } else if (this.promptTimer) {
        this.restartPromptTimer();
      }
    }
    this.emit(data);
  }

  /** Whoever shows the session misses output, and asks for the screen. */
  private showAgain(): void {
    for (const dropped of [...this.listeners.values()]) dropped();
  }

  /** The process dropped output, and none comes until it is asked for the screen: by who shows it, or else here. */
  private outputDropped(): void {
    if (this.listeners.size > 0) this.showAgain();
    else this.process?.screen().catch(() => {});
  }

  /** A program killed by a signal exits with 128 + the signal's number, as shells report it. */
  private programExited({ code, signal }: ProgramExit): void {
    const exitCode = signal ? 128 + signal : code;
    const mapped = this.mapExit?.(exitCode);
    if (mapped?.notice !== undefined && this._state !== 'exited') this.notice(mapped.notice);
    this.finish(mapped?.code ?? exitCode);
  }

  private connectionLost(process: SessionProcess): void {
    this.phase = 'lost';
    this.process = null;
    void this.host.connectionLost(this, process);
  }

  /** The process was still there after its connection was lost. What happened meanwhile is made up for, and nothing else is reported. */
  reattach(process: SessionProcess): void {
    this.reattachedAt.push(performance.now());
    this.sentTheme = null;
    this.connect(process);
    this.updateWatch();
    this.catchUp(process);
    // What was sent last may be lost.
    this.savedNote = null;
    this.saveNote();
    this.showAgain();
  }

  /** Whether the connection was made again too often to try it once more (`MAX_RECONNECTS`). */
  get isLostForGood(): boolean {
    const now = performance.now();
    this.reattachedAt = this.reattachedAt.filter((at) => now - at < RECONNECTS_WITHIN_MS);
    return this.reattachedAt.length >= MAX_RECONNECTS;
  }

  /**
   * There is no process: the session has exited and shows `text`, followed by `reason`, a line of
   * Mindal's. With a null `reason` nothing is said (the session was closed first). `unreachable`:
   * there is one that cannot be used; its program may run, so no exit is shown, and a close ends it.
   */
  goWithout(text: string, reason: string | null, unreachable: UnreachableSession | null = null): void {
    this.phase = 'none';
    this.process = null;
    this.unreachable = unreachable;
    this.unsent = [];
    if (text !== this.text) {
      // The window shows something else until it asks again.
      this.text = text;
      this.showAgain();
    }
    if (reason === null) this.abort();
    else {
      this.notice(`${reason}\r\n`);
      if (unreachable) this.markRestoredExited(null);
      else {
        this._isLost = this._state === 'running';
        this.finish(1);
      }
    }
    for (const resolve of this.processWaiters.splice(0)) resolve(null);
  }

  /** The text shown while there is no process. */
  get shownText(): string {
    return this.text;
  }

  /** The process, once it is there or its start or its connection was given up (null). */
  private whenProcess(): Promise<SessionProcess | null> {
    if (this.process || this.phase === 'none') return Promise.resolve(this.process);
    return new Promise((resolve) => this.processWaiters.push(resolve));
  }

  /**
   * Its process is still looked for, or its connection is being made again: nobody can tell what runs
   * in it. Not a session that was reopened meanwhile: nothing of it runs before the old process is gone.
   */
  get isUnknown(): boolean {
    return !this.process && (this.phase === 'lost' || (this.phase === 'preparing' && this.isLookedFor));
  }

  /** Resolves when it is known what runs in it (see `isUnknown`). */
  async whenKnown(): Promise<void> {
    if (this.isUnknown) await this.whenProcess();
  }

  /** Does something with the process, now or once it is there. */
  private send(action: (process: SessionProcess) => void): void {
    if (this.process) action(this.process);
    else if (this.phase !== 'none') this.unsent.push(action);
  }

  /** Asks the process; an error of it becomes one that the caller can show. */
  private async ask<T>(question: (process: SessionProcess) => Promise<T>, without: () => T): Promise<T> {
    const process = await this.whenProcess();
    if (!process) return without();
    try {
      return await question(process);
    } catch (error) {
      if (this.killRequested) throw this.exitedError();
      if (error instanceof HostError) throw new MindalError('internal', `Session ${this.id} cannot be read: ${error.message}`);
      throw error;
    }
  }

  /** The colours for the program's colour queries. */
  setTheme(theme: TerminalTheme): void {
    if (!this.process || theme === this.sentTheme) return;
    this.sentTheme = theme;
    this.process.setTheme(theme);
  }

  private restartQuietTimer(): void {
    if (!this.readiness || this._ready || this._state !== 'running') return;
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(
      () => {
        this.quietTimer = null;
        this.markReady();
      },
      this.promptSeen ? this.host.promptSettleMs : this.readiness.quietMs,
    );
  }

  private markReady(): void {
    if (this._ready || this._state === 'exited') return;
    this._ready = true;
    this.clearQuietTimer();
    // After a prompt mark the quiet timer ran for the prompt's settle period.
    if (this.promptSeen) this._promptReady = true;
    this.updateWatch();
    this.resolveWaiters();
  }

  /** Waits the settle period after a prompt mark that came once the session was already ready. */
  private restartPromptTimer(): void {
    if (this._promptReady || this._state !== 'running') return;
    if (this.promptTimer) clearTimeout(this.promptTimer);
    this.promptTimer = setTimeout(() => {
      this.promptTimer = null;
      this.updateWatch();
      if (this._promptReady || this._state === 'exited') return;
      this._promptReady = true;
      this.resolveWaiters();
    }, this.host.promptSettleMs);
    this.updateWatch();
  }

  /** Resolves the waiters whose condition holds now. */
  private resolveWaiters(): void {
    const waiting = this.readyWaiters;
    this.readyWaiters = waiting.filter((w) => w.prompt && !this._promptReady);
    for (const waiter of waiting) if (!this.readyWaiters.includes(waiter)) waiter.resolve();
  }

  private clearQuietTimer(): void {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    if (this.maxTimer) clearTimeout(this.maxTimer);
    if (this.promptTimer) clearTimeout(this.promptTimer);
    this.quietTimer = null;
    this.maxTimer = null;
    this.promptTimer = null;
  }

  private exitedError(): MindalError {
    return new MindalError('exited', `Session ${this.id} has exited`);
  }

  /** Its process is there and cannot be used. */
  get isUnreachable(): boolean {
    return this.unreachable !== null;
  }

  /** Who gets its events instead of the host's `events`: of an overlay. */
  get events(): SessionHostEvents | undefined {
    return this.covers?.events;
  }

  /** The shell this session started (program and arguments as given), or null for an exec session and before its spawn. */
  get shell(): ShellSpec | null {
    return this._shell;
  }

  /**
   * The kind of shell this session runs, or null for an exec session, an unknown shell (WSL's
   * `bash.exe` included) and before its spawn.
   */
  get shellKind(): IntegratedShell | null {
    return this.isExec || this._shell === null ? null : runningShellKind(this._shell.file, this.host.platform);
  }

  /**
   * Whether its shell got Mindal's shell integration, and so reports its prompts (OSC 133 A) and
   * command lines: false for an exec session, a shell Mindal does not inject (an unknown shell,
   * unknown arguments) and before the spawn.
   */
  get integrated(): boolean {
    return this._integrated;
  }

  /** Called by the host right before it spawns the shell. */
  setShell(shell: ShellSpec, integrated: boolean): void {
    this._shell = { file: shell.file, args: [...shell.args] };
    this._integrated = integrated;
  }

  /**
   * Resolves once the process has started, or its start was given up (closed first, failed, or a
   * session restored as exited); at once when that already happened.
   */
  whenSpawned(): Promise<void> {
    if (this._state !== 'starting') return Promise.resolve();
    return new Promise((resolve) => this.startWaiters.push(resolve));
  }

  /**
   * Resolves when the session is ready; rejects `exited` when it exits first, `timeout` after
   * `timeoutMs`. With `prompt`, only a shell's prompt mark (OSC 133 A, once settled) counts, not
   * the quiet fallback: a startup file that waits for input (an update question, a passphrase)
   * goes quiet without one.
   */
  whenReady(timeoutMs: number = WRITE_TIMEOUT_MS, prompt = false): Promise<void> {
    if (this._state === 'exited') return Promise.reject(this.exitedError());
    if (prompt ? this._promptReady : this._ready) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        prompt,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
        const seconds = Math.round(timeoutMs / 100) / 10;
        const why = this.isExec ? 'its program is still starting' : 'its shell has not shown a prompt';
        reject(new MindalError('timeout', `Session ${this.id} did not become ready within ${seconds} s (${why})`));
      }, timeoutMs);
      this.readyWaiters.push(waiter);
    });
  }

  /** Runs agent input after the input queued before it. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.inputChain.then(task);
    this.inputChain = run.catch(() => {});
    return run;
  }

  /**
   * The process while its program runs (it may still have to start), after everything that the
   * program printed until now was reported, so its modes are current. What the caller sends right
   * away is sent before anything else happens.
   */
  private async runningProcess(): Promise<SessionProcess> {
    await this.whenSpawned();
    const process = await this.ask((present) => present.sync().then(() => present), () => null).catch((error: unknown) => {
      if (this._state === 'exited') return null;
      throw error;
    });
    if (this._state !== 'running' || !process || this.process !== process) throw this.exitedError();
    return process;
  }

  /**
   * Types text into the session for an agent: waits until the session is ready (its first prompt
   * since it started; after that at once), never adds Enter, and sends text with a line break as
   * a bracketed paste when the program enabled bracketed-paste mode (raw otherwise). Rejects
   * `timeout` when the session does not become ready in time and `exited` when it has exited.
   */
  write(text: string, options: WriteOptions = {}): Promise<void> {
    return this.enqueue(async () => {
      await this.whenReady(options.timeoutMs ?? WRITE_TIMEOUT_MS);
      const process = await this.runningProcess();
      this.touched();
      process.input(this.textData(text));
    });
  }

  /**
   * Types a line and presses Enter as one input task (`write` then `press('enter')`, with no
   * queued input between them), once the session is ready (with `prompt`, once its shell showed a
   * prompt mark: see `whenReady`). The wait for a prompt mark comes before the line joins the input
   * queue, so agent input does not wait behind it. After the wait, `cancelled()` (when given)
   * returning true types nothing, and so does `claim()` returning false: it is called right before
   * the line is sent, for what has to be with the process before that. Resolves whether anything was typed.
   */
  async writeLine(text: string, options: WriteOptions & { cancelled?: () => boolean; claim?: () => boolean; prompt?: boolean } = {}): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? WRITE_TIMEOUT_MS;
    if (options.prompt) await this.whenReady(timeoutMs, true);
    let typed = false;
    return this.enqueue(async () => {
      await this.whenReady(timeoutMs);
      if (options.cancelled?.()) return;
      const process = await this.runningProcess();
      if (options.cancelled?.() || options.claim?.() === false) return;
      process.input(this.textData(text));
      process.input(keySequence('enter', { applicationCursorKeys: this.modes.applicationCursor }));
      typed = true;
    }).then(() => typed);
  }

  /** What `write` sends for a text: a bracketed paste when it has a line break and the program enabled that mode. */
  private textData(text: string): string {
    if (!/[\r\n]/.test(text) || !this.modes.bracketedPaste) return text;
    // Like a terminal's paste: line breaks as CR, and no paste markers inside the text.
    const body = text.split(PASTE_START).join('').split(PASTE_END).join('').replace(/\r?\n/g, '\r');
    return PASTE_START + body + PASTE_END;
  }

  /**
   * Sends a named key (see `keys.ts`) for an agent, after any write queued before it; `ctrl+c` goes
   * at once, ahead of queued input, so it reaches a hung startup. Arrows and Home/End follow the
   * program's cursor-key mode. Rejects `invalid_params` for an unknown key and `exited` when the
   * session has exited. Does not wait for readiness.
   */
  press(key: string): Promise<void> {
    try {
      keySequence(key);
    } catch (error) {
      return Promise.reject(error);
    }
    const send = async (): Promise<void> => {
      const process = await this.runningProcess();
      this.touched();
      process.input(keySequence(key, { applicationCursorKeys: this.modes.applicationCursor }));
    };
    return key.trim().toLowerCase() === 'ctrl+c' ? send() : this.enqueue(send);
  }

  /**
   * What would be lost if the session were closed now: the name of the program running in the
   * shell's foreground (`''` when a program runs but its name is unknown), or `null` when the
   * shell is idle, the session has exited or its process has not started. Where nobody can tell
   * the foreground (Windows, `ps` failed), a command line between OSC 133 C and the next
   * D or A counts as a running program. Undefined while the session is unknown (`isUnknown`).
   */
  async runningProgram(): Promise<string | null | undefined> {
    const { process } = this;
    if (this.isUnknown) return undefined;
    if (this._state !== 'running' || !process) return null;
    const name = await process.foreground().catch(() => undefined);
    if (this._state !== 'running') return null;
    if (name !== undefined) return name;
    // The marks of the output so far.
    await process.sync().catch(() => {});
    return this._state === 'running' && this.commands.running ? '' : null;
  }

  /**
   * What would be lost if Mindal quit and ended the programs now: as `runningProgram`, and also a
   * job of an idle shell, in the background or stopped, and a command line that runs by its marks
   * although only the shell itself works on it (a loop). Undefined when nobody can tell: the
   * process table cannot be read, or the session's process is still being looked for. Of an exec
   * session: the program that its command line runs now, null when none is known.
   */
  async programToLose(): Promise<string | null | undefined> {
    if (this._state === 'exited') return null;
    const { process } = this;
    // One that is only being started has run nothing yet.
    if (!process) return this.isUnknown ? undefined : null;
    const name = await process.job(this._shell?.file ?? null, this.isExec).catch(() => undefined);
    // It may have exited meanwhile.
    if ((this.state as string) === 'exited') return null;
    return name ?? (this.commands.running ? '' : name);
  }

  /**
   * Whether a command runs in the session now: an exec session's program while it runs; in a shell,
   * a program in the terminal's foreground (read with the backend's short cache, `{ cached: true }`),
   * or where nobody can tell that, a command line between OSC 133 C and the next D or A. Shells that
   * send A and D but no C for a line (PowerShell without PSReadLine, bash for a compound-only line)
   * are decided by the foreground. False once the session has exited; null when nobody can tell: its
   * foreground is not known (Windows, `ps` failed) and no OSC 133 C is pending (a shell without the
   * marks, cmd.exe, PowerShell without PSReadLine sends no C). The caller then decides from a fresh
   * process table, but not while the session is unknown (`isUnknown`): that table cannot name it.
   */
  async commandActivity(): Promise<boolean | null> {
    const { process } = this;
    if (this.isUnknown) return null;
    if (this._state !== 'running' || !process) return false;
    if (this.isExec) return true;
    const name = await process.foreground({ cached: true }).catch(() => undefined);
    if (this._state !== 'running') return false;
    if (name !== undefined) return name !== null;
    await process.sync().catch(() => {});
    if (this._state !== 'running') return false;
    return this.commands.running ? true : null;
  }

  /**
   * Whether the shell marks its command lines (an OSC 133 C has arrived): its command end is then
   * seen from the marks. Without them a foreground program may be another one than the command a
   * caller cares about (a `vim` started after a `claude attach` ended).
   */
  get marksCommands(): boolean {
    return this.sawCommandStart;
  }

  /** Shows Mindal's own text (notices) in the session, as if the program printed it. */
  notice(text: string): void {
    if (this.phase !== 'preparing' && this.phase !== 'none') return this.send((process) => process.print(text));
    this.text += text;
    this.emit(text);
  }

  /** The process is gone (or never started): writes the exit line (not for an overlay) and reports the exit. */
  finish(exitCode: number): void {
    if (this._state === 'exited') return;
    this._state = 'exited';
    this._exitCode = exitCode;
    this.clearQuietTimer();
    this.updateWatch();
    for (const waiter of this.readyWaiters.splice(0)) waiter.reject(this.exitedError());
    for (const resolve of this.startWaiters.splice(0)) resolve();
    if (!this.killRequested && !this.covers) this.notice(`\r\n[Session exited (code ${exitCode})]\r\n`);
    for (const resolve of this.exitWaiters.splice(0)) resolve();
    this.report('onExit', exitCode);
  }

  /**
   * A restored session without a process (an exec session or one that had already exited before
   * the app restarted): exited with the saved exit code, no exit line, nothing reported.
   */
  markRestoredExited(exitCode: number | null): void {
    if (this._state === 'exited') return;
    this._exitCode = exitCode;
    this.abort();
  }

  /** The process never started because the session was closed first: exited, nothing reported. */
  abort(): void {
    if (this._state === 'exited') return;
    this._state = 'exited';
    this.clearQuietTimer();
    for (const waiter of this.readyWaiters.splice(0)) waiter.reject(this.exitedError());
    for (const resolve of this.startWaiters.splice(0)) resolve();
    for (const resolve of this.exitWaiters.splice(0)) resolve();
  }

  /**
   * Raw input to the program (user keystrokes; a Buffer for bytes that are not UTF-8, such as X10
   * mouse reports); it waits for a program that is still being started, and is ignored after its
   * exit. `typed`: the user typed it in the window (not a focus or mouse report), which
   * `typedAtPrompt` counts once the shell showed a prompt mark, and `hasRun` at any time.
   */
  input(data: string | Buffer, typed = false): void {
    if (this._state === 'exited') return;
    if (typed) this.isTypedInto = true;
    if (typed && this.promptSeen) {
      this._typedAtPrompt = true;
      this.touched();
    }
    this.send((process) => process.input(data));
  }

  /** Input is about to be sent. At the prompt, the process first gets the note that no longer lets a line be typed there. */
  private touched(): void {
    if (!this.promptSeen || this.isTouched) return;
    this.isTouched = true;
    this.saveNote();
  }

  /** Nobody has sent it anything since its shell's first prompt mark, as far as this Mindal knows: its prompt is empty. */
  get isUntouched(): boolean {
    return !this.isTouched;
  }

  /**
   * The user typed into the session after its shell's first prompt mark (OSC 133 A): its line
   * editor may hold that text, so a saved line is not typed onto it.
   */
  get typedAtPrompt(): boolean {
    return this._typedAtPrompt;
  }

  resize(cols: number, rows: number): void {
    const c = Math.max(1, Math.floor(cols));
    const r = Math.max(1, Math.floor(rows));
    this.isSized = true;
    if (c === this._cols && r === this._rows) return;
    this._cols = c;
    this._rows = r;
    // One that is not there yet gets it when it is (`connect`).
    this.process?.resize(c, r);
  }

  /** Resolves when the process has exited. */
  whenExited(): Promise<void> {
    if (this._state === 'exited') return Promise.resolve();
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  /** Whether the terminal shows only `text`: the process is not there yet, or will not be. */
  private get isPlain(): boolean {
    return this.phase === 'preparing' || this.phase === 'starting' || this.phase === 'none';
  }

  /**
   * The text of the screen with its history: wrapped rows joined into one line, trailing spaces
   * and trailing blank lines removed; the last `lines` lines when given.
   */
  readText(lines?: number): Promise<string> {
    const plain = (): string => plainText(this.text, lines);
    return this.phase === 'preparing' ? Promise.resolve(plain()) : this.ask((process) => process.readText(lines), plain);
  }

  /** What the window shows now, when that is known without asking the process (see `screen`). */
  plainScreen(): SessionScreen | null {
    return this.isPlain ? { data: this.text, cols: this._cols, rows: this._rows } : null;
  }

  /**
   * What the window gets: the screen as output for an empty terminal. What waits for the answer
   * runs before a listener gets the output after it. Before that, `plainScreen` is to be asked.
   */
  screen(): Promise<SessionScreen> {
    return this.ask((process) => process.screen(), () => this.plainScreen()!);
  }

  /**
   * The history as `history/<id>.snap` keeps it: without modes and the alternate screen, the
   * cursor below the last row with text, so a separator written after it goes below all the old
   * output. Null when there is no process: what is saved already is the better one.
   */
  history(): Promise<string | null> {
    // Without any, what is saved stays: its process may still be looked for.
    if (this.phase === 'preparing') return Promise.resolve(this.text === '' ? null : this.text);
    // Of one whose process is being started: at least what it shows already.
    const shown = this.phase === 'starting' ? this.text : null;
    return this.ask<string | null>((process) => process.history(), () => shown);
  }

  /**
   * Mindal has been told to end the programs, and will after it has saved everything. The process
   * learns it now, so that the next Mindal does it if this one is killed before.
   */
  announceEnd(): void {
    if (this.killRequested) return;
    this.isEnding = true;
    this.send((process) => process.setNote(endingNote(false)));
  }

  /**
   * Ends the program with everything it started, and the process: SIGHUP, then SIGKILL after the
   * grace period, even when the program itself has exited by then (jobs that ignore SIGHUP are
   * left behind). A program that has not been started yet never starts. `isClosed`: the session was
   * closed, and not only its program is to end because Mindal goes. `first`: what still needs
   * the program as it is; it is waited for, but not for long.
   */
  kill(isClosed: boolean, first?: Promise<unknown>): void {
    if (this.killRequested) return;
    // A Mindal that ends before the process does must not leave a session that nobody wants.
    this.send((process) => process.setNote(endingNote(isClosed)));
    this.killRequested = true;
    this._isClosed = isClosed;
    if (this.phase === 'preparing') return this.goWithout(this.text, null);
    if (this.unreachable) {
      const { unreachable } = this;
      this.ended = unreachable.kill().catch((error: unknown) => console.error(`SessionHost: ending ${this.id} failed:`, error));
      return;
    }
    this.ended = this.end(first).catch((error: unknown) => console.error(`SessionHost: ending ${this.id} failed:`, error));
  }

  /** Leaves another note with a process that is being ended. */
  noteEnding(note: unknown): void {
    this.send((process) => setEndingNote(process, note));
  }

  private async end(first?: Promise<unknown>): Promise<void> {
    // Taken now: its connection may be lost during the wait, and it is to be ended all the same.
    const present = this.process;
    if (first) await inTime(first, HISTORY_WAIT_MS);
    const process = present ?? (await this.whenProcess());
    if (!process) return;
    try {
      if (this._state === 'running') await endProgram(process, this.id, this.host.killGraceMs, this.hurried);
    } finally {
      await process.end(this.hurried);
      this.abort();
    }
  }

  /** Mindal goes and the program goes on: nothing is reported any more. Resolves when the process has all that was sent. */
  async leave(): Promise<void> {
    if (this.killRequested) return;
    const isPreparing = this.phase === 'preparing';
    // From here on as after a kill, but nothing is ended.
    this.killRequested = true;
    if (isPreparing) return this.goWithout(this.text, null);
    // One that is being started is left once it is there: until then nobody could find it.
    const process = await this.whenProcess();
    this.abort();
    await process?.leave();
  }

  /** The connection of a closed session was lost: what waits for its process gives up; `end` ends the process. */
  letGo(): void {
    this.phase = 'none';
    this.unsent = [];
    for (const resolve of this.processWaiters.splice(0)) resolve(null);
  }

  /** Ends the grace period of a kill now (shutdown: the app exits before it would be over), and leaves its process little time to end. */
  killNow(): void {
    this.hurry();
  }

  /** Resolves when a kill is done and the process is gone, or could not be ended. */
  whenEnded(): Promise<void> {
    return this.ended ?? Promise.resolve();
  }

  get killed(): boolean {
    return this.killRequested;
  }

  /** Killed because the session was closed. */
  get isClosed(): boolean {
    return this._isClosed;
  }
}

/** The note of a process that is being ended (`SessionNote`): the next Mindal ends it if this one cannot. */
const endingNote = (isClosed: boolean): object => (isClosed ? { closing: true, closed: true } : { closing: true });

/** Leaves such a note, without what else is in it when it is too long: the old one must not stay. */
function setEndingNote(process: SessionProcess, note: unknown): void {
  if (!process.setNote(note)) process.setNote(endingNote(false));
}

/** Signals a program and everything it started: SIGHUP, then SIGKILL after `graceMs`, or once `hurried` resolves. */
async function endProgram(process: SessionProcess, id: SessionId, graceMs: number, hurried: Promise<unknown>): Promise<void> {
  const signal = (name: NodeJS.Signals): Promise<void> =>
    process.kill(name).catch((error: unknown) => console.error(`SessionHost: killing ${id} failed:`, error));
  void signal('SIGHUP');
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([hurried, new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
  clearTimeout(timer);
  await signal('SIGKILL');
}

/** Starts and tracks the sessions' processes. */
export class SessionHost {
  readonly events: SessionHostEvents;
  readonly platform: NodeJS.Platform;
  readonly killGraceMs: number;
  readonly readyQuietMs: number;
  readonly integratedReadyQuietMs: number;
  readonly promptSettleMs: number;
  readonly execReadyMaxMs: number;
  private readonly sessions = new Map<SessionId, HostedSession>();
  /** Closed sessions whose process is not gone yet. */
  private readonly closing = new Set<HostedSession>();
  /** The sessions whose process is still being looked for (`lookUp`). */
  private readonly lookUps = new Map<SessionId, Promise<void>>();
  /** Those, and the ones that were found and are not taken on yet. */
  private readonly takeOvers = new Map<SessionId, Promise<void>>();
  /** The processes that an earlier Mindal left and nobody wants, until they are gone. */
  private readonly leftovers = new Map<SessionId, { found: FoundSession; gone: Promise<void> }>();
  private readonly home: string;

  constructor(private readonly options: SessionHostOptions) {
    this.events = options.events ?? {};
    this.platform = options.platform ?? process.platform;
    this.killGraceMs = options.killGraceMs ?? 2000;
    this.readyQuietMs = options.readyQuietMs ?? READY_QUIET_MS;
    this.integratedReadyQuietMs = options.integratedReadyQuietMs ?? INTEGRATED_READY_QUIET_MS;
    this.promptSettleMs = options.promptSettleMs ?? PROMPT_SETTLE_MS;
    this.execReadyMaxMs = options.execReadyMaxMs ?? EXEC_READY_MAX_MS;
    this.home = options.home ?? homedir();
  }

  /** The active terminal theme, which colour queries are answered from. */
  theme(): TerminalTheme {
    return this.options.theme?.() ?? DARK_THEME;
  }

  noteOf(id: SessionId): { whole: unknown; short: unknown } | undefined {
    return this.options.noteOf?.(id);
  }

  /** Every session answers colour queries from the active theme from here on. */
  themeChanged(): void {
    for (const session of this.sessions.values()) session.setTheme(this.theme());
  }

  /** Calls an event callback, for an overlay its own; an error it throws is reported and does not fail the caller. */
  report<K extends keyof SessionHostEvents>(name: K, id: SessionId, ...args: EventArgs<K>): void {
    const callback = (this.sessions.get(id)?.events ?? this.events)[name] as ((id: SessionId, ...rest: EventArgs<K>) => void) | undefined;
    if (!callback) return;
    try {
      callback.call(this.events, id, ...args);
    } catch (error) {
      console.error(`SessionHost: the ${name} callback failed:`, error);
    }
  }

  get(id: SessionId): HostedSession | undefined {
    return this.sessions.get(id);
  }

  ids(): SessionId[] {
    return [...this.sessions.keys()];
  }

  /** The PID of the root process (the shell or the exec program) of every running session. */
  rootPids(): Map<SessionId, number> {
    const pids = new Map<SessionId, number>();
    for (const [id, session] of this.sessions) {
      const pid = session.state === 'running' ? session.pid : null;
      if (pid !== null) pids.set(id, pid);
    }
    return pids;
  }

  /**
   * Looks for the process that an earlier Mindal left for a session, and calls `decide` with what
   * there is (null: it is certainly gone), also when Mindal goes meanwhile. One that does not
   * answer takes 5 seconds. The session is found (`whenFound`) when what `decide` returns is
   * settled; a new process of it need not wait for that. `session`: the one that waits for it.
   */
  lookUp(id: SessionId, decide: (found: FoundSession | null) => void | Promise<void>, session?: HostedSession): void {
    if (session) session.isLookedFor = true;
    const lookUp = this.look(id).then((found) => {
      this.lookUps.delete(id);
      if (session) session.isLookedFor = false;
      return decide(found);
    });
    const done = lookUp.catch((error: unknown) => console.error(`SessionHost: taking session ${id} on failed:`, error));
    this.lookUps.set(id, done);
    this.takeOvers.set(id, done.finally(() => this.takeOvers.delete(id)));
  }

  /** The process of a session. When looking for it fails nobody knows that it is gone: it counts as one that cannot be used. */
  private look(id: SessionId): Promise<FoundSession | null> {
    return this.options.backend.connect(id).catch((error: unknown) => {
      console.error(`SessionHost: looking for the process of ${id} failed:`, error);
      return this.unusable(id, messageOf(error));
    });
  }

  /** The process of a session that is let alone for this reason; to end it, it is looked for once more. */
  private unusable(id: SessionId, reason: string): UnreachableSession {
    const kill = async (): Promise<void> => {
      const found = await this.options.backend.connect(id);
      if (found) await this.endFound(id, found, endingNote(true));
    };
    return { id, process: null, reason, kill };
  }

  /** Whether the process of this session is still being looked for. */
  isLookedFor(id: SessionId): boolean {
    return this.lookUps.has(id);
  }

  /** Whether any session is still being looked for or taken on. */
  get isLookingFor(): boolean {
    return this.takeOvers.size > 0;
  }

  async whenAllFound(): Promise<void> {
    await Promise.all(this.takeOvers.values());
  }

  /** Resolves when it was decided what becomes of a session whose process is being looked for; at once for any other. */
  async whenFound(id: SessionId): Promise<void> {
    await this.takeOvers.get(id);
  }

  /**
   * Ends a process that an earlier Mindal left; a session with its ID starts when it is gone.
   * `isClosed`: the session was closed. `keep` gets its history, which is waited for, but not for long.
   */
  endLeftover(id: SessionId, found: FoundSession, isClosed: boolean, keep?: (history: Promise<string>) => void): void {
    const gone = this.endFound(id, found, isClosed ? endingNote(true) : this.noteBeside(id), keep)
      .catch((error: unknown) => console.error(`SessionHost: ending the process left by session ${id} failed:`, error))
      .finally(() => this.leftovers.delete(id));
    this.leftovers.set(id, { found, gone });
  }

  /**
   * The note of a process that is being ended while its session is there: a next Mindal ends it, and
   * restores the session with the line that waits to be typed into it.
   */
  private noteBeside(id: SessionId): unknown {
    return { ...(this.noteOf(id)?.whole as object | null | undefined), ...endingNote(false) };
  }

  /** The session came back, or was closed again (`isClosed`): a process of it that is still being ended gets the note for that. */
  private noteEnding(id: SessionId, isClosed: boolean): void {
    const closing = [...this.closing].filter((session) => session.id === id);
    const leftover = this.leftovers.get(id)?.found.process;
    if (closing.length === 0 && !leftover) return;
    const note = isClosed ? endingNote(true) : this.noteBeside(id);
    for (const session of closing) session.noteEnding(note);
    if (leftover) setEndingNote(leftover, note);
  }

  private async endFound(id: SessionId, found: FoundSession, note: unknown, keep?: (history: Promise<string>) => void): Promise<void> {
    if (!found.process) return found.kill();
    const { process } = found;
    setEndingNote(process, note);
    const { programPid, exit } = process.facts;
    try {
      const exited = new Promise<void>((onExit) => process.listen({ onExit: () => onExit() }));
      if (keep) {
        const history = process.history();
        keep(history);
        await inTime(history, HISTORY_WAIT_MS);
      }
      if (programPid !== null && exit === null) await endProgram(process, id, this.killGraceMs, exited);
    } finally {
      await process.end();
    }
  }

  /** Whether a process still has this session's ID, or may have it: one that was closed just now (and is reopened), or an earlier Mindal's. */
  private isTaken(id: SessionId): boolean {
    return this.lookUps.has(id) || this.leftovers.has(id) || [...this.closing].some((session) => session.id === id);
  }

  /** Resolves when no process has this session's ID any more. A closed one gets its grace period for as long as its program runs. */
  private async whenFree(id: SessionId): Promise<void> {
    await this.lookUps.get(id);
    await this.leftovers.get(id)?.gone;
    await this.endClosed([...this.closing].filter((session) => session.id === id));
  }

  /** Waits until the programs of closed sessions have exited, or for the grace period, and ends what is left of them at once. */
  private async endClosed(sessions: HostedSession[]): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, this.killGraceMs + 500)));
    await Promise.race([Promise.all(sessions.map((session) => session.whenExited())), late]);
    clearTimeout(timer);
    for (const session of sessions) session.killNow();
    await Promise.all(sessions.map((session) => session.whenEnded()));
  }

  /** A session whose process is being looked for: `adopt`, `start` or `restoreExited` follows, or `HostedSession.goWithout`. */
  prepare(spec: SessionSpec): HostedSession {
    if (this.sessions.has(spec.id)) throw new Error(`Session ${spec.id} is already started`);
    const { cols = DEFAULT_COLS, rows = DEFAULT_ROWS } = spec.covers?.size ?? this.options;
    const session = new HostedSession(spec, this, cols, rows);
    this.sessions.set(spec.id, session);
    // Before the state says that the session is there: until then it may stay closed.
    this.noteEnding(spec.id, false);
    return session;
  }

  /**
   * Starts a session: a shell (`shellFor`'s, with the process environment) or an exec command
   * (with the captured login environment). A missing cwd falls back to the home folder with a
   * notice. `options.prelude` (a restored session's history and separator) is shown before
   * anything else. `prepared`: the session, if it is there already.
   */
  start(spec: SessionSpec, options: { prelude?: string } = {}, prepared?: HostedSession): HostedSession {
    const session = prepared ?? this.prepare(spec);
    if (options.prelude) session.notice(options.prelude);
    let cwd = spec.cwd;
    if (!isDirectory(cwd)) {
      session.notice(`Folder ${cwd} no longer exists; started in ${this.home}.\r\n`);
      cwd = this.home;
      this.report('onCwd', spec.id, cwd);
    }
    void this.run(session, spec, cwd);
    return session;
  }

  /** A session goes on with the process that an earlier Mindal left (`HostedSession.adopt`). */
  adopt(session: HostedSession, spec: SessionSpec, process: SessionProcess, known: KnownProgram): void {
    const isExec = spec.mode === 'exec' && spec.exec !== null;
    // Without a mark of a prompt nobody can tell whether it waits for input: it counts as ready when it is quiet, or soon.
    const readiness = { quietMs: this.readyQuietMs, fromStart: true, maxMs: this.execReadyMaxMs };
    const name = isExec ? spec.exec! : (known.shell?.file ?? 'the shell');
    session.adopt(process, known, { name, readiness, mapExit: isExec ? this.exitMapper(execPlan(spec.exec!, this.platform).program) : undefined });
  }

  /** Starts the program of a session, without a wait where nothing has to be waited for. */
  private async run(session: HostedSession, spec: SessionSpec, cwd: string): Promise<void> {
    let launch: Launch;
    try {
      if (spec.mode === 'exec' && spec.exec !== null) {
        const base = await Promise.resolve(this.options.loginEnv).catch(() => process.env);
        launch = this.execLaunch(session, spec, base, spec.exec, cwd);
      } else {
        const start = this.options.shellFor(spec);
        const { shell, notice } = (start instanceof Promise ? await start : start) ?? { shell: null, notice: null };
        if (session.killed) return;
        if (!shell) throw new Error(`No shell for ${spec.id}`);
        if (notice) session.notice(notice);
        launch = this.shellLaunch(session, spec, shell);
      }
    } catch (error) {
      if (!session.killed) session.goWithout(session.shownText, `mindal: failed to start the shell: ${messageOf(error)}`);
      return;
    }
    const { name, file: program, args, env } = launch;
    await this.hold(session, launch, { program, args, env, cwd }, (reason) => `mindal: failed to start ${name}: ${reason}`);
  }

  private env(session: HostedSession, spec: SessionSpec, base: Record<string, string | undefined>): Env {
    return sessionEnv({
      base,
      sessionId: spec.covers?.session ?? spec.id,
      workspaceId: spec.workspace,
      socket: this.options.socket,
      binDir: this.options.binDir,
      runId: session.runId,
      platform: this.platform,
    });
  }

  private execLaunch(session: HostedSession, spec: SessionSpec, base: Record<string, string | undefined>, command: string, cwd: string): Launch {
    const env = this.env(session, spec, base);
    const { file, args, program } = execPlan(command, this.platform, env);
    const readiness = { quietMs: this.readyQuietMs, fromStart: true, maxMs: this.execReadyMaxMs };
    return { name: command, file, args, env, readiness, mapExit: this.exitMapper(program, () => isMissingOnWindows(command, cwd, env)) };
  }

  /**
   * cmd.exe reports a missing program with 9009, or with 1 as `/c` may: it is reported like the POSIX
   * shells do (127). `isMissing`: whether it is certainly not there, asked where the code does not tell.
   */
  private exitMapper(program: string | null, isMissing: () => boolean = () => false): Launch['mapExit'] {
    if (this.platform !== 'win32') return undefined;
    const missing = { code: 127, notice: program ? `mindal: command not found: ${program}\r\n` : undefined };
    return (code) => (code === 9009 || (code !== 0 && isMissing()) ? missing : { code });
  }

  private shellLaunch(session: HostedSession, spec: SessionSpec, shell: ShellSpec): Launch {
    const env = this.env(session, spec, this.options.shellEnv ?? process.env);
    const { shellIntegrationDir } = this.options;
    // The scripts send the nonce with each command line (OSC 633 E).
    const start = shellIntegrationDir
      ? shellIntegration(shell, env, shellIntegrationDir, this.platform, session.nonce)
      : { ...shell, env, injected: false };
    session.setShell(shell, start.injected);
    const quietMs = start.injected ? this.integratedReadyQuietMs : this.readyQuietMs;
    return { name: start.file, file: start.file, args: start.args, env: start.env, readiness: { quietMs, fromStart: false } };
  }

  /**
   * Starts the process that holds a session, with its program (`launch`) or only to show its text.
   * Without a process the session shows that text itself, and why there is none.
   */
  private async hold(
    session: HostedSession,
    launch: Launch | null,
    start: { program: string | null; args?: string[] | string; env?: Env; cwd: string },
    failure: (reason: string) => string,
  ): Promise<void> {
    if (this.isTaken(session.id)) await this.whenFree(session.id);
    // Closed meanwhile: it never starts.
    if (session.killed) return;
    let process: SessionProcess;
    try {
      process = await this.options.backend.start({ ...start, ...session.startRequest() });
    } catch (error) {
      session.goWithout(session.shownText, session.killed ? null : failure(messageOf(error)));
      return;
    }
    session.attach(process, launch);
  }

  /**
   * The connection to a session's process was lost: it is made again if the process is still
   * there. One that is certainly gone leaves the session exited, with the history that was saved
   * last, and what is left of its programs is ended. One that cannot be used, or is lost again and
   * again and belongs to another Mindal by now (`MAX_RECONNECTS`), is let alone.
   */
  async connectionLost(session: HostedSession, process: SessionProcess): Promise<void> {
    if (session.killed) return session.letGo();
    const { id } = session;
    const found = session.isLostForGood
      ? this.unusable(id, 'the connection to its process is lost again and again; another Mindal may have taken the session over')
      : await this.look(id);
    if (found?.process) return session.reattach(found.process);
    if (!found) await endProgram(process, id, this.killGraceMs, session.hurried);
    const history = (await this.options.savedHistory?.(id).catch(() => null)) ?? '';
    if (!found) return session.goWithout(history, session.killed ? null : '\x1b[0m\r\nmindal: the session was lost: its process ended unexpectedly');
    // Closed meanwhile.
    if (session.isClosed) await found.kill().catch((error: unknown) => console.error(`SessionHost: ending ${id} failed:`, error));
    this.letAlone(session, found, history);
  }

  /**
   * The process of a session is there, or may be, and cannot be used: the session has exited and
   * shows its saved history and the reason. Its program may work on, so nothing but a close of the
   * session ends it. An overlay is closed by any key, and the next start does not try it again.
   */
  letAlone(session: HostedSession, found: UnreachableSession, history: string): void {
    if (session.killed) return session.goWithout(history, null, found);
    const advice = session.covers
      ? 'Its program may still be running; closing this ends it.'
      : 'Its program may still be running: start Mindal again to try once more, or close the session to end it.';
    session.goWithout(history, `\x1b[0m\r\nmindal: ${found.reason}. ${advice}`, found);
    this.report('onLetAlone', session.id);
  }

  /**
   * Adds a restored session that runs no program (exec sessions and sessions that had already
   * exited): its terminal shows `text`, and it is exited with the saved exit code. `prepared`:
   * the session, if it is there already.
   */
  restoreExited(spec: SessionSpec, text: string, exitCode: number | null, prepared?: HostedSession): HostedSession {
    const session = prepared ?? this.prepare(spec);
    session.notice(text);
    session.markRestoredExited(exitCode);
    void this.hold(session, null, { program: null, cwd: spec.cwd }, (reason) => `mindal: ${reason}`);
    return session;
  }

  /**
   * Ends a session's program with everything it started and its process, and forgets it; its exit
   * is not reported. With `history`, it resolves the session's history as a snapshot keeps it
   * (`HostedSession.history`), of the output before the kill (the exit line and anything printed
   * after the kill are left out). Without it, for an unknown session and for one whose process is
   * gone, it resolves null.
   */
  close(id: SessionId, options: { history?: boolean } = {}): Promise<string | null> {
    const session = this.sessions.get(id);
    if (!session) return Promise.resolve(null);
    const history = options.history ? session.history() : null;
    this.noteEnding(id, true);
    this.end(session, true, history ?? undefined);
    return history ?? Promise.resolve(null);
  }

  private end(session: HostedSession, isClosed: boolean, first?: Promise<unknown>): void {
    this.sessions.delete(session.id);
    session.kill(isClosed, first);
    // Kept until its process is gone: a shutdown meanwhile ends it at once, a reopen waits for it.
    this.closing.add(session);
    void session.whenEnded().then(() => this.closing.delete(session));
  }

  /**
   * Ends every session (shutdown): SIGHUP, then, once all have exited or after the grace period,
   * SIGKILL to their process trees at once, so jobs that ignore SIGHUP (`nohup`) do not outlive
   * the app, which exits before a closed session's grace period would be over. Sessions closed
   * just before are ended then too. Resolves when their processes are gone. A process that cannot
   * be used is let alone: the user cannot see what runs in it, and the next start looks for it again.
   */
  async dispose(): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.isUnreachable) this.sessions.delete(id);
      else this.end(session, false);
    }
    await this.settle();
  }

  /**
   * Leaves the sessions that `keep` names to the next Mindal, by default those whose program runs or
   * is being started. The processes of the others are ended, those of closed sessions too.
   */
  async leave(keep: (session: HostedSession) => boolean = (session) => session.state !== 'exited'): Promise<void> {
    const left: Array<Promise<void>> = [];
    for (const [id, session] of this.sessions) {
      if (!keep(session)) continue;
      this.sessions.delete(id);
      left.push(session.leave().catch((error: unknown) => console.error(`SessionHost: leaving ${id} failed:`, error)));
    }
    await Promise.all([this.dispose(), ...left]);
  }

  /** Resolves when nothing is being ended or looked for any more. */
  private async settle(): Promise<void> {
    await this.whenAllFound();
    await Promise.all([this.endClosed([...this.closing]), ...[...this.leftovers.values()].map(({ gone }) => gone)]);
  }
}

/** Resolves when `work` is done, failed or not, or after `ms`. */
export async function inTime(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
