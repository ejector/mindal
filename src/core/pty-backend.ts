// PtyBackend interface and NodePtyBackend, the only module that imports node-pty.
// The SessionHost talks to PTYs only through this interface, so tests can swap in a fake.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import * as pty from 'node-pty';

export type Env = Record<string, string>;

export interface PtySpawnOptions {
  file: string;
  /** Arguments; a string is a raw command line, used on Windows where quoting matters (`cmd.exe /s /c`). */
  args: string[] | string;
  cwd: string;
  env: Env;
  cols: number;
  rows: number;
  /**
   * The terminal already shows text (a restored session's history, a notice): on Windows ConPTY
   * keeps it and starts at the terminal's cursor (`PSEUDOCONSOLE_INHERIT_CURSOR`, as VS Code does
   * for a terminal with initial text) instead of clearing the screen. ConPTY asks the terminal for
   * the cursor position first, which main's headless terminal answers. Ignored elsewhere.
   */
  inheritCursor?: boolean;
}

export interface PtyExit {
  /** The process's exit code (0 when it was killed by a signal on macOS/Linux). */
  exitCode: number;
  /** The signal number that killed it, if any. */
  signal?: number;
}

export interface Disposable {
  dispose(): void;
}

/** One running PTY. Its output is always read, whether or not anyone listens. */
export interface PtyProcess {
  readonly pid: number;
  /** A string is written as UTF-8; a Buffer as its bytes (binary mouse reports). */
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): Disposable;
  onExit(listener: (exit: PtyExit) => void): Disposable;
  /**
   * Sends a signal to the process tree. macOS/Linux: to the process group of the PTY's process and
   * to every process group of its descendants (with job control the foreground and background jobs
   * have their own groups). Processes seen by an earlier call are remembered, so a later SIGKILL
   * still reaches jobs left behind after the process itself exited; a group is signalled only
   * while the process table still shows one of those processes in it with the same group and start
   * time (a PID or group ID reused after the tree is gone is never hit), except when `ps` fails:
   * then the groups seen so far are signalled unchecked; once the PTY's process has
   * exited, it is no longer signalled itself. The process table is read asynchronously, so the signals go out
   * when `ps` answers; calls are signalled in order. May return a promise that settles once this
   * call's signals are out.
   * Windows: the process is killed and the signal is ignored; nothing is done once it has exited.
   */
  kill(signal?: NodeJS.Signals): void | Promise<void>;
  /**
   * The name of the program in the PTY's foreground other than the process itself (the shell):
   * `null` when the shell is in the foreground (or has exited), `undefined` when this OS cannot
   * tell (Windows: ConPTY has no foreground process group) or the process table cannot be read.
   * `cached`: a process table read up to `FOREGROUND_CACHE_MS` ago (by any session) may be used
   * (background report routing, which runs per status line tick); without it the table is read
   * anew (the close confirmation).
   */
  foreground?(options?: { cached?: boolean }): Promise<string | null | undefined>;
}

export interface PtyBackend {
  /** Starts a process in a new PTY; throws when the PTY cannot be created. */
  spawn(options: PtySpawnOptions): PtyProcess;
  /**
   * Forgets the table `foreground({ cached: true })` reuses (the core calls it on every session's
   * OSC 133 C and D/A: a program started or ended there shows in the next read).
   */
  clearForegroundCache?(): void;
}

const isWindows = process.platform === 'win32';
/** Windows: how long a terminated process may take to be gone, and how often that is checked. */
const TERMINATE_WAIT_MS = 2000;
const TERMINATE_POLL_MS = 20;

/**
 * A reader of the process table with `ps -A -o <columns>`, run without blocking the event loop.
 * Calls made while a run is in flight share its answer, parsed once (shutdown kills every session
 * at once; a close checks the foreground of several sessions); undefined when `ps` fails.
 */
