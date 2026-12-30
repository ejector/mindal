// The process tree of a session's program on macOS and Linux, read from `ps`: which program is in
// the foreground of its terminal, and signals to everything that it started.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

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

/** Forgets the table that `foreground({ cached: true })` reuses. */
export function clearForegroundCache(): void {
  cachedForegroundRows.clear();
}

/** The program with this PID, the leader of a session of its own, and everything that it started. */
export class ProcessTree {
  /** PID → group and start time of every process seen in the tree (at the first signal and later ones). */
  private readonly members = new Map<number, TreeMember>();
  /** The program has exited (and was reaped): its PID may belong to another process now. */
  private exited = false;
  /** The last signal's round; the next one waits for it, so SIGKILL never goes before SIGHUP. */
  private round: Promise<void> = Promise.resolve();

  constructor(readonly pid: number) {
    // A session leader's PID is also its process group.
    this.members.set(pid, { pgid: pid });
  }

  /** To be called when the program has exited. */
  markExited(): void {
    this.exited = true;
    this.members.delete(this.pid);
  }

  /**
   * Sends a signal to the process group of the program and to every group of its descendants (with
   * job control the foreground and background jobs have their own); resolves once the signals are
   * out. Calls are signalled in order. Processes seen by an earlier call are remembered, so a later
   * SIGKILL still reaches jobs left behind after the program exited. A group is signalled only
   * while the process table shows one of those processes in it with the same group and start time
   * (a PID or group ID reused after the tree is gone is never hit), except when `ps` fails: then
   * the groups seen so far are signalled unchecked.
   */
  signal(signal: NodeJS.Signals): Promise<void> {
    this.round = this.round.then(() => this.signalNow(signal));
    return this.round;
  }

  /**
   * The name of the program in the foreground of the terminal other than the program itself (the
   * shell): `null` when that one is in the foreground or has exited, `undefined` when the process
   * table cannot be read. `cached`: a table read up to `FOREGROUND_CACHE_MS` ago (for any session)
   * may be used; without it the table is read anew.
   */
  async foreground(options: { cached?: boolean } = {}): Promise<string | null | undefined> {
    if (this.exited) return null;
    const rows = await (options.cached === true ? cachedForegroundRows.read() : readForegroundRows());
    if (rows === undefined) return undefined;
    // Exited while `ps` ran: its PID may belong to another process now.
    return this.exited ? null : foregroundOf(rows, this.pid, existsSync);
  }

  /**
   * Reads the tree before signalling: once the process exits, its jobs are reparented and can no
   * longer be found from its PID.
   */
  private async signalNow(signal: NodeJS.Signals): Promise<void> {
    const own = this.pid;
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
        process.kill(own, signal);
      } catch {
        // Already gone.
      }
    }
  }
}
