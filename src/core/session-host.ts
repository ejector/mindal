// Per session: a PTY plus a headless terminal that receives every chunk of output.
// The PTY is always drained, whether or not the window shows the session. The headless terminal
// backs `session read`, snapshots for the window and history, OSC 0/2 (title), OSC 7 (cwd),
// OSC 133 (prompt marks: readiness for `write`; a D with the session's nonce ends a command line
// for good), OSC 633 E (the command line a C runs, taken only with the session's nonce), OSC 7501
// (the program's own status) and the replies to the program's terminal queries.
// The SessionHost never changes the Model itself: it reports through `SessionHostEvents`.
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import * as headlessModule from '@xterm/headless';
import * as serializeModule from '@xterm/addon-serialize';
import type { ISerializeOptions } from '@xterm/addon-serialize';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { keySequence } from './keys';
import { parseProgramStatus, PROGRAM_STATUS_REPLY, type ProgramReport } from './program-status';
import { MindalError, type Session, type SessionId } from './protocol';
import type { Env, PtyBackend, PtyProcess } from './pty-backend';
import { execPlan, isWslShell, runningShellKind, shellIntegration, type IntegratedShell, type ShellSpec } from './shell';
import { sessionEnv } from './shell-env';
import { answerColorQueries, type TerminalColors } from './terminal-queries';
import { windowsDrivePath } from './terminal-paths';
import { DARK_THEME, type TerminalTheme } from './terminal-theme';

// Both packages are CommonJS bundles: under plain Node ESM (vitest) only `default` is present.
type HeadlessExports = typeof import('@xterm/headless');
type SerializeExports = typeof import('@xterm/addon-serialize');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;
const { SerializeAddon } = ((serializeModule as { default?: SerializeExports }).default ?? serializeModule) as SerializeExports;

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
export const SCROLLBACK = 10_000;
/** History snapshots leave out terminal modes and the alternate screen: a restored shell must not inherit them. */
export const SNAPSHOT_OPTIONS = { excludeModes: true, excludeAltBuffer: true } as const;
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

/** What the SessionHost reports back (the core forwards it to the Model). */
export interface SessionHostEvents {
  /** OSC 7, or the home folder a session started in because its cwd was missing. */
  onCwd?(id: SessionId, cwd: string): void;
  /** OSC 0 / OSC 2. */
  onTitle?(id: SessionId, title: string): void;
  onExit?(id: SessionId, exitCode: number): void;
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
  /** OSC 7501: a program states what it is doing (`program-status.ts`). */
  onProgramStatus?(id: SessionId, report: ProgramReport): void;
}

/** The shell a shell session starts, and Mindal's line written into its terminal before the spawn (null: none). */
export interface ShellStart {
  shell: ShellSpec;
  notice: string | null;
}

export interface SessionHostOptions {
  backend: PtyBackend;
  /**
   * The shell of a shell session, asked when it starts: at once, or a promise (a shell looked up
   * on the login environment's PATH), which the spawn waits for as an exec session waits for
   * `loginEnv`. Its `notice` is written into the terminal before the spawn.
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
  /** The core's run id (`MINDAL_RUN_ID` of every session); none when not given. */
  runId?: string;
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
  /** The active terminal theme (`terminal.theme`): colour queries are answered from it; default `dark`. */
  theme?: () => TerminalTheme;
  events?: SessionHostEvents;
}

/** The fields of a Session the host needs to start it. */
export type SessionSpec = Pick<Session, 'id' | 'workspace' | 'cwd' | 'mode' | 'exec' | 'shell'>;

export type OutputListener = (data: string) => void;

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

function isDirectory(path: string): boolean {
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
  const drivePath = windowsDrivePath(path);
  if (drivePath !== null) return drivePath;
  if (/^\/\/[^/]/.test(path)) return path;
  return null;
}

/**
 * An OSC 633 E (`E;<line>;<nonce>`, as VS Code's shell integration sends it): the line unescaped
 * as VS Code does (`\\` → `\`, `\xNN` → that character) and the nonce (null when none follows the
 * line); null for another OSC 633 message.
 */
