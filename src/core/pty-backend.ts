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
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): Disposable;
  onExit(listener: (exit: PtyExit) => void): Disposable;
  /**
   * Sends a signal to the process tree. macOS/Linux: to the process group of the PTY's process and
   * to every process group of its descendants (with job control the foreground and background jobs
   * have their own groups), plus every group signalled by an earlier call, so a later SIGKILL still
   * reaches jobs left behind after the process itself exited. The process table is read
   * asynchronously, so the signals go out when `ps` answers; calls are signalled in order. May
   * return a promise that settles once this call's signals are out.
   * Windows: the process is killed and the signal is ignored.
   */
  kill(signal?: NodeJS.Signals): void | Promise<void>;
}

export interface PtyBackend {
  /** Starts a process in a new PTY; throws when the PTY cannot be created. */
  spawn(options: PtySpawnOptions): PtyProcess;
}

const isWindows = process.platform === 'win32';

/** The `ps` run in flight: kills that start meanwhile share its answer (shutdown kills every session at once). */
let processTableRun: Promise<string | undefined> | null = null;

/**
 * The process table as `pid ppid pgid` lines, read with `ps` without blocking the event loop;
 * undefined when `ps` fails.
 */
export function readProcessTable(): Promise<string | undefined> {
  processTableRun ??= new Promise<string | undefined>((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
      processTableRun = null;
      resolve(error ? undefined : stdout);
    });
  });
  return processTableRun;
}

/** The process groups of the descendants of `root` (by parent PID), from `readProcessTable`'s output. */
export function descendantGroups(root: number, psOutput: string): Set<number> {
  const groups = new Set<number>();
  const children = new Map<number, Array<{ pid: number; pgid: number }>>();
  for (const line of psOutput.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (!pid || ppid === undefined || !pgid || Number.isNaN(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push({ pid, pgid });
    children.set(ppid, list);
  }
  const queue = [root];
  const seen = new Set<number>(queue);
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      groups.add(child.pgid);
      queue.push(child.pid);
    }
  }
  return groups;
}

class NodePtyProcess implements PtyProcess {
  /** Process groups signalled so far (the tree as it was at the first signal and later ones). */
  private readonly groups = new Set<number>();
  /** The last kill call's signalling; the next one waits for it, so SIGKILL never goes before SIGHUP. */
  private killRound: Promise<void> = Promise.resolve();

  constructor(private readonly pty: pty.IPty) {}

  get pid(): number {
    return this.pty.pid;
  }

  write(data: string): void {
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
      this.pty.kill();
      return Promise.resolve();
    }
    this.killRound = this.killRound.then(() => this.signalTree(signal));
    return this.killRound;
  }

  /**
   * Reads the tree before signalling: once the process exits, its jobs are reparented and can no
   * longer be found from its PID.
   */
  private async signalTree(signal: NodeJS.Signals): Promise<void> {
    // node-pty starts the child as a session leader, so its PID is also its process group.
    const own = this.pty.pid;
    const table = await readProcessTable();
    if (table !== undefined) for (const pgid of descendantGroups(own, table)) if (pgid !== own) this.groups.add(pgid);
    try {
      process.kill(-own, signal);
    } catch {
      try {
        this.pty.kill(signal);
      } catch {
        // Already gone.
      }
    }
    for (const pgid of this.groups) {
      try {
        process.kill(-pgid, signal);
      } catch {
        // That group is gone.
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
    });
    return new NodePtyProcess(child);
  }
}
