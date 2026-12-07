// PtyBackend interface and NodePtyBackend, the only module that imports node-pty.
// The SessionHost talks to PTYs only through this interface, so tests can swap in a fake.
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
   * Sends a signal to the process tree: on macOS/Linux to the PTY's process group (the shell and
   * its foreground job), falling back to the process alone; on Windows the process is killed and
   * the signal is ignored.
   */
  kill(signal?: NodeJS.Signals): void;
}

export interface PtyBackend {
  /** Starts a process in a new PTY; throws when the PTY cannot be created. */
  spawn(options: PtySpawnOptions): PtyProcess;
}

const isWindows = process.platform === 'win32';

class NodePtyProcess implements PtyProcess {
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

  kill(signal: NodeJS.Signals = 'SIGHUP'): void {
    if (isWindows) {
      this.pty.kill();
      return;
    }
    try {
      // node-pty starts the child as a session leader, so its PID is also its process group.
      process.kill(-this.pty.pid, signal);
    } catch {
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
    });
    return new NodePtyProcess(child);
  }
}