export function parseOsc633Line(data: string): { line: string; nonce: string | null } | null {
  if (!data.startsWith('E;')) return null;
  const [value = '', nonce] = data.slice(2).split(';', 2);
  const line = value.replace(/\\(\\|x([0-9a-f]{2}))/gi, (_match, op: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : op));
  return { line, nonce: nonce ?? null };
}

/** The exit code of an OSC 133 D (`D;<code>`), or null when it carries none. */
function commandEndCode(data: string): number | null {
  const code = data.split(';')[1];
  return code !== undefined && /^-?\d+$/.test(code) ? Number(code) : null;
}

/** The nonce of an OSC 133 D (`D;<code>;<nonce>`, as Mindal's scripts send it), or null. */
export function commandEndNonce(data: string): string | null {
  return data.split(';')[2] ?? null;
}

/** One session: PTY + headless terminal. */
export class HostedSession {
  readonly id: SessionId;
  readonly terminal: HeadlessTerminal;
  private readonly serializer: InstanceType<typeof SerializeAddon>;
  /** The colours the program set (OSC 4/10/11/12), which the serializer does not write. */
  private readonly colors: TerminalColors;
  private readonly listeners = new Set<OutputListener>();
  private pty: PtyProcess | null = null;
  private _state: 'starting' | 'running' | 'exited' = 'starting';
  private _exitCode: number | null = null;
  private killRequested = false;
  private disposed = false;
  private killTimer: NodeJS.Timeout | null = null;
  /** The process a kill was sent to; still escalated to SIGKILL after it exits (jobs left behind). */
  private killTarget: PtyProcess | null = null;
  /** The SIGKILL round of the kill, once sent: settles when its signals are out. */
  private sigkillSent: Promise<void> | null = null;
  /** Settles when the kill's SIGKILL round is out (created with the kill). */
  private killDone: Promise<void> | null = null;
  private resolveKillDone: (() => void) | null = null;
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
  private sawOutput = false;
  /** An OSC 133 C (a command line runs) arrived, and no D (it ended) or A (a prompt) after it. */
  private commandRunning = false;
  /** The running command (see `commandRunning`) was reported with a line of the nonce. */
  private commandHasLine = false;
  /** An OSC 133 C arrived at least once: the shell marks its command lines. */
  private sawCommandStart = false;
  /** The command line of an OSC 633 E, until the C it belongs to (or the next A). */
  private pendingLine: string | null = null;
  /** An exec session (a program, not a shell): changes only the timeout message. */
  private readonly isExec: boolean;
  /**
   * The secret the shell integration sends after the line of an OSC 633 E and the exit code of an
   * OSC 133 D (`MINDAL_NONCE`, which the script reads and unsets; PowerShell's `-Command` text, see
   * `shellIntegration`): an E without it was printed by a program, not the shell, and is ignored,
   * as in VS Code; a D without it ends no restore line.
   */
  readonly nonce: string = randomUUID();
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
    this.terminal = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.terminal.loadAddon(this.serializer);
    // Replies to the program's queries (cursor position, device attributes, colours) come from here,
    // locked or not, shown or not; the window's xterm.js answers none (terminal-queries.ts).
    this.terminal.onData((data) => this.input(data));
    this.colors = answerColorQueries(this.terminal.parser, (data) => this.input(data), () => host.theme());
    // A closed session still parses output during the kill grace period: report nothing then.
    this.terminal.onTitleChange((title) => {
      if (!this.killRequested) host.report('onTitle', this.id, title);
    });
    this.terminal.parser.registerOscHandler(7, (data) => {
      const cwd = parseOsc7(data, host.platform);
      if (cwd && !this.killRequested) host.report('onCwd', this.id, cwd);
      return true;
    });
    // The Program Status Protocol: its support query is answered here, whether or not the window shows
    // the session; the window's xterm.js ignores the sequence.
    this.terminal.parser.registerOscHandler(7501, (data) => {
      const report = this.killRequested || this._state === 'exited' ? null : parseProgramStatus(data);
      if (report === 'query') this.input(PROGRAM_STATUS_REPLY);
      else if (report !== null) host.report('onProgramStatus', this.id, report);
      return true;
    });
    // OSC 133 A: the prompt starts. The first one since the start makes the session ready once the
    // prompt has settled (the line editor may turn bracketed paste on after it, in a later chunk).
    // C: a command line runs, until D (it ended) or the next A. The shell sends the line in an
    // OSC 633 E with the session's nonce right before the C; an E without it is ignored. A C while
    // one runs starts nothing, unless it follows such an E and the running command has no line yet:
    // the user's own shell integration (iTerm2's, Powerlevel10k's) may send its C first, from a hook
    // that runs before Mindal's, and the shell's line still wins then. A program's output never
    // has the nonce, so it cannot set or replace a line. A D with the nonce is the shell's own end
    // of the line (`onLineEnd`), also after a program's mark ended it earlier.
    this.terminal.parser.registerOscHandler(633, (data) => {
      const e = parseOsc633Line(data);
      if (e !== null && e.nonce === this.nonce) this.pendingLine = e.line;
      return true;
    });
    this.terminal.parser.registerOscHandler(133, (data) => {
      const mark = data.split(';', 1)[0];
      const line = this.pendingLine;
      if (mark === 'A' || mark === 'C') this.pendingLine = null;
      if (mark === 'C') {
        if (!this.commandRunning || (line !== null && !this.commandHasLine)) {
          this.commandRunning = true;
          this.commandHasLine = line !== null;
          this.sawCommandStart = true;
          if (!this.killRequested) host.report('onCommandStart', this.id, line);
        }
      } else if ((mark === 'D' || mark === 'A') && this.commandRunning) {
        this.commandRunning = false;
        this.commandHasLine = false;
        if (!this.killRequested) host.report('onCommandEnd', this.id, mark === 'D' ? commandEndCode(data) : null);
      }
      if (mark === 'D' && commandEndNonce(data) === this.nonce && !this.killRequested) host.report('onLineEnd', this.id, commandEndCode(data));
      if (mark === 'A' && !this._promptReady) {
        this.promptSeen = true;
        // Ready without a mark (the quiet fallback): the prompt now settles on its own timer.
        if (this._ready) this.restartPromptTimer();
        else this.restartQuietTimer();
      }
      return true;
    });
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