function sharedPsReader<T>(columns: string, parse: (psOutput: string) => T): () => Promise<T | undefined> {
  let run: Promise<T | undefined> | null = null;
  const read = psReader(columns, parse);
  return () =>
    (run ??= read().finally(() => {
      run = null;
    }));
}

/** One run of `ps -A -o <columns>` per call, parsed; undefined when `ps` fails. */
function psReader<T>(columns: string, parse: (psOutput: string) => T): () => Promise<T | undefined> {
  return () =>
    new Promise<T | undefined>((resolve) => {
      execFile('ps', ['-A', '-o', columns], { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
        resolve(error ? undefined : parse(stdout));
      });
    });
}

/** The process table as `pid ppid pgid start` lines (start: the start time, `lstart`); undefined when `ps` fails. */
export const readProcessTable: () => Promise<string | undefined> = sharedPsReader('pid=,ppid=,pgid=,lstart=', (out) => out);

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** The start time as `ps` prints it; with the PID it tells a process from a later one that reused the PID. */
  start: string;
}

/** The rows of `readProcessTable`'s output. */
export function parseProcessTable(psOutput: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of psOutput.split('\n')) {
    const [pidText, ppidText, pgidText, ...start] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    const pgid = Number(pgidText);
    if (!pid || ppidText === undefined || !pgid || Number.isNaN(ppid)) continue;
    rows.push({ pid, ppid, pgid, start: start.join(' ') });
  }
  return rows;
}

/** Visits the descendants of `roots` (by parent PID), each once. */
function forEachDescendant(roots: number[], rows: ProcessRow[], visit: (row: ProcessRow) => void): void {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = children.get(row.ppid) ?? [];
    list.push(row);
    children.set(row.ppid, list);
  }
  const queue = [...roots];
  const seen = new Set<number>(queue);
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      visit(child);
      queue.push(child.pid);
    }
  }
}

/** A process seen in a tree: its group, and its start time once a process table showed it. */
export interface TreeMember {
  pgid: number;
  start?: string;
}

/**
 * The process groups of a process tree that are still in use. `members` maps the PIDs seen in the
 * tree so far to their groups and start times (the root to its own group, start time not known
 * yet, to start with). A member counts while `rows` still shows its PID with the same group and
 * start time (a member without a start time takes the one shown); the descendants of the members
 * that count are added to `members`. Returns the groups of the members that count: a PID or group
 * ID reused by an unrelated process is never signalled.
 */
export function liveTreeGroups(members: Map<number, TreeMember>, rows: ProcessRow[]): Set<number> {
  const shown = new Map(rows.map((row) => [row.pid, row]));
  const alive: number[] = [];
  for (const [pid, member] of members) {
    const row = shown.get(pid);
    if (!row || row.pgid !== member.pgid || (member.start !== undefined && member.start !== row.start)) continue;
    member.start = row.start;
    alive.push(pid);
  }
  forEachDescendant(alive, rows, (row) => {
    members.set(row.pid, { pgid: row.pgid, start: row.start });
    alive.push(row.pid);
  });
  return new Set(alive.map((pid) => members.get(pid)!.pgid));
}

export interface ForegroundRow {
  pid: number;
  pgid: number;
  /** The foreground process group of the process's terminal; 0 or -1 without a terminal. */
  tpgid: number;
  /**
   * `ps`'s `comm`: on macOS argv[0] or the process title a program set (a path, a name, or a title
   * with arguments such as `npm start`; may hold spaces), on Linux the kernel's 15-character name.
   */
  comm: string;
}

/** The rows of a `ps -A -o pid=,pgid=,tpgid=,comm=` output. */
export function parseForegroundTable(psOutput: string): ForegroundRow[] {
  const rows: ForegroundRow[] = [];
  for (const line of psOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(-?\d+)\s+(-?\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), pgid: Number(match[2]), tpgid: Number(match[3]), comm: match[4]!.trim() });
  }
  return rows;
}

