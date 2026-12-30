// How a session's program runs apart from Mindal: `SessionBackend` starts and finds the processes
// that hold a session, `SessionProcess` is one of them. The real ones (`HostBackend`) are
// `mindal-host` processes; tests have a fake (`tests/fake-backend.ts`).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyHostProgram,
  exists,
  hostedSessions,
  isHostGone,
  isHostProcess,
  processExists,
  readHostFile,
  removeHostFiles,
  removeUnfinishedHostFiles,
  removeUnusedHostPrograms,
} from './host-files';
import { CONNECT_TIMEOUT_MS, HostClient, HostError, type HostEvents, type HostScreen } from './host-client';
import { encodeJson, hostTheme, parseHostFile, TO, type HostExit, type HostFacts, type HostFile, type HostRequest } from './host-protocol';
import { clearForegroundCache, ProcessTree } from './process-tree';
import { sanitizeEnv } from './shell-env';
import { DARK_THEME, type TerminalTheme } from './terminal-theme';

export { HostError, type HostEvents as SessionProcessEvents, type HostScreen as SessionScreen } from './host-client';
export type { HostExit as ProgramExit, HostFacts as SessionFacts, HostModes as InputModes, HostOsc as Osc } from './host-protocol';

/** What a session starts with. */
export interface SessionStart {
  id: string;
  /** The program to run; null: none, the session only shows `text` (one restored as exited). */
  program: string | null;
  /** Arguments; a string is a raw command line, used on Windows where quoting matters (`cmd.exe /s /c`). */
  args?: string[] | string;
  cwd?: string;
  /**
   * The whole environment of the program, which gets nothing else of Mindal's; `MINDAL_APP_PID`
   * is set to the PID of the process that holds the session, the program's parent.
   */
  env?: Record<string, string>;
  cols: number;
  rows: number;
  /** Shown before the program starts: a restored history, a notice. */
  text?: string;
  theme?: TerminalTheme;
  /** The first note (see `setNote`). */
  note?: unknown;
  /** Both come back in the facts of a later connection. */
  runId?: string;
  nonce?: string;
}

/**
 * A process that holds a session: its program, if there is one, and its screen with the history.
 * It outlives Mindal, until `end`.
 *
 * Everything happens in one order. What is sent takes effect in the order of the calls. Events come
 * in the order in which things happened, and an answer comes between them: everything the program
 * had printed by then was reported before (if watched) and is in it. What waits for the answer
 * (`await`, without waiting for anything else in between) runs before the next event is reported,
 * so it may count or read what the events left. Once the connection has ended, what is sent is
 * lost and questions reject with a `HostError`, as they do when no answer comes in time.
 */
