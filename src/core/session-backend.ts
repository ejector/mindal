// How a session's program runs apart from Mindal: `SessionBackend` starts and finds the processes
// that hold a session, `SessionProcess` is one of them. The real ones (`HostBackend`) are
// `mindal-host` processes; tests have a fake (`tests/fake-backend.ts`).
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyHostProgram,
  exists,
  hostedSessions,
  hostFileTime,
  hostProgramsOfShims,
  hostRun,
  isHostGone,
  isHostProcess,
  processExists,
  readHostFile,
  removeHostFiles,
  removeUnfinishedHostFiles,
  removeUnusedHostPrograms,
  runOfToken,
} from './host-files';
import { CONNECT_TIMEOUT_MS, HostClient, HostError, type HostEvents, type HostScreen } from './host-client';
import { encodeJson, hostTheme, parseHostFile, TO, type HostExit, type HostFacts, type HostFile, type HostRequest } from './host-protocol';
import { clearForegroundCache, ProcessTree } from './process-tree';
import { readExecProgram, readJob, readWindowsJob } from './shell-jobs';
import { sanitizeEnv } from './shell-env';
import { DARK_THEME, type TerminalTheme } from './terminal-theme';

export { HostError, type HostEvents as SessionProcessEvents, type HostScreen as SessionScreen } from './host-client';
export type { HostExit as ProgramExit, HostFacts as SessionFacts, HostModes as InputModes, HostNow as SessionNow, HostOsc as Osc } from './host-protocol';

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
   * process or the connection to it is gone. Never anybody else: what the process table does not
   * show to be the session's gets no signal. When the table cannot be read, this process, if it is
   * still connected, closes the program's terminal instead, whatever the signal, and for SIGKILL it
   * first kills what is certainly its program's: the program with its process group, and the group in
   * the foreground of the terminal; jobs in other groups stay. Windows knows no signals: there this process tells its programs to end, and ends them after 2 seconds, whatever
   * the signal; `onExit` follows. Without the connection nothing happens there; the programs end
   * with this process.
   */
  kill(signal?: NodeJS.Signals): Promise<void>;
  /** The program in the terminal's foreground, as `ProcessTree.foreground` says; undefined on Windows, which cannot tell. */
  foreground(options?: { cached?: boolean }): Promise<string | null | undefined>;
  /**
   * The program that would be lost with this one, a shell: in the foreground, in the background or
   * stopped (`shell-jobs.ts`); null: none, undefined when nobody can tell. The host is not asked, so
   * it need not answer. `shell`: the shell's file, if it is known. `isExec`: it is the shell of an
   * exec session (`execPlan`), which runs one command line: the program that this runs now, null
   * when only the shell itself works.
   */
  job(shell: string | null, isExec?: boolean): Promise<string | null | undefined>;
  /**
   * Ends the process, with its program's terminal if that still runs (jobs that ignore a hangup
   * stay: `kill` them before). Resolves when it is gone; one that does not react is killed.
   * Rejects when it does not end even so; it may be called again then. `hurried`: once it resolves,
   * somebody waits for this (Mindal quits), and one that does not react is killed after 3 seconds.
   */
  end(hurried?: Promise<unknown>): Promise<void>;
  /**
   * Disconnects and leaves it running. Resolves when it has got everything that was sent. A question
   * that is not answered yet may be rejected: wait for the answer before.
   */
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
   * started, or the session has one already, or is getting one; the connection to that one stays as
   * it is. A program that cannot be started is no such error: the process is there and says why
   * (`facts.failed`).
   */
  start(start: SessionStart): Promise<SessionProcess>;
  /**
   * The sessions for which an earlier Mindal may have left a process: `connect` tells. An empty
   * list means that nothing was left. Rejects, with a message for the user, when that cannot be
   * told because the folder with their files cannot be read: programs may be running then, and
   * their sessions must not be taken for ended. `connect` and `start` still answer for a session
   * whose ID is known, and it may be tried again.
   */
  find(): Promise<string[]>;
  /**
   * The process of a session: one that an earlier Mindal left, or this one whose connection was
   * lost (`onClosed`). Null when it is certainly gone; what it left is removed then. One that does
   * not answer takes 5 seconds.
   */
  connect(id: string): Promise<FoundSession | null>;
  /**
   * What tells the process of a session from every other one, a later one of the same session too,
   * also after a restart of Mindal. The process need not answer, nor be there already while it is
   * being started. Null when there is certainly none,
   * undefined when it cannot be told now. The answer comes at once: who closes a session saves it with the close.
   */
  runOf(id: string): string | null | undefined;
  /** Forgets what `foreground({ cached: true })` reuses. */
  clearForegroundCache(): void;
}