  /** The PTY's process; null until there is one (on Windows node-pty starts it a moment after the spawn). */
  get pid(): number | null {
    return this.pty && this.pty.pid > 0 ? this.pty.pid : null;
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  /** Subscribes to raw output chunks (including Mindal's own lines); returns the unsubscribe function. */
  onOutput(listener: OutputListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Feeds output to the headless terminal and the listeners. */
  private emit(data: string): void {
    this.terminal.write(data);
    for (const listener of [...this.listeners]) {
      try {
        listener(data);
      } catch (error) {
        console.error(`SessionHost: an output listener of ${this.id} failed:`, error);
      }
    }
  }

  /**
   * Called by the host once the process is spawned. A process killed by a signal exits with
   * 128 + the signal number, as shells report it; `mapExit` may rewrite the code first.
   */
  attach(pty: PtyProcess, readiness: Readiness, mapExit: (exitCode: number) => number = (code) => code): void {
    this.pty = pty;
    this._state = 'running';
    this.readiness = readiness;
    for (const resolve of this.startWaiters.splice(0)) resolve();
    if (readiness.fromStart) this.restartQuietTimer();
    pty.onData((data) => {
      if (!this._ready) {
        if (!this.sawOutput) {
          this.sawOutput = true;
          if (readiness.maxMs !== undefined) this.maxTimer = setTimeout(() => this.markReady(), readiness.maxMs);
        }
        this.restartQuietTimer();
      } else if (this.promptTimer) {
        this.restartPromptTimer();
      }
      this.emit(data);
    });
    pty.onExit((exit) => this.finish(mapExit(exit.signal ? 128 + exit.signal : exit.exitCode)));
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
    this.resolveWaiters();
  }

  /** Waits the settle period after a prompt mark that came once the session was already ready. */
  private restartPromptTimer(): void {
    if (this._promptReady || this._state !== 'running') return;
    if (this.promptTimer) clearTimeout(this.promptTimer);
    this.promptTimer = setTimeout(() => {
      this.promptTimer = null;
      if (this._promptReady || this._state === 'exited') return;
      this._promptReady = true;
      this.resolveWaiters();
    }, this.host.promptSettleMs);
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

  /** Whether its shell runs in WSL (`isWslShell`); false for an exec session and before the spawn. */
  get inWsl(): boolean {
    return !this.isExec && this._shell !== null && isWslShell(this._shell.file, this.host.platform);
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

  /** The running process (an exec session may still wait for the login env), after the headless
   * terminal has parsed all output so its modes are current. */
  private async runningPty(): Promise<PtyProcess> {
    if (this._state === 'starting') await new Promise<void>((resolve) => this.startWaiters.push(resolve));
    await this.flush();
    if (this._state !== 'running' || !this.pty) throw this.exitedError();
    return this.pty;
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
      const pty = await this.runningPty();
      pty.write(this.textData(text));
    });
  }

  /**
   * Types a line and presses Enter as one input task (`write` then `press('enter')`, with no
   * queued input between them), once the session is ready (with `prompt`, once its shell showed a
   * prompt mark: see `whenReady`). The wait for a prompt mark comes before the line joins the input
   * queue, so agent input does not wait behind it. After the wait, `cancelled()` (when given)
   * returning true types nothing; resolves whether anything was typed.
   */
  async writeLine(text: string, options: WriteOptions & { cancelled?: () => boolean; prompt?: boolean } = {}): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? WRITE_TIMEOUT_MS;
    if (options.prompt) await this.whenReady(timeoutMs, true);
    let typed = false;
    return this.enqueue(async () => {
      await this.whenReady(timeoutMs);
      if (options.cancelled?.()) return;
      const pty = await this.runningPty();
      pty.write(this.textData(text));
      pty.write(keySequence('enter', { applicationCursorKeys: this.terminal.modes.applicationCursorKeysMode }));
      typed = true;
    }).then(() => typed);
  }

  /** What `write` sends for a text: a bracketed paste when it has a line break and the program enabled that mode. */
  private textData(text: string): string {
    if (!/[\r\n]/.test(text) || !this.terminal.modes.bracketedPasteMode) return text;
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
      const pty = await this.runningPty();
      pty.write(keySequence(key, { applicationCursorKeys: this.terminal.modes.applicationCursorKeysMode }));
    };
    return key.trim().toLowerCase() === 'ctrl+c' ? send() : this.enqueue(send);
  }