export interface SessionProcess {
  /** How things were at the connection. After `start`, or soon after it, events bring everything since. */
  readonly facts: HostFacts;
  /** Takes the events. They and the answers wait until this is called; to be called once. */
  listen(events: HostEvents): void;
  /** Input for the program; a string is written as UTF-8. */
  input(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** The colours for the program's colour queries; to be set again after `connect`. */
  setTheme(theme: TerminalTheme): void;
  /** Leaves a note (any JSON) for the Mindal that connects next, in place of the last one; false: too long, not kept. */
  setNote(note: unknown): boolean;
  /** Whether output is reported. It is after `start`; `facts.watching` tells. */
  watch(on: boolean): void;
  /** Shows Mindal's own text as if the program had printed it, also after its end. */
  print(text: string): void;
  /** What the window gets: `watch(true)` before it, and the output after it goes on where it ends. */
  screen(): Promise<HostScreen>;
  /** What `history/<session id>.snap` holds. Until the next `onDirty` that is up to date. */
  history(): Promise<string>;
  readText(lines?: number): Promise<string>;
  /** Resolves when everything that the program printed until now was reported. */
  sync(): Promise<void>;
  /**
   * Signals the program and everything it started, as `ProcessTree.signal` says, also when this
   * process is gone. Windows knows no signals: its programs are told to end, and ended after
   * 2 seconds, whatever the signal; `onExit` follows.
   */
  kill(signal?: NodeJS.Signals): Promise<void>;
  /** The program in the terminal's foreground, as `ProcessTree.foreground` says; undefined on Windows, which cannot tell. */
  foreground(options?: { cached?: boolean }): Promise<string | null | undefined>;
  /**
   * Ends the process, with its program's terminal if that still runs (jobs that ignore a hangup
   * stay: `kill` them before). Resolves when it is gone; one that does not react is killed.
   */
  end(): Promise<void>;
  /** Disconnects and leaves it running. Resolves when it has got everything that was sent. */
  leave(): Promise<void>;
}

/** The process of a session that is there, or may be, but cannot be used. */
export interface UnreachableSession {
  id: string;
  process: null;
  /** Why, for the user: "its process does not answer". */
  reason: string;
  /** Ends it with everything it started. Rejects when it is not certain which process that is. */
  kill(): Promise<void>;
}

export type FoundSession = { id: string; process: SessionProcess } | UnreachableSession;

export interface SessionBackend {
  /**
   * Starts the process of a session. Rejects when there is none afterwards: it could not be
   * started, or the session has one already. A program that cannot be started is no such error:
   * the process is there and says why (`facts.failed`).
   */
  start(start: SessionStart): Promise<SessionProcess>;
  /** The sessions for which an earlier Mindal may have left a process: `connect` tells. */
  find(): Promise<string[]>;
  /**
   * The process of a session: one that an earlier Mindal left, or this one whose connection was
   * lost (`onClosed`). Null when it is certainly gone; what it left is removed then. One that does
   * not answer takes 5 seconds.
   */
  connect(id: string): Promise<FoundSession | null>;
  /** Forgets what `foreground({ cached: true })` reuses. */
  clearForegroundCache(): void;
}

// ---------------------------------------------------------------------------------------------
// mindal-host

/** How long a host may take until it listens: a virus scanner may look at it first. */
const START_TIMEOUT_MS = 30_000;
/** How long a host may take to end; on Windows its program gets 2 seconds of it. */
const END_TIMEOUT_MS = 10_000;
/** How long the programs of a host that is killed have to end by themselves. */
const KILL_GRACE_MS = 2_000;
const RETRY_MS = 50;

const windows = process.platform === 'win32';
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Starts `mindal-host` so that it outlives this process, and returns the content of its file once
 * it listens. When it cannot, the error holds the reason that it gave.
 */
export async function spawnHost(program: string, dataDir: string, id: string, request: HostRequest, env: Record<string, string>): Promise<HostFile> {
  const cannot = (error: Error): Error => new Error(`mindal-host cannot be started: ${error.message}`);
  let child: ChildProcessWithoutNullStreams;
  try {
    // It gets no file of this process but the three pipes, which it closes when it listens.
    child = spawn(program, [dataDir, id], { detached: true, windowsHide: true, stdio: 'pipe', env });
  } catch (error) {
    throw cannot(error as Error);
  }
  child.unref();
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
  child.stderr.setEncoding('utf8').on('data', (text: string) => (errors += text));
  // It may end before it has read everything.
  child.stdin.on('error', () => {});
  child.stdin.end(encodeJson(request));
  return new Promise<HostFile>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('mindal-host did not start in time'));
    }, START_TIMEOUT_MS);
    const settle = (then: () => void) => {
      clearTimeout(timer);
      then();
    };
    child.stdout.on('end', () => {
      const file = parseHostFile(output);
      // Without one it ends: `close` tells.
      if (file) settle(() => resolve(file));
    });
    child.on('error', (error) => settle(() => reject(cannot(error))));
    child.on('close', (code, signal) => settle(() => reject(new Error(errors.trim().replace(/^mindal-host: /, '') || `mindal-host ended (${signal ?? code})`))));
  });
}

/** Ends a host that does not react, with everything it started, and removes its files. */
async function killHost(dataDir: string, id: string, file: HostFile): Promise<void> {
  if (windows) {
    // Its console closes with it, and the programs in there end.
    try {
      process.kill(file.pid);
    } catch {
      // Gone meanwhile, or it cannot be ended: that shows below.
    }
  } else {
    // The host itself ignores the first signal.
    const tree = new ProcessTree(file.pid);
    await tree.signal('SIGHUP');
    await wait(KILL_GRACE_MS);
    await tree.signal('SIGKILL');
  }
  for (const end = Date.now() + END_TIMEOUT_MS; processExists(file.pid); await wait(RETRY_MS)) {
    if (Date.now() > end) throw new Error(`Process ${file.pid} of session ${id} does not end`);
  }
  await removeHostFiles(dataDir, id, file);
}

class HostProcess extends HostClient implements SessionProcess {
  private tree: ProcessTree | null = null;
  private ending: Promise<void> | null = null;

  constructor(
    file: HostFile,
    private readonly id: string,
    private readonly backend: HostBackend,
  ) {
    super(file, backend.options.answerTimeoutMs);
  }

  override async connect(timeoutMs?: number): Promise<void> {
    await super.connect(timeoutMs);
    const { programPid, exit } = this.facts;
    // After its end the PID may belong to another process.
    if (programPid !== null && exit === null) this.tree = new ProcessTree(programPid);
  }

  protected override programEnded(exit: HostExit): void {
    this.tree?.markExited();
    super.programEnded(exit);
  }

  async kill(signal: NodeJS.Signals = 'SIGHUP'): Promise<void> {
    if (windows) this.send(TO.HANGUP);
    else await this.tree?.signal(signal);
  }

  async foreground(options: { cached?: boolean } = {}): Promise<string | null | undefined> {
    if (windows) return undefined;
    return this.tree ? this.tree.foreground(options) : null;
  }

  end(): Promise<void> {
    return (this.ending ??= this.endNow());
  }

  private async endNow(): Promise<void> {
    const { dataDir, endTimeoutMs = END_TIMEOUT_MS } = this.backend.options;
    this.ignore();
    this.send(TO.END);
    if (!(await this.whenClosed(endTimeoutMs))) {
      // The connection is still open, so this is its process.
      await killHost(dataDir, this.id, this.file);
      return this.disconnect();
    }
    // The connection may have ended before, and the host lives on: its file is still there.
    const file = await readHostFile(dataDir, this.id);
    if (file === null || file === 'unreadable' || file.token !== this.file.token) return;
    const found = await this.backend.connect(this.id);
    await (found?.process ? found.process.end() : found?.kill());
  }
}