// ---------------------------------------------------------------------------------------------
// mindal-host

/** How long a host may take until it listens: a virus scanner may look at it first. */
const START_TIMEOUT_MS = 30_000;
/** How long a host may take to end; on Windows its program gets 2 seconds of it. */
const END_TIMEOUT_MS = 10_000;
/** How long it still has once somebody waits for it. */
const HURRIED_END_TIMEOUT_MS = 3_000;
/** How long the programs of a host that is killed have to end by themselves. */
const KILL_GRACE_MS = 2_000;
const RETRY_MS = 50;

const windows = process.platform === 'win32';
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Starts `mindal-host` so that it outlives this process, and returns the content of its file once
 * it listens. When it cannot, the error holds the reason that it gave.
 */
export async function spawnHost(
  program: string,
  dataDir: string,
  id: string,
  request: HostRequest,
  env: Record<string, string>,
  timeoutMs = START_TIMEOUT_MS,
): Promise<HostFile> {
  const cannot = (error: Error): Error => new Error(`mindal-host cannot be started: ${error.message}`);
  const start = () => {
    try {
      // It gets no file of this process but the three pipes, which it closes when it listens.
      return spawn(program, [dataDir, id], { detached: true, windowsHide: true, stdio: 'pipe', env });
    } catch (error) {
      throw cannot(error as Error);
    }
  };
  const child = start();
  return new Promise<HostFile>((resolve, reject) => {
    let output = '';
    let errors = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('mindal-host did not start in time'));
    }, timeoutMs);
    const settle = (then: () => void) => {
      clearTimeout(timer);
      then();
    };
    // Before anything else is done with it: an `error` that nobody takes ends Mindal.
    child.on('error', (error) => settle(() => reject(cannot(error))));
    // Without a free file descriptor there are no pipes, whatever the type says; `error` follows.
    if (!(child.stdin as unknown)) return;
    child.unref();
    child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (errors += text));
    // It may end before it has read everything.
    child.stdin.on('error', () => {});
    child.stdin.end(encodeJson(request));
    child.stdout.on('end', () => {
      const file = parseHostFile(output);
      // Without one it ends: `close` tells.
      if (file) settle(() => resolve(file));
    });
    child.on('close', (code, signal) => settle(() => reject(new Error(errors.trim().replace(/^mindal-host: /, '') || `mindal-host ended (${signal ?? code})`))));
  });
}

/** Ends a process of Windows that was there at a time, and no later one with its PID; whether it is gone. */
function endWindowsProcess(program: string, pid: number, thereAt: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(program, ['--end', String(pid), String(Math.ceil(thereAt))], { timeout: END_TIMEOUT_MS, windowsHide: true }, (error) => resolve(!error));
  });
}

/**
 * Ends a host that does not react, with everything it started (`isHurried`: which had its time
 * already), and removes its files. It may have ended just now, and another process have its PID:
 * `thereAt` is a time (ms since 1970) at which the PID was certainly the host's. Rejects, and ends
 * nothing, when that does not prove which process it is.
 */
async function killHost(backend: HostBackend, id: string, file: HostFile, thereAt: number, isHurried = false): Promise<void> {
  const { dataDir, endTimeoutMs: timeoutMs = END_TIMEOUT_MS } = backend.options;
  if (windows) {
    // Its console closes with it, and the programs in there end.
    if (!(await endWindowsProcess(await backend.program(), file.pid, thereAt)) && processExists(file.pid)) throw cannotTell(id);
  } else {
    // The host itself ignores the first signal.
    const tree = new ProcessTree(file.pid, { thereAt });
    for (const signal of isHurried ? (['SIGKILL'] as const) : (['SIGHUP', 'SIGKILL'] as const)) {
      const isRead = await tree.signal(signal);
      if (!(isRead && tree.isKnown) && processExists(file.pid)) throw cannotTell(id);
      if (signal === 'SIGHUP') await wait(KILL_GRACE_MS);
    }
  }
  for (const end = Date.now() + timeoutMs; processExists(file.pid); await wait(RETRY_MS)) {
    if (Date.now() > end) throw new Error(`Process ${file.pid} of session ${id} does not end`);
  }
  await removeHostFiles(dataDir, id, file);
}