  /**
   * What would be lost if the session were closed now: the name of the program running in the
   * shell's foreground (`''` when a program runs but its name is unknown), or `null` when the
   * shell is idle, the session has exited or its process has not started. Where the PTY cannot
   * tell its foreground (Windows, `ps` failed), a command line between OSC 133 C and the next
   * D or A counts as a running program.
   */
  async runningProgram(): Promise<string | null> {
    const pty = this.pty;
    if (this._state !== 'running' || !pty) return null;
    let name: string | null | undefined;
    try {
      name = await pty.foreground?.();
    } catch {
      name = undefined;
    }
    if (this._state !== 'running' || this.pty !== pty) return null;
    if (name !== undefined) return name;
    await this.flushUntilExit();
    return this._state === 'running' && this.commandRunning ? '' : null;
  }

  /**
   * Whether a command runs in the session now: an exec session's program while it runs; in a shell,
   * a program in the PTY's foreground (read with the backend's short cache, `{ cached: true }`), or
   * where the PTY cannot tell, a command line between OSC 133 C and the next D or A. Shells that send
   * A and D but no C for a line (PowerShell without PSReadLine, bash for a compound-only line) are
   * decided by the foreground. False once the session has exited; null when the session cannot
   * tell: the PTY cannot tell its foreground (Windows' ConPTY, `ps` failed) and no OSC 133 C is
   * pending (a shell without the marks, cmd.exe, PowerShell without PSReadLine sends no C). The
   * caller then decides from a fresh process table.
   */
  async commandActivity(): Promise<boolean | null> {
    if (this._state !== 'running' || !this.pty) return false;
    if (this.isExec) return true;
    const pty = this.pty;
    let name: string | null | undefined;
    try {
      name = await pty.foreground?.({ cached: true });
    } catch {
      name = undefined;
    }
    if (this._state !== 'running' || this.pty !== pty) return false;
    if (name !== undefined) return name !== null;
    await this.flushUntilExit();
    if (this._state !== 'running') return false;
    return this.commandRunning ? true : null;
  }

