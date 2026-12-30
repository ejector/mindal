// PtyBackend interface and NodePtyBackend, the only module that imports node-pty.
// The SessionHost talks to PTYs only through this interface, so tests can swap in a fake.
import * as pty from 'node-pty';
import { clearForegroundCache, ProcessTree } from './process-tree';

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

class NodePtyProcess implements PtyProcess {
  /** node-pty starts the program as a session leader. */
  private readonly tree: ProcessTree;
  private exited = false;

  constructor(private readonly pty: pty.IPty) {
    this.tree = new ProcessTree(pty.pid);
    pty.onExit(() => {
      this.exited = true;
      this.tree.markExited();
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
    if (!isWindows) return this.tree.signal(signal).then(() => {});
    // As on macOS/Linux, an exited PTY is not signalled again (the SIGKILL round runs after exit).
    if (this.exited) return Promise.resolve();
    try {
      this.pty.kill();
    } catch {
      // Already gone.
    }
    return Promise.resolve();
  }

  foreground(options: { cached?: boolean } = {}): Promise<string | null | undefined> {
    return isWindows ? Promise.resolve(undefined) : this.tree.foreground(options);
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
    clearForegroundCache();
  }
}