const cannotTell = (id: string): Error => new Error(`Cannot tell which process holds session ${id}`);

class HostProcess extends HostClient implements SessionProcess {
  private tree: ProcessTree | null = null;
  /** When it answered (ms since 1970). */
  private thereAt = 0;
  private ending: Promise<void> | null = null;
  /** The program has ended. */
  private hasEnded = false;

  constructor(
    file: HostFile,
    private readonly id: string,
    private readonly backend: HostBackend,
  ) {
    super(file, backend.options.answerTimeoutMs);
  }

  override async connect(timeoutMs?: number): Promise<void> {
    await super.connect(timeoutMs);
    this.thereAt = Date.now();
    this.backend.connections.set(this.id, this);
    const { pid, programPid, exit } = this.facts;
    // After its end the PID may belong to another process; the end may also not be told yet, or
    // never, when the host dies. The host is the program's parent.
    this.hasEnded = exit !== null;
    if (!windows && programPid !== null && exit === null) this.tree = new ProcessTree(programPid, { parent: pid });
  }

  protected override connectionEnded(): void {
    const { connections } = this.backend;
    if (connections.get(this.id) === this) connections.delete(this.id);
  }

  protected override programEnded(exit: HostExit): void {
    this.hasEnded = true;
    this.tree?.markExited();
    super.programEnded(exit);
  }

  async kill(signal: NodeJS.Signals = 'SIGHUP'): Promise<void> {
    // The host knows its program without a process table. One of an earlier build only hangs up.
    if (windows) this.send(TO.HANGUP);
    else if (this.tree && !(await this.tree.signal(signal))) this.send(TO.HANGUP, { kill: signal === 'SIGKILL' });
  }

  async foreground(options: { cached?: boolean } = {}): Promise<string | null | undefined> {
    if (windows) return undefined;
    return this.tree ? this.tree.foreground(options) : null;
  }

  async job(shell: string | null, isExec = false): Promise<string | null | undefined> {
    const { programPid } = this.facts;
    if (programPid === null || this.hasEnded) return null;
    const read = async (): Promise<string | null | undefined> => {
      if (windows) return readWindowsJob(await this.backend.program(), programPid, isExec ? 'cmd.exe' : shell);
      return isExec ? readExecProgram(programPid) : readJob(programPid);
    };
    const name = await read();
    // Ended while the table was read: its PID may belong to another process now.
    return this.hasEnded ? null : name;
  }

  end(hurried?: Promise<unknown>): Promise<void> {
    return (this.ending ??= this.endNow(hurried).catch((error: unknown) => {
      this.ending = null;
      throw error;
    }));
  }

  private async endNow(hurried?: Promise<unknown>): Promise<void> {
    const { dataDir, endTimeoutMs = END_TIMEOUT_MS } = this.backend.options;
    this.ignore();
    this.send(TO.END);
    let isHurried = false;
    const inHurry = hurried?.then(() => {
      isHurried = true;
      return this.whenClosed(Math.min(endTimeoutMs, HURRIED_END_TIMEOUT_MS));
    });
    const patient = this.whenClosed(endTimeoutMs);
    if (!(await (inHurry ? Promise.race([patient, inHurry]) : patient))) {
      await killHost(this.backend, this.id, this.file, this.thereAt, isHurried);
      return this.disconnect();
    }
    // The connection may have ended before, and the host lives on: its file is still there.
    const file = await readHostFile(dataDir, this.id);
    if (file === null || file === 'unreadable' || file.token !== this.file.token) return;
    const found = await this.backend.connect(this.id);
    await (found?.process ? found.process.end(hurried) : found?.kill());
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
  startTimeoutMs?: number;
  connectTimeoutMs?: number;
  answerTimeoutMs?: number;
  endTimeoutMs?: number;
}

/** Runs each session in a `mindal-host`. */
export class HostBackend implements SessionBackend {
  private copy: Promise<string> | null = null;
  /**
   * The copies that the shims named before this Mindal wrote its own. They stay until the next
   * start: a shim that is just running may still call one.
   */
  private named: Promise<ReadonlySet<string>> | null = null;
  /** The connections that are there, by session. */
  readonly connections = new Map<string, HostProcess>();
  /** The sessions whose process is being started, with its token: it can be named before it has a file. */
  private readonly starting = new Map<string, string>();

