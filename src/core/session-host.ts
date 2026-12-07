// Per session: a PTY plus a headless terminal that receives every chunk of output.
// The PTY is always drained, whether or not the window shows the session. The headless terminal
// backs `session read`, snapshots for the window and history, and OSC 0/2 (title) and OSC 7 (cwd).
// The SessionHost never changes the Model itself: it reports through `SessionHostEvents`.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import * as headlessModule from '@xterm/headless';
import * as serializeModule from '@xterm/addon-serialize';
import type { ISerializeOptions } from '@xterm/addon-serialize';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import type { Session, SessionId } from './protocol';
import type { Env, PtyBackend, PtyProcess } from './pty-backend';
import { execPlan, type ShellSpec } from './shell';
import { sessionEnv } from './shell-env';

// Both packages are CommonJS bundles: under plain Node ESM (vitest) only `default` is present.
type HeadlessExports = typeof import('@xterm/headless');
type SerializeExports = typeof import('@xterm/addon-serialize');
const { Terminal } = ((headlessModule as { default?: HeadlessExports }).default ?? headlessModule) as HeadlessExports;
const { SerializeAddon } = ((serializeModule as { default?: SerializeExports }).default ?? serializeModule) as SerializeExports;

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
export const SCROLLBACK = 10_000;

/** What the SessionHost reports back (the core forwards it to the Model). */
export interface SessionHostEvents {
  /** OSC 7, or the home folder a session started in because its cwd was missing. */
  onCwd?(id: SessionId, cwd: string): void;
  /** OSC 0 / OSC 2. */
  onTitle?(id: SessionId, title: string): void;
  onExit?(id: SessionId, exitCode: number): void;
}

export interface SessionHostOptions {
  backend: PtyBackend;
  /** The shell for shell sessions (the default shell or the test override). */
  shell: ShellSpec;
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
  platform?: NodeJS.Platform;
  events?: SessionHostEvents;
}

/** The fields of a Session the host needs to start it. */
export type SessionSpec = Pick<Session, 'id' | 'workspace' | 'cwd' | 'mode' | 'exec'>;

export type OutputListener = (data: string) => void;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The path of an OSC 7 `file://host/path` URL, or null. */
export function parseOsc7(data: string, platform: NodeJS.Platform = process.platform): string | null {
  const match = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
  if (!match) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  // Windows: `file:///C:/Users/x` → `C:/Users/x`.
  if (platform === 'win32' && /^\/[A-Za-z]:/.test(path)) path = path.slice(1);
  return path;
}

/** One session: PTY + headless terminal. */
export class HostedSession {
  readonly id: SessionId;
  readonly terminal: HeadlessTerminal;
  private readonly serializer: InstanceType<typeof SerializeAddon>;
  private readonly listeners = new Set<OutputListener>();
  private pty: PtyProcess | null = null;
  private _state: 'starting' | 'running' | 'exited' = 'starting';
  private _exitCode: number | null = null;
  private killRequested = false;
  private disposed = false;
  private killTimer: NodeJS.Timeout | null = null;
  /** The process a kill was sent to; still escalated to SIGKILL after it exits (jobs left behind). */
  private killTarget: PtyProcess | null = null;
  private readonly exitWaiters: Array<() => void> = [];

  constructor(
    spec: SessionSpec,
    private readonly host: SessionHost,
    cols: number,
    rows: number,
  ) {
    this.id = spec.id;
    this.terminal = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.terminal.loadAddon(this.serializer);
    // A closed session still parses output during the kill grace period: report nothing then.
    this.terminal.onTitleChange((title) => {
      if (!this.killRequested) host.report('onTitle', this.id, title);
    });
    this.terminal.parser.registerOscHandler(7, (data) => {
      const cwd = parseOsc7(data, host.platform);
      if (cwd && !this.killRequested) host.report('onCwd', this.id, cwd);
      return true;
    });
  }

