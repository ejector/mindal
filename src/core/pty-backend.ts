// PtyBackend interface and NodePtyBackend, the only module that imports node-pty.
// The SessionHost talks to PTYs only through this interface, so tests can swap in a fake.
import { execFile } from 'node:child_process';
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
   */
  foreground?(): Promise<string | null | undefined>;
}

export interface PtyBackend {
  /** Starts a process in a new PTY; throws when the PTY cannot be created. */
  spawn(options: PtySpawnOptions): PtyProcess;
}

const isWindows = process.platform === 'win32';

/** The `ps` run in flight: kills that start meanwhile share its answer (shutdown kills every session at once). */
let processTableRun: Promise<string | undefined> | null = null;

/**
 * The process table as `pid ppid pgid start` lines (start: the start time, `lstart`), read with
 * `ps` without blocking the event loop; undefined when `ps` fails.
 */
export function readProcessTable(): Promise<string | undefined> {
  processTableRun ??= new Promise<string | undefined>((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
      processTableRun = null;
      resolve(error ? undefined : stdout);
    });
  });
  return processTableRun;
}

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

/** The `ps` run for foreground checks in flight: checks of several sessions share its answer. */
let foregroundTableRun: Promise<string | undefined> | null = null;

/**
 * The process table as `pid pgid tpgid comm` lines (tpgid: the foreground process group of the
 * process's terminal; comm: the program, a path on macOS), read with `ps` without blocking the
 * event loop; undefined when `ps` fails.
 */
export function readForegroundTable(): Promise<string | undefined> {
  foregroundTableRun ??= new Promise<string | undefined>((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,pgid=,tpgid=,comm='], { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
      foregroundTableRun = null;
      resolve(error ? undefined : stdout);
    });
  });
  return foregroundTableRun;
}

export interface ForegroundRow {
  pid: number;
  pgid: number;
  /** The foreground process group of the process's terminal; 0 or -1 without a terminal. */
  tpgid: number;
  /** The program as `ps` prints it (may hold a path and spaces). */
  comm: string;
}

/** The rows of `readForegroundTable`'s output. */
export function parseForegroundTable(psOutput: string): ForegroundRow[] {
  const rows: ForegroundRow[] = [];
  for (const line of psOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(-?\d+)\s+(-?\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), pgid: Number(match[2]), tpgid: Number(match[3]), comm: match[4]!.trim() });
  }
  return rows;
}

/** The program name shown for a `comm`: its basename, without a login shell's leading `-`. */
function programOf(comm: string): string {
  return (comm.split('/').pop() ?? '').replace(/^-/, '');
}

/**
 * The program in the foreground of `shellPid`'s terminal, from the process table: `null` when
 * the shell is not in the table, its terminal has no foreground group (`tpgid <= 0`), or its own
 * group is in the foreground; else the name of the foreground group's leader, or of any process
 * in that group when the leader is gone (`null` when none is left).
 */
export function foregroundOf(rows: ForegroundRow[], shellPid: number): string | null {
  const shell = rows.find((row) => row.pid === shellPid);
  if (!shell || shell.tpgid <= 0 || shell.tpgid === shell.pgid) return null;
  const front = rows.find((row) => row.pid === shell.tpgid) ?? rows.find((row) => row.pgid === shell.tpgid);
  return front ? programOf(front.comm) : null;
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
    pty.onExit(() => {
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

  async foreground(): Promise<string | null | undefined> {
    if (isWindows) return undefined;
    if (this.exited) return null;
    const table = await readForegroundTable();
    if (table === undefined) return undefined;
    // Exited while `ps` ran: its PID may belong to another process now.
    return this.exited ? null : foregroundOf(parseForegroundTable(table), this.pty.pid);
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
}