/**
 * The process table as foreground rows (`pid pgid tpgid comm`; tpgid: the foreground process group
 * of the process's terminal); undefined when `ps` fails.
 */
const readForegroundRows = sharedPsReader('pid=,pgid=,tpgid=,comm=', parseForegroundTable);

/** How long `foreground({ cached: true })` reuses a foreground table (from when its read finished). */
export const FOREGROUND_CACHE_MS = 1000;

/**
 * Foreground rows with a short cache, shared by every PTY: a read that finished less than `cacheMs`
 * ago, else a new read (shared with one in flight; `read` itself must not share runs). `clear`
 * forgets the table: a read in flight when it is called does not fill the cache, and the next read
 * starts a new run instead of joining it (an OSC 133 C clears it, so a `claude attach` just
 * started shows). A failed read is not cached.
 */
export function cachedReader<T>(
  read: () => Promise<T | undefined>,
  cacheMs: number,
  now: () => number = Date.now,
): { read(): Promise<T | undefined>; clear(): void } {
  let cached: { value: T; at: number } | null = null;
  let inFlight: Promise<T | undefined> | null = null;
  let generation = 0;
  return {
    read() {
      if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.value);
      if (inFlight) return inFlight;
      const started = generation;
      const promise: Promise<T | undefined> = read()
        .then((value) => {
          if (value !== undefined && started === generation) cached = { value, at: now() };
          return value;
        })
        .finally(() => {
          if (inFlight === promise) inFlight = null;
        });
      inFlight = promise;
      return promise;
    },
    clear() {
      generation++;
      cached = null;
      inFlight = null;
    },
  };
}

const cachedForegroundRows = cachedReader(psReader('pid=,pgid=,tpgid=,comm=', parseForegroundTable), FOREGROUND_CACHE_MS);

/**
 * The program name shown for a `comm`, without a login shell's leading `-`: the basename of the
 * whole `comm` when it is an existing path (`isPath`; a macOS app's path may hold spaces), else of
 * its first word (a process title such as `npm start` or `node ./server/index.js`).
 */
function programOf(comm: string, isPath: (comm: string) => boolean): string {
  const path = comm.startsWith('/') && isPath(comm) ? comm : (comm.split(/\s+/)[0] ?? '');
  return (path.split('/').pop() ?? '').replace(/^-/, '');
}

/**
 * The program in the foreground of `shellPid`'s terminal, from the process table: `null` when
 * the shell is not in the table, its terminal has no foreground group (`tpgid <= 0`), or its own
 * group is in the foreground; else the name of the foreground group's leader, or of any process
 * in that group when the leader is gone (`null` when none is left). `isPath` tells whether an
 * absolute `comm` is an existing path (see `programOf`); by default none is.
 */
export function foregroundOf(rows: ForegroundRow[], shellPid: number, isPath: (comm: string) => boolean = () => false): string | null {
  const shell = rows.find((row) => row.pid === shellPid);
  if (!shell || shell.tpgid <= 0 || shell.tpgid === shell.pgid) return null;
  const front = rows.find((row) => row.pid === shell.tpgid) ?? rows.find((row) => row.pgid === shell.tpgid);
  return front ? programOf(front.comm, isPath) : null;
}

class NodePtyProcess implements PtyProcess {
  /** PID → group and start time of every process seen in the tree (at the first signal and later ones). */
  private readonly members = new Map<number, TreeMember>();
  /** The PTY's process has exited (and was reaped): its PID may belong to another process now. */
  private exited = false;
  /** The last kill call's signalling; the next one waits for it, so SIGKILL never goes before SIGHUP. */
  private killRound: Promise<void> = Promise.resolve();