  constructor(readonly options: HostBackendOptions) {}

  /** The copy of `mindal-host` that runs. It is made once: the original may be replaced meanwhile. */
  async program(): Promise<string> {
    const { program, dataDir } = this.options;
    this.named ??= hostProgramsOfShims(dataDir).then((names) => new Set(names));
    // It is awaited where copies are removed.
    await this.named.catch(() => {});
    if (this.copy && !(await this.copy.then(exists, () => false))) this.copy = null;
    return (this.copy ??= copyHostProgram(program, dataDir));
  }

  async start(start: SessionStart): Promise<SessionProcess> {
    const { id } = start;
    // Asking its process would take the connection away from whoever has it. When the process is
    // gone, the end of the connection may not have been noticed yet.
    const present = this.connections.get(id);
    if (this.starting.has(id) || (present?.isOpen && processExists(present.facts.pid))) throw new Error(`Session ${id} has a process already`);
    const token = randomBytes(16).toString('hex');
    this.starting.set(id, token);
    try {
      return await this.startNew(start, token);
    } finally {
      this.starting.delete(id);
    }
  }

  private async startNew(start: SessionStart, token: string): Promise<SessionProcess> {
    const { id } = start;
    const { dataDir, env, startTimeoutMs, connectTimeoutMs } = this.options;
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
      token,
    };
    const file = await spawnHost(program, dataDir, id, request, { ...sanitizeEnv(process.env), ...env }, startTimeoutMs);
    const thereAt = Date.now();
    const host = new HostProcess(file, id, this);
    try {
      await host.connect(connectTimeoutMs);
    } catch (error) {
      // When it is gone already, its PID may be somebody else's.
      const isGone = error instanceof HostError && error.kind === 'unreachable' && (await isHostGone(file, id, error.code));
      const cleanUp = isGone ? removeHostFiles(dataDir, id, file) : killHost(this, id, file, thereAt);
      await cleanUp.catch((failure: unknown) => console.error(`HostBackend: ending the process of ${id} failed:`, failure));
      throw error;
    }
    return host;
  }

  async find(): Promise<string[]> {
    const { dataDir } = this.options;
    const sessions = await hostedSessions(dataDir).catch((error: Error) => {
      throw new Error(`Cannot tell which sessions are still running: ${error.message}`, { cause: error });
    });
    try {
      await removeUnfinishedHostFiles(dataDir);
      await removeUnusedHostPrograms(dataDir, await this.program(), await this.named!);
    } catch (error) {
      // The hosts that are there do not need the program.
      console.error('HostBackend: preparing mindal-host failed:', error);
    }
    return sessions;
  }

  async connect(id: string): Promise<FoundSession | null> {
    const found = await this.look(id);
    if (found === null) return null;
    if (found instanceof HostProcess) return { id, process: found };
    return { id, process: null, reason: found.reason, kill: () => this.killUnreachable(id) };
  }

  runOf(id: string): string | null | undefined {
    const token = this.starting.get(id);
    return token === undefined ? hostRun(this.options.dataDir, id) : runOfToken(token);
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
    if (!found.file || !(found.isThere || (await isHostProcess(found.file, id)))) throw cannotTell(id);
    const thereAt = await hostFileTime(this.options.dataDir, id, found.file);
    if (thereAt === null) throw cannotTell(id);
    await killHost(this, id, found.file, thereAt);
  }

  clearForegroundCache(): void {
    clearForegroundCache();
  }
}

/** The copy of the host program for the `mindal` shims; undefined, with a message, when there is none: reports are not kept then. */
export async function programForShim(backend: HostBackend): Promise<string | undefined> {
  return backend.program().catch((error: unknown) => {
    console.error('Mindal: copying mindal-host into the data folder failed:', error);
    return undefined;
  });
}