export interface HostBackendOptions {
  /** The data folder, as an absolute path. */
  dataDir: string;
  /** The `mindal-host` that came with this Mindal; its copy in the data folder runs. */
  program: string;
  /** More variables for the hosts themselves (tests); their programs do not get them. */
  env?: Record<string, string>;
  /** Tests shorten these times. */
  connectTimeoutMs?: number;
  answerTimeoutMs?: number;
  endTimeoutMs?: number;
}

/** Runs each session in a `mindal-host`. */
export class HostBackend implements SessionBackend {
  private copy: Promise<string> | null = null;

  constructor(readonly options: HostBackendOptions) {}

  /** The copy of `mindal-host` that runs. It is made once: the original may be replaced meanwhile. */
  private async program(): Promise<string> {
    const { program, dataDir } = this.options;
    if (this.copy && !(await this.copy.then(exists, () => false))) this.copy = null;
    return (this.copy ??= copyHostProgram(program, dataDir));
  }

  async start(start: SessionStart): Promise<SessionProcess> {
    const { id } = start;
    const { dataDir, env, connectTimeoutMs } = this.options;
    const program = await this.program();
    // What an earlier one left is removed; one that is there must not lose its file to another.
    const present = await this.connect(id);
    if (present) {
      await present.process?.leave();
      throw new Error(present.process ? `Session ${id} has a process already` : `Session ${id} has a process already: ${present.reason}`);
    }
    const request: HostRequest = {
      program: start.program,
      args: start.args ?? [],
      cwd: start.cwd ?? dataDir,
      env: start.env ?? {},
      cols: start.cols,
      rows: start.rows,
      text: start.text ?? '',
      theme: hostTheme(start.theme ?? DARK_THEME),
      note: start.note ?? null,
      runId: start.runId ?? null,
      nonce: start.nonce ?? null,
    };
    const file = await spawnHost(program, dataDir, id, request, { ...sanitizeEnv(process.env), ...env });
    const host = new HostProcess(file, id, this);
    try {
      await host.connect(connectTimeoutMs);
    } catch (error) {
      await killHost(dataDir, id, file).catch((failure: unknown) => console.error(`HostBackend: ending the process of ${id} failed:`, failure));
      throw error;
    }
    return host;
  }

  async find(): Promise<string[]> {
    const { dataDir } = this.options;
    try {
      await removeUnfinishedHostFiles(dataDir);
      await removeUnusedHostPrograms(dataDir, await this.program());
    } catch (error) {
      // The hosts that are there do not need the program.
      console.error('HostBackend: preparing mindal-host failed:', error);
    }
    return hostedSessions(dataDir);
  }

  async connect(id: string): Promise<FoundSession | null> {
    const found = await this.look(id);
    if (found === null) return null;
    if (found instanceof HostProcess) return { id, process: found };
    return { id, process: null, reason: found.reason, kill: () => this.killUnreachable(id) };
  }

  /** The host of a session, connected; or why it cannot be used, and its file if that can be read. */
  private async look(id: string): Promise<HostProcess | { reason: string; file: HostFile | null; isThere: boolean } | null> {
    const { dataDir, connectTimeoutMs = CONNECT_TIMEOUT_MS } = this.options;
    for (const end = Date.now() + connectTimeoutMs; ; await wait(RETRY_MS)) {
      // It may have changed since the last try.
      const file = await readHostFile(dataDir, id);
      if (file === null) return null;
      if (file === 'unreadable') return { reason: 'the file of its process cannot be read', file: null, isThere: false };
      const host = new HostProcess(file, id, this);
      try {
        await host.connect(Math.max(RETRY_MS, end - Date.now()));
        return host;
      } catch (error) {
        if (!(error instanceof HostError)) throw error;
        if (error.kind !== 'unreachable') return { reason: error.message, file, isThere: true };
        if (await isHostGone(file, id, error.code)) {
          await removeHostFiles(dataDir, id, file).catch((failure: unknown) => console.error(`HostBackend: removing the files of ${id} failed:`, failure));
          return null;
        }
        // It may just be starting or ending.
        if (Date.now() >= end) return { reason: error.message, file, isThere: false };
      }
    }
  }

  private async killUnreachable(id: string): Promise<void> {
    // It may answer by now, or be gone.
    const found = await this.look(id);
    if (found === null) return;
    if (found instanceof HostProcess) return found.end();
    // The PID in the file alone proves nothing: somebody has to be at its socket, or the process
    // table has to show that it is a host.
    if (!found.file || !(found.isThere || (await isHostProcess(found.file, id)))) throw new Error(`Cannot tell which process holds session ${id}`);
    await killHost(this.options.dataDir, id, found.file);
  }

  clearForegroundCache(): void {
    clearForegroundCache();
  }
}