  /**
   * Whether the shell marks its command lines (an OSC 133 C has arrived): its command end is then
   * seen from the marks. Without them a foreground program may be another one than the command a
   * caller cares about (a `vim` started after a `claude attach` ended).
   */
  get marksCommands(): boolean {
    return this.sawCommandStart;
  }

  /** Writes Mindal's own text (notices) into the session, as if the program printed it. */
  notice(text: string): void {
    this.emit(text);
  }

  /** The process is gone (or never started): writes the exit line and reports the exit. */
  finish(exitCode: number): void {
    if (this._state === 'exited') return;
    this._state = 'exited';
    this._exitCode = exitCode;
    this.pty = null;
    this.clearQuietTimer();
    for (const waiter of this.readyWaiters.splice(0)) waiter.reject(this.exitedError());
    for (const resolve of this.startWaiters.splice(0)) resolve();
    this.emit(`\r\n[Session exited (code ${exitCode})]\r\n`);
    for (const resolve of this.exitWaiters.splice(0)) resolve();
    if (!this.killRequested) this.host.report('onExit', this.id, exitCode);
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
   * mouse reports); ignored unless the process is running. `typed`: the user typed it in the
   * window (not a focus or mouse report, nor a reply to a terminal query), which `typedAtPrompt`
   * counts once the shell showed a prompt mark.
   */
  input(data: string | Buffer, typed = false): void {
    if (this._state !== 'running' || !this.pty) return;
    if (typed && this.promptSeen) this._typedAtPrompt = true;
    this.pty.write(data);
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
    if (c === this.terminal.cols && r === this.terminal.rows) return;
    this.terminal.resize(c, r);
    if (this._state === 'running') this.pty?.resize(c, r);
  }

  /** Resolves once the headless terminal has parsed everything written so far. */
  flush(): Promise<void> {
    return new Promise((resolve) => this.terminal.write('', resolve));
  }