  constructor(private readonly pty: pty.IPty) {
    // node-pty starts the child as a session leader, so its PID is also its process group.
    this.members.set(pty.pid, { pgid: pty.pid });
    pty.onExit((exit) => {
      // On Windows node-pty also reports an exit a second after `kill()`, without an exit code, when
      // the process may still run.
      if (isWindows && (exit.exitCode as number | undefined) === undefined) return;
      this.exited = true;
      this.members.delete(pty.pid);
    });
  }

  get pid(): number {
    return this.pty.pid;
  }

  write(data: string | Buffer): void {
    this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    this.pty.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)));
  }

  onData(listener: (data: string) => void): Disposable {
    return this.pty.onData(listener);
  }

  onExit(listener: (exit: PtyExit) => void): Disposable {
    return this.pty.onExit((e) => listener(e.signal ? { exitCode: e.exitCode, signal: e.signal } : { exitCode: e.exitCode }));
  }

  kill(signal: NodeJS.Signals = 'SIGHUP'): Promise<void> {
    if (isWindows) {
      // As on macOS/Linux, an exited PTY is not signalled again (the SIGKILL round runs after exit).
      if (this.exited) return Promise.resolve();
      if (signal === 'SIGKILL') return this.terminate();
      try {
        this.pty.kill();
      } catch {
        // Already gone.
      }
      return Promise.resolve();
    }
    this.killRound = this.killRound.then(() => this.signalTree(signal));
    return this.killRound;
  }

  /**
   * Windows: ends a process that outlived `kill()` and waits until it is gone. node-pty waits for it
   * without a limit when the app exits, so a process left running would keep the app from exiting.
   */
  private async terminate(): Promise<void> {
    const pid = this.pty.pid;
    if (!(pid > 0)) return;
    const end = Date.now() + TERMINATE_WAIT_MS;
    try {
      process.kill(pid, 'SIGKILL');
      while (Date.now() < end) {
        process.kill(pid, 0);
        await sleep(TERMINATE_POLL_MS);
      }
    } catch {
      // Gone: node-pty's own thread sees it at the same moment and needs the event loop once more.
      await sleep(TERMINATE_POLL_MS);
    }
  }

  async foreground(options: { cached?: boolean } = {}): Promise<string | null | undefined> {
    if (isWindows) return undefined;
    if (this.exited) return null;
    const rows = await (options.cached === true ? cachedForegroundRows.read() : readForegroundRows());
    if (rows === undefined) return undefined;
    // Exited while `ps` ran: its PID may belong to another process now.
    return this.exited ? null : foregroundOf(rows, this.pty.pid, existsSync);
  }

  /**
   * Reads the tree before signalling: once the process exits, its jobs are reparented and can no
   * longer be found from its PID.
   */
  private async signalTree(signal: NodeJS.Signals): Promise<void> {
    const own = this.pty.pid;
    const table = await readProcessTable();
    const rows = table === undefined ? undefined : parseProcessTable(table);
    // Without a table (`ps` failed) the groups seen so far are signalled.
    const groups = rows === undefined ? new Set([...this.members.values()].map((m) => m.pgid)) : liveTreeGroups(this.members, rows);
    // Not yet in its own group (just spawned, before `setsid`): the process alone gets the signal.
    // Never after it exited: its PID may have been reused.
    const ownShown = !this.exited && (rows === undefined || rows.some((row) => row.pid === own));
    let ownSignalled = false;
    for (const pgid of groups) {
      try {
        process.kill(-pgid, signal);
        if (pgid === own) ownSignalled = true;
      } catch {
        // That group is gone.
      }
    }
    if (!ownSignalled && ownShown) {
      try {
        this.pty.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }
}

export class NodePtyBackend implements PtyBackend {
  spawn(options: PtySpawnOptions): PtyProcess {
    const child = pty.spawn(options.file, options.args, {
      name: 'xterm-256color',
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env,
      ...(options.inheritCursor ? { conptyInheritCursor: true } : {}),
    });
    return new NodePtyProcess(child);
  }

  clearForegroundCache(): void {
    cachedForegroundRows.clear();
  }
}