  get state(): 'starting' | 'running' | 'exited' {
    return this._state;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  get pid(): number | null {
    return this.pty?.pid ?? null;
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
  attach(pty: PtyProcess, mapExit: (exitCode: number) => number = (code) => code): void {
    this.pty = pty;
    this._state = 'running';
    pty.onData((data) => this.emit(data));
    pty.onExit((exit) => this.finish(mapExit(exit.signal ? 128 + exit.signal : exit.exitCode)));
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
    this.emit(`\r\n[Session exited (code ${exitCode})]\r\n`);
    for (const resolve of this.exitWaiters.splice(0)) resolve();
    if (!this.killRequested) this.host.report('onExit', this.id, exitCode);
  }

  /** The process never started because the session was closed first: exited, nothing reported. */
  abort(): void {
    if (this._state === 'exited') return;
    this._state = 'exited';
    for (const resolve of this.exitWaiters.splice(0)) resolve();
  }

  /** Raw input to the program (user keystrokes); ignored unless the process is running. */
  input(data: string): void {
    if (this._state === 'running' && this.pty) this.pty.write(data);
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
   * Kills the process tree: SIGHUP, then SIGKILL after the grace period, even when the process
   * itself has exited by then (jobs that ignore SIGHUP are left behind). A session whose process
   * has not been spawned yet never starts.
   */
  kill(): void {
    this.killRequested = true;
    if (this._state === 'exited' || !this.pty || this.killTarget) return;
    const target = this.pty;
    this.killTarget = target;
    target.kill('SIGHUP');
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      target.kill('SIGKILL');
    }, this.host.killGraceMs);
  }

  get killed(): boolean {
    return this.killRequested;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.terminal.dispose();
  }
}

/** Starts and tracks the sessions' processes and headless terminals. */
export class SessionHost {
  readonly events: SessionHostEvents;
  readonly platform: NodeJS.Platform;
  readonly killGraceMs: number;
  private readonly sessions = new Map<SessionId, HostedSession>();
  private readonly home: string;

  constructor(private readonly options: SessionHostOptions) {
    this.events = options.events ?? {};
    this.platform = options.platform ?? process.platform;
    this.killGraceMs = options.killGraceMs ?? 2000;
    this.home = options.home ?? homedir();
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

  /**
   * Starts a session: a shell (the configured shell with the process environment) or an exec
   * command (with the captured login environment). A missing cwd falls back to the home folder
   * with a notice.
   */
  start(spec: SessionSpec): HostedSession {
    if (this.sessions.has(spec.id)) throw new Error(`Session ${spec.id} is already started`);
    const session = new HostedSession(spec, this, this.options.cols ?? DEFAULT_COLS, this.options.rows ?? DEFAULT_ROWS);
    this.sessions.set(spec.id, session);

    let cwd = spec.cwd;
    if (!isDirectory(cwd)) {
      session.notice(`Folder ${cwd} no longer exists; started in ${this.home}.\r\n`);
      cwd = this.home;
      this.report('onCwd', spec.id, cwd);
    }

    if (spec.mode === 'exec' && spec.exec !== null) {
      const command = spec.exec;
      void Promise.resolve(this.options.loginEnv)
        .catch(() => process.env)
        .then((base) => this.spawn(session, spec, cwd, base, command))
        .catch((error: unknown) => console.error(`SessionHost: starting ${spec.id} failed:`, error));
    } else {
      this.spawn(session, spec, cwd, this.options.shellEnv ?? process.env, null);
    }
    return session;
  }

  private spawn(session: HostedSession, spec: SessionSpec, cwd: string, base: Record<string, string | undefined>, command: string | null): void {
    if (session.killed || this.sessions.get(spec.id) !== session) {
      session.abort();
      return;
    }
    const env = sessionEnv({
      base,
      sessionId: spec.id,
      workspaceId: spec.workspace,
      socket: this.options.socket,
      binDir: this.options.binDir,
      platform: this.platform,
    });
    const plan = command === null ? null : execPlan(command, this.platform, env);
    const file = plan ? plan.file : this.options.shell.file;
    const args = plan ? plan.args : this.options.shell.args;
    let pty: PtyProcess;
    try {
      pty = this.options.backend.spawn({ file, args, cwd, env, cols: session.cols, rows: session.rows });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      session.notice(`mindal: failed to start ${command ?? file}: ${message}\r\n`);
      session.finish(1);
      return;
    }
    if (plan && this.platform === 'win32') {
      // cmd.exe reports a missing program with 9009: report it like the POSIX shells do (127).
      session.attach(pty, (code) => {
        if (code !== 9009) return code;
        if (plan.program) session.notice(`mindal: command not found: ${plan.program}\r\n`);
        return 127;
      });
    } else {
      session.attach(pty);
    }
  }

  /** Kills a session's process tree and forgets it; its exit is not reported. */
  close(id: SessionId): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.kill();
    void session.whenExited().then(() => session.dispose());
  }

  /** Kills every session (shutdown); resolves when all have exited or after the grace period. */
  async dispose(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of all) session.kill();
    await Promise.race([
      Promise.all(all.map((s) => s.whenExited())),
      new Promise((resolve) => setTimeout(resolve, this.killGraceMs + 500).unref()),
    ]);
    for (const session of all) session.dispose();
  }
}