  /**
   * Resolves once the marks of the output so far are parsed, or at the exit (the terminal disposed);
   * its exit waiter is removed when the flush resolves first, so repeated calls leave nothing behind.
   */
  private flushUntilExit(): Promise<void> {
    if (this._state === 'exited') return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        const i = this.exitWaiters.indexOf(done);
        if (i >= 0) this.exitWaiters.splice(i, 1);
        resolve();
      };
      this.exitWaiters.push(done);
      this.terminal.write('', done);
    });
  }

  /** Resolves when the process has exited. */
  whenExited(): Promise<void> {
    if (this._state === 'exited') return Promise.resolve();
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  /**
   * The text of the active buffer (scrollback + screen): wrapped rows joined into one line,
   * trailing spaces and trailing blank lines removed; the last `lines` lines when given.
   */
  readText(lines?: number): string[] {
    const buffer = this.terminal.buffer.active;
    const limit = lines !== undefined && lines >= 0 ? lines : Infinity;
    // Walk backward one logical line (a row plus the wrapped rows after it) at a time, so asking
    // for the last few lines does not translate the whole scrollback.
    const out: string[] = [];
    let end = buffer.length - 1;
    while (end >= 0 && out.length < limit) {
      let start = end;
      while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
      let text = '';
      for (let y = start; y <= end; y++) text += buffer.getLine(y)?.translateToString(false) ?? '';
      end = start - 1;
      text = text.replace(/\s+$/, '');
      if (text === '' && out.length === 0) continue; // trailing blank lines
      out.push(text);
    }
    return out.reverse();
  }

  /** The serialized headless terminal (for window attach and history snapshots). */
  serialize(options?: ISerializeOptions): string {
    return this.serializer.serialize(options);
  }

  /**
   * The session's history as a snapshot keeps it (`history/<id>.snap`): the terminal serialized
   * without modes and the alternate screen, the cursor moved below the last row with text, so a
   * separator written after it goes below all the old output.
   */
  snapshot(): string {
    return this.serialize(SNAPSHOT_OPTIONS) + this.cursorBelowContent();
  }

  /**
   * The snapshot (`snapshot`) of the output written so far, taken once the terminal has parsed it:
   * output that arrives after this call (the kill's, the exit line) is not in it. Rejects when the
   * terminal is disposed first.
   */
  snapshotNow(): Promise<string> {
    if (this.disposed) return Promise.reject(new Error(`Session ${this.id} is disposed`));
    // A write's callback runs right after its own chunk is parsed, before any later chunk.
    return new Promise((resolve) => this.terminal.write('', () => resolve(this.snapshot())));
  }

  /**
   * The sequences that give the window's terminal the colours the program set (see
   * `TerminalColors.windowSequences`); the window's snapshot starts with them, history snapshots don't.
   */
  colorSequences(): string {
    return this.colors.windowSequences();
  }

  /**
   * Moves the normal buffer's cursor down to the last row with text below it, as an escape
   * sequence; empty when no text is below the cursor. A full-screen program (Claude Code) may
   * leave the cursor mid-screen: a history snapshot ends with this, so the restart separator is
   * written below all the old output instead of over its last rows.
   */
  cursorBelowContent(): string {
    const buffer = this.terminal.buffer.normal;
    const cursorRow = buffer.baseY + buffer.cursorY;
    for (let y = buffer.length - 1; y > cursorRow; y--) {
      if (buffer.getLine(y)?.translateToString(true)) return `\x1b[${y - cursorRow}B`;
    }
    return '';
  }

  /**
   * Kills the process tree: SIGHUP, then SIGKILL after the grace period, even when the process
   * itself has exited by then (jobs that ignore SIGHUP are left behind). A session whose process
   * has not been spawned yet never starts.
   */
  kill(): void {
    this.killRequested = true;
    if (this._state === 'exited' || !this.pty || this.killTarget) return;
    const target = this.pty;
    this.killTarget = target;
    this.killDone = new Promise((resolve) => (this.resolveKillDone = resolve));
    void signalProcess(target, 'SIGHUP').catch((error: unknown) => {
      console.error(`SessionHost: killing ${this.id} failed:`, error);
    });
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      void this.sendSigkill();
    }, this.host.killGraceMs);
  }

  /**
   * Sends the SIGKILL round of a kill now instead of after the grace period (shutdown: the app
   * exits before the timer would fire); resolves once it is signalled. Nothing to do without a kill.
   */
  killNow(): Promise<void> {
    return this.killTarget ? this.sendSigkill() : Promise.resolve();
  }

  /** Settles once the kill's SIGKILL round is out; at once when the kill had no process to signal. */
  whenKillDone(): Promise<void> {
    return this.killDone ?? Promise.resolve();
  }

  private sendSigkill(): Promise<void> {
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = null;
    const target = this.killTarget;
    this.sigkillSent ??= (target ? signalProcess(target, 'SIGKILL') : Promise.resolve()).catch((error: unknown) => {
      console.error(`SessionHost: killing ${this.id} failed:`, error);
    }).finally(() => this.resolveKillDone?.());
    return this.sigkillSent;
  }

  get killed(): boolean {
    return this.killRequested;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearQuietTimer();
    this.listeners.clear();
    this.terminal.dispose();
  }
}

/** Signals a PTY's process; a synchronous throw from `kill` becomes a rejected promise. */
function signalProcess(target: PtyProcess, signal: NodeJS.Signals): Promise<void> {
  try {
    return Promise.resolve(target.kill(signal));
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Starts and tracks the sessions' processes and headless terminals. */
export class SessionHost {
  readonly events: SessionHostEvents;
  readonly platform: NodeJS.Platform;
  readonly killGraceMs: number;
  readonly readyQuietMs: number;
  readonly integratedReadyQuietMs: number;
  readonly promptSettleMs: number;
  readonly execReadyMaxMs: number;
  private readonly sessions = new Map<SessionId, HostedSession>();
  /** Closed sessions whose SIGKILL round is not sent yet. */
  private readonly closing = new Set<HostedSession>();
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

  /** Calls an event callback; an error it throws is reported and does not fail the caller. */
  report<K extends keyof SessionHostEvents>(name: K, ...args: Parameters<NonNullable<SessionHostEvents[K]>>): void {
    const callback = this.events[name] as ((...a: typeof args) => void) | undefined;
    if (!callback) return;
    try {
      callback.apply(this.events, args);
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

  /** The PID of the PTY's root process (the shell or the exec program) of every running session. */
  rootPids(): Map<SessionId, number> {
    const pids = new Map<SessionId, number>();
    for (const [id, session] of this.sessions) {
      const pid = session.state === 'running' ? session.pid : null;
      if (pid !== null) pids.set(id, pid);
    }
    return pids;
  }

  private create(spec: SessionSpec): HostedSession {
    if (this.sessions.has(spec.id)) throw new Error(`Session ${spec.id} is already started`);
    const session = new HostedSession(spec, this, this.options.cols ?? DEFAULT_COLS, this.options.rows ?? DEFAULT_ROWS);
    this.sessions.set(spec.id, session);
    return session;
  }

  /**
   * Starts a session: a shell (`shellFor`'s, with the process environment) or an exec command
   * (with the captured login environment). A missing cwd falls back to the home folder with a
   * notice. `options.prelude` (a restored session's history and separator) is written into the
   * terminal before anything else.
   */
  start(spec: SessionSpec, options: { prelude?: string } = {}): HostedSession {
    const session = this.create(spec);
    // Text in the terminal before the process starts, which ConPTY must not clear (Windows).
    let shown = false;
    if (options.prelude) {
      session.notice(options.prelude);
      shown = true;
    }

    let cwd = spec.cwd;
    if (!isDirectory(cwd)) {
      session.notice(`Folder ${cwd} no longer exists; started in ${this.home}.\r\n`);
      shown = true;
      cwd = this.home;
      this.report('onCwd', spec.id, cwd);
    }

    if (spec.mode === 'exec' && spec.exec !== null) {
      const command = spec.exec;
      void Promise.resolve(this.options.loginEnv)
        .catch(() => process.env)
        .then((base) => this.spawn(session, spec, cwd, base, command, shown))
        .catch((error: unknown) => console.error(`SessionHost: starting ${spec.id} failed:`, error));
    } else {
      const base = this.options.shellEnv ?? process.env;
      const failed = (error: unknown): void => {
        if (session.killed || this.sessions.get(spec.id) !== session) {
          session.abort();
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        session.notice(`mindal: failed to start the shell: ${message}\r\n`);
        session.finish(1);
      };
      let start: ShellStart | Promise<ShellStart>;
      try {
        start = this.options.shellFor(spec);
      } catch (error) {
        failed(error);
        return session;
      }
      if (start instanceof Promise) {
        // A throw in spawn itself ends the session too: nothing else would leave `starting`.
        void start
          .then((s) => this.spawn(session, spec, cwd, base, null, shown, s))
          .catch(failed)
          .catch((error: unknown) => {
            console.error(`SessionHost: starting ${spec.id} failed:`, error);
          });
      } else {
        this.spawn(session, spec, cwd, base, null, shown, start);
      }
    }
    return session;
  }

  private spawn(
    session: HostedSession,
    spec: SessionSpec,
    cwd: string,
    base: Record<string, string | undefined>,
    command: string | null,
    inheritCursor: boolean,
    start: ShellStart | null = null,
  ): void {
    if (session.killed || this.sessions.get(spec.id) !== session) {
      session.abort();
      return;
    }
    if (start?.notice) {
      session.notice(start.notice);
      inheritCursor = true;
    }
    const env = sessionEnv({
      base,
      sessionId: spec.id,
      workspaceId: spec.workspace,
      socket: this.options.socket,
      binDir: this.options.binDir,
      runId: this.options.runId,
      platform: this.platform,
    });
    const plan = command === null ? null : execPlan(command, this.platform, env);
    let file: string;
    let args: string[] | string;
    let spawnEnv = env;
    let readiness: Readiness;
    if (plan) {
      ({ file, args } = plan);
      readiness = { quietMs: this.readyQuietMs, fromStart: true, maxMs: this.execReadyMaxMs };
    } else if (start === null) {
      throw new Error(`No shell for ${spec.id}`);
    } else if (this.options.shellIntegrationDir) {
      // The scripts send the nonce with each command line (OSC 633 E).
      const integrated = shellIntegration(start.shell, env, this.options.shellIntegrationDir, this.platform, session.nonce);
      ({ file, args, env: spawnEnv } = integrated);
      session.setShell(start.shell, integrated.injected);
      readiness = { quietMs: integrated.injected ? this.integratedReadyQuietMs : this.readyQuietMs, fromStart: false };
    } else {
      ({ file, args } = start.shell);
      session.setShell(start.shell, false);
      readiness = { quietMs: this.readyQuietMs, fromStart: false };
    }
    let pty: PtyProcess;
    try {
      pty = this.options.backend.spawn({ file, args, cwd, env: spawnEnv, cols: session.cols, rows: session.rows, inheritCursor });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      session.notice(`mindal: failed to start ${command ?? file}: ${message}\r\n`);
      session.finish(1);
      return;
    }
    if (plan && this.platform === 'win32') {
      // cmd.exe reports a missing program with 9009: report it like the POSIX shells do (127).
      session.attach(pty, readiness, (code) => {
        if (code !== 9009) return code;
        if (plan.program) session.notice(`mindal: command not found: ${plan.program}\r\n`);
        return 127;
      });
    } else {
      session.attach(pty, readiness);
    }
  }

  /**
   * Adds a restored session that gets no process (exec sessions and sessions that had already
   * exited): its terminal shows `text`, and it is exited with the saved exit code.
   */
  restoreExited(spec: SessionSpec, text: string, exitCode: number | null): HostedSession {
    const session = this.create(spec);
    session.notice(text);
    session.markRestoredExited(exitCode);
    return session;
  }

  /**
   * Kills a session's process tree and forgets it; its exit is not reported. With `history`, it
   * resolves the session's history as a snapshot keeps it (`HostedSession.snapshot`), of the
   * output received before the kill (the exit line and anything printed after the kill are left
   * out); the terminal is disposed only after it is taken. Without it (or for an unknown
   * session), it resolves null.
   */
  close(id: SessionId, options: { history?: boolean } = {}): Promise<string | null> {
    const session = this.sessions.get(id);
    if (!session) return Promise.resolve(null);
    this.sessions.delete(id);
    const history: Promise<string | null> = options.history ? session.snapshotNow() : Promise.resolve(null);
    session.kill();
    // Kept until its SIGKILL round is out: a shutdown meanwhile sends it at once.
    this.closing.add(session);
    void Promise.all([session.whenExited(), history.catch(() => null)]).then(() => session.dispose());
    void session.whenKillDone().then(() => this.closing.delete(session));
    return history;
  }

  /**
   * Kills every session (shutdown): SIGHUP, then, once all have exited or after the grace period,
   * SIGKILL to their process trees at once, so jobs that ignore SIGHUP (`nohup`) do not outlive
   * the app, which exits before a closed session's SIGKILL timer would fire. Sessions closed just
   * before get their SIGKILL then too. Resolves when the SIGKILL signals are out.
   */
  async dispose(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of all) session.kill();
    await Promise.race([
      Promise.all(all.map((s) => s.whenExited())),
      new Promise((resolve) => setTimeout(resolve, this.killGraceMs + 500).unref()),
    ]);
    await Promise.all([...all, ...this.closing].map((s) => s.killNow()));
    for (const session of all) session.dispose();
  }
}
