// A `SessionBackend` without processes: a test says what a session's program does and sees what it
// got. The screen is an xterm.js. Events and answers come in the order that `SessionProcess`
// promises (`tests/integration/session-backend.test.ts` checks both backends for that), but without
// delay: `output` has been reported when it returns. Only right after an answer (`await
// session.sync()`), and before somebody listens, it waits as the real one does: `await output(…)`.
import * as serializeModule from '@xterm/addon-serialize';
import { encodeJson, MAX_NOTE_BYTES } from '../src/core/host-protocol';
import {
  HostError,
  type FoundSession,
  type InputModes,
  type Osc,
  type ProgramExit,
  type SessionBackend,
  type SessionFacts,
  type SessionProcess,
  type SessionProcessEvents,
  type SessionScreen,
  type SessionStart,
} from '../src/core/session-backend';
import { DARK_THEME, type TerminalTheme } from '../src/core/terminal-theme';
import { XtermScreen } from './screen-check';

type SerializeExports = typeof import('@xterm/addon-serialize');
const { SerializeAddon } = ((serializeModule as { default?: SerializeExports }).default ?? serializeModule) as SerializeExports;

/** What may end in an event: the end of an OSC (of `ESC \` the ESC), a mode, a reset. */
const CAUSES = /(?<=\x07|\x1b(?=\\)|\x1b\[\?[\d;]*[hl]|\x1bc)/;

/** The marks that a process keeps when another one comes (`Facts::add` in `host/src/osc.rs`). */
export function keepMark(marks: readonly Osc[], osc: Osc): Osc[] {
  const isMark = (mark: Osc, kind: string): boolean => mark.osc === 133 && mark.data.split(';')[0] === kind;
  const ended = marks.findLastIndex((mark) => isMark(mark, 'C')) + 1;
  return [...(isMark(osc, 'A') ? marks.slice(ended).filter((mark) => isMark(mark, 'D')) : marks), osc];
}

type Foreground = string | null | undefined;

/** Not the PIDs of real processes: a test may end what is left of the processes that it started. */
let lastPid = 2 ** 30;

/** The process of a session, seen from its other side. It stays when Mindal disconnects. */
export class FakeProcess {
  readonly id: string;
  readonly pid = ++lastPid;
  readonly programPid: number | null;
  readonly screen: XtermScreen;
  /** The input that Mindal sent; it is here at once, before what waits. */
  readonly written: Array<string | Uint8Array> = [];
  /** When each input came (ms). */
  readonly writtenAt: number[] = [];
  readonly sizes: Array<[number, number]> = [];
  readonly signals: NodeJS.Signals[] = [];
  readonly printed: string[] = [];
  note: unknown;
  theme: TerminalTheme;
  watched = true;
  /** `end` was called, or the process died. */
  ended = false;
  /** It died without removing its file: `find` names it until somebody looks (`connect`). */
  leftFile = false;
  /** What `foreground` answers, or how. */
  foreground: Foreground | (() => Promise<Foreground>) = null;
  /** What `job` answers while `foreground` is null: a job in the background or a stopped one, or how. */
  background: Foreground | (() => Promise<Foreground>) = null;
  /** The options of each question for it. */
  readonly foregroundAsked: Array<{ cached?: boolean }> = [];
  /** Printed when a signal comes, before the program ends. */
  lastWords = '';
  /** A signal does not end the program. */
  ignoresSignals = false;
  /** It answers no question any more: they reject only when the connection ends. */
  isSilent = false;
  /** `kill` rejects with it. */
  signalError: Error | null = null;
  private readonly serializer = new SerializeAddon();
  private readonly failed: string | null;
  private exited: ProgramExit | null = null;
  private title: Osc | null = null;
  private folder: string | null = null;
  private marks: Osc[] = [];
  private modes: InputModes = { bracketedPaste: false, applicationCursor: false };
  private unsaved = false;
  private lagging = false;
  /** What the output that is being shown reports. */
  private reported: Osc[] = [];
  private connection: Connection | null = null;

  constructor(
    readonly start: SessionStart,
    failed: string | null,
  ) {
    this.id = start.id;
    this.failed = failed;
    this.programPid = start.program === null || failed !== null ? null : ++lastPid;
    this.note = start.note ?? null;
    this.theme = start.theme ?? DARK_THEME;
    this.screen = new XtermScreen(start.cols, start.rows, () => this.theme);
    this.screen.terminal.options.logLevel = 'off';
    this.screen.terminal.loadAddon(this.serializer);
    for (const osc of [0, 2, 7, 133, 633]) {
      this.screen.terminal.parser.registerOscHandler(osc, (data) => {
        this.reported.push({ osc, data });
        return false;
      });
    }
    this.show(start.text ?? '');
    this.unsaved = false;
  }

  get isRunning(): boolean {
    return this.programPid !== null && this.exited === null && !this.ended;
  }

  get isConnected(): boolean {
    return this.connection !== null;
  }

  /** The program prints something. */
  output(data: string): Promise<void> {
    return this.happens(() => {
      if (this.isRunning) this.show(data);
    });
  }

  // What a shell with Mindal's integration prints

  /** A prompt with its mark (OSC 133 A). */
  prompt(): Promise<void> {
    return this.output('\x1b]133;A\x07$ ');
  }

  /** The shell runs a line in a folder: its folder (OSC 7) and prompt, the line and its start. */
  run(line: string, cwd: string): Promise<void> {
    // `/`-separated, each part percent-encoded, a Windows drive after a `/` (`file://host/C:/Users/x`).
    const path = cwd.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
    const folder = `file://host${path.startsWith('/') ? '' : '/'}${path}`;
    return this.output(`\x1b]7;${folder}\x07\x1b]133;A\x07$ \x1b]133;B\x07${this.lineMark(line)}\x1b]133;C\x07`);
  }

  /** The OSC 633 E of a line, with the session's nonce or another one. */
  lineMark(line: string, nonce = this.start.nonce): string {
    return `\x1b]633;E;${line.replace(/\\/g, '\\\\').replace(/;/g, '\\x3b')};${nonce}\x07`;
  }

  /** The line ends and the prompt comes back. */
  endLine(exitCode = 0): Promise<void> {
    return this.output(`\x1b]133;D;${exitCode};${this.start.nonce}\x07\x1b]133;A\x07$ `);
  }

  /** The program ends. */
  exit(code: number, signal: number | null = null): Promise<void> {
    return this.happens(() => {
      if (!this.isRunning) return;
      this.exited = { code, signal };
      this.connection?.report('onExit', this.exited);
    });
  }

  /** Mindal was too slow: output is dropped from here on until it asks for the screen. */
  dropOutput(): Promise<void> {
    return this.happens(() => {
      this.lagging = true;
      this.connection?.report('onResync', null);
    });
  }

  /** The program prints something while Mindal is so slow that nothing of it is reported, only what it came to. */
  outputUnreported(data: string): Promise<void> {
    return this.happens(() => {
      const { connection } = this;
      this.connection = null;
      this.show(data);
      this.connection = connection;
      this.lagging = true;
      const { title, folder, marks, modes } = this;
      connection?.report('onResync', { title, folder, marks: [...marks], modes });
    });
  }

  /** The connection is lost; the process goes on. */
  loseConnection(): Promise<void> {
    return this.happens(() => this.connection?.lose());
  }

  /** The process is killed, and its program with it (also: the computer went down). */
  die(): Promise<void> {
    return this.happens(() => {
      this.ended = this.leftFile = true;
      this.connection?.lose();
    });
  }

  /** The text of the active screen as `readText` gives it. */
  text(): string {
    return this.screen.text();
  }

  /** Does something after what waits before it; resolves when it is done. */
  private happens(action: () => void): Promise<void> {
    return new Promise((resolve) => {
      const act = (): void => {
        action();
        resolve();
      };
      if (this.connection) this.connection.after(act);
      else act();
    });
  }

  private show(data: string): void {
    let text = '';
    const report = (): void => {
      if (text !== '' && this.watched && !this.lagging) this.connection?.report('onOutput', text);
      text = '';
    };
    const core = (this.screen.terminal as unknown as { _core: { writeSync(data: string): void } })._core;
    for (const piece of data.split(CAUSES)) {
      core.writeSync(piece);
      text += piece;
      const { bracketedPasteMode: bracketedPaste, applicationCursorKeysMode: applicationCursor } = this.screen.terminal.modes;
      const isNew = bracketedPaste !== this.modes.bracketedPaste || applicationCursor !== this.modes.applicationCursor;
      if (this.reported.length > 0 || isNew) report();
      for (const osc of this.reported.splice(0)) {
        this.keep(osc);
        this.connection?.report('onOsc', osc);
      }
      if (isNew) {
        this.modes = { bracketedPaste, applicationCursor };
        this.connection?.report('onModes', this.modes);
      }
    }
    report();
    if (data !== '' && !this.unsaved) {
      this.unsaved = true;
      this.connection?.report('onDirty');
    }
  }

  private keep(osc: Osc): void {
    if (osc.osc === 7) this.folder = osc.data;
    else if (osc.osc <= 2) this.title = osc;
    else this.marks = keepMark(this.marks, osc);
  }

  // What a connection asks for ----------------------------------------------------------------

  connect(isFirst: boolean): Connection {
    this.connection?.lose();
    if (!isFirst) this.watched = this.lagging = false;
    const { cols, rows } = this.screen.terminal;
    const { pid, programPid, exited: exit, failed, title, folder, modes, note } = this;
    const { runId = null, nonce = null } = this.start;
    this.connection = new Connection(this, {
      version: '0.0.0', protocol: 1, pid, programPid, cols, rows, exit, failed, title, folder, marks: [...this.marks], modes, note, runId, nonce, watching: isFirst,
    });
    if (this.unsaved && !isFirst) this.connection.after(() => this.connection?.report('onDirty'));
    return this.connection;
  }

  disconnect(): void {
    this.connection = null;
  }

  /** Every connection until now belongs to a Mindal that was killed. */
  forgetMindal(): void {
    this.connection?.forget();
  }

  input(data: string | Uint8Array): void {
    if (!this.isRunning) return;
    this.written.push(data);
    this.writtenAt.push(Date.now());
  }

  resize(cols: number, rows: number): void {
    this.sizes.push([cols, rows]);
    this.screen.terminal.resize(cols, rows);
  }

  print(text: string): void {
    this.printed.push(text);
    this.show(text);
  }

  async signal(signal: NodeJS.Signals): Promise<void> {
    this.signals.push(signal);
    if (this.signalError) throw this.signalError;
    if (this.lastWords !== '') void this.output(this.lastWords);
    if (this.ignoresSignals && signal !== 'SIGKILL') return;
    await this.exit(0, signal === 'SIGKILL' ? 9 : 1);
  }

  window(): SessionScreen {
    this.lagging = false;
    const { cols, rows } = this.screen.terminal;
    return { data: this.serializer.serialize(), cols, rows };
  }

  history(): string {
    this.unsaved = false;
    const buffer = this.screen.terminal.buffer.normal;
    const cursor = buffer.baseY + buffer.cursorY;
    let last = buffer.length - 1;
    while (last > cursor && !buffer.getLine(last)?.translateToString(true)) last--;
    return this.serializer.serialize({ excludeModes: true, excludeAltBuffer: true }) + (last > cursor ? `\x1b[${last - cursor}B` : '');
  }
}

/** Mindal's side of a `FakeProcess`. */
class Connection implements SessionProcess {
  private events: SessionProcessEvents = {};
  /** What happens later: until somebody listens, and while what waits for an answer runs. */
  private waiting: Array<() => void> = [];
  private held = true;
  private isOpen = true;
  private isLeaving = false;
  private isForgotten = false;
  private isListenedTo = false;
  private readonly unanswered: Array<() => void> = [];

  constructor(
    private readonly process: FakeProcess,
    readonly facts: SessionFacts,
  ) {}

  after(action: () => void): void {
    this.waiting.push(action);
    this.pump();
  }

  private pump(): void {
    while (!this.held && this.waiting.length > 0) this.waiting.shift()!();
  }

  /** Goes on when all that waits for a promise has run. */
  private hold(): void {
    this.held = true;
    queueMicrotask(() =>
      process.nextTick(() => {
        this.held = false;
        this.pump();
      }),
    );
  }

  report<K extends keyof SessionProcessEvents>(name: K, ...args: Parameters<NonNullable<SessionProcessEvents[K]>>): void {
    if (this.isOpen) (this.events[name] as ((...a: typeof args) => void) | undefined)?.(...args);
  }

  /** Does what Mindal sent, if it still can. */
  private send(action: () => void): void {
    this.after(() => {
      if (this.isOpen) action();
    });
  }

  private ask<T>(answer: () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      this.after(() => {
        if (this.process.isSilent && this.isOpen) {
          this.unanswered.push(() => reject(new HostError('closed', 'its process went away')));
          return;
        }
        try {
          if (this.isOpen && !this.isLeaving) resolve(answer());
          else reject(new HostError('closed', 'its process went away'));
        } catch (error) {
          reject(new HostError('failed', (error as Error).message));
        }
        this.hold();
      });
    });
  }

  private close(): void {
    this.isOpen = false;
    for (const reject of this.unanswered.splice(0)) reject();
    this.process.disconnect();
  }

  lose(): void {
    if (!this.isOpen) return;
    this.close();
    if (this.isListenedTo) this.events.onClosed?.();
  }

  /** The Mindal that made it is gone: it notices nothing any more, and what it sends from now on goes nowhere. */
  forget(): void {
    this.isForgotten = true;
    this.finish();
  }

  /** What was sent is done, also what waits behind an answer; then the connection ends. */
  private finish(): void {
    this.events = {};
    this.isLeaving = true;
    while (this.waiting.length > 0) this.waiting.shift()!();
    if (this.isOpen) this.close();
  }

  listen(events: SessionProcessEvents): void {
    this.events = events;
    this.isListenedTo = true;
    // It was lost before.
    if (!this.isOpen) queueMicrotask(() => this.events.onClosed?.());
    this.hold();
  }

  input(data: string | Uint8Array): void {
    if (this.isOpen) this.process.input(data);
  }

  resize(cols: number, rows: number): void {
    this.send(() => this.process.resize(cols, rows));
  }

  setTheme(theme: TerminalTheme): void {
    this.send(() => (this.process.theme = theme));
  }

  setNote(note: unknown): boolean {
    const json = encodeJson(note);
    if (Buffer.byteLength(json) > MAX_NOTE_BYTES) return false;
    // As it comes back from JSON.
    this.send(() => (this.process.note = JSON.parse(json)));
    return true;
  }

  watch(on: boolean): void {
    this.send(() => (this.process.watched = on));
  }

  print(text: string): void {
    this.send(() => this.process.print(text));
  }

  screen(): Promise<SessionScreen> {
    return this.ask(() => this.process.window());
  }

  history(): Promise<string> {
    return this.ask(() => this.process.history());
  }

  readText(lines?: number): Promise<string> {
    return this.ask(() => {
      const text = this.process.text();
      if (lines === undefined) return text;
      return lines > 0 ? text.split('\n').slice(-lines).join('\n') : '';
    });
  }

  sync(): Promise<void> {
    return this.ask(() => {});
  }

  kill(signal: NodeJS.Signals = 'SIGHUP'): Promise<void> {
    return this.isForgotten ? Promise.resolve() : this.process.signal(signal);
  }

  async foreground(options: { cached?: boolean } = {}): Promise<Foreground> {
    this.process.foregroundAsked.push(options);
    const { foreground, isRunning } = this.process;
    if (!isRunning) return null;
    return typeof foreground === 'function' ? foreground() : foreground;
  }

  async job(): Promise<Foreground> {
    const { process } = this;
    const front = await this.foreground();
    if (front !== null || !process.isRunning) return front;
    return typeof process.background === 'function' ? process.background() : process.background;
  }

  async end(): Promise<void> {
    if (this.isForgotten) return;
    this.process.ended = true;
    this.close();
  }

  async leave(): Promise<void> {
    // A host may still answer what waits, or not; here nobody can count on it.
    this.finish();
  }
}

export class FakeBackend implements SessionBackend {
  /** Every process that was started, in order. */
  readonly started: FakeProcess[] = [];
  /** `start` rejects with it: there is no process. */
  startError: Error | null = null;
  /** `find` rejects with it: nobody can tell what is still running. */
  findError: Error | null = null;
  /** The program of the next processes cannot be started, for this reason. */
  programError: string | null = null;
  /** Sessions whose process is there and does not answer. */
  readonly silent = new Set<string>();
  /** The processes of these sessions answer when it resolves. */
  readonly slow = new Map<string, Promise<void>>();
  /** Sessions of whose process `runOf` cannot tell which one it is. */
  readonly nameless = new Set<string>();
  foregroundCacheClears = 0;

  /** `onStart`: what a program does first. */
  constructor(private readonly onStart: (process: FakeProcess) => void = () => {}) {}

  last(): FakeProcess {
    return this.started.at(-1)!;
  }

  /** The process that holds a session now. */
  processOf(id: string): FakeProcess | undefined {
    return this.started.find((process) => process.id === id && !process.ended);
  }

  /** Mindal was killed: the processes go on, and a core that is started now finds them. */
  killMindal(): void {
    for (const process of this.started) process.forgetMindal();
  }

  /** The process is in `started` when this returns, before its promise resolves. */
  start(start: SessionStart): Promise<SessionProcess> {
    if (this.startError) return Promise.reject(this.startError);
    if (this.processOf(start.id)) return Promise.reject(new Error(`Session ${start.id} has a process already`));
    this.removeFile(start.id);
    const process = new FakeProcess(start, start.program === null ? null : this.programError);
    this.started.push(process);
    const connection = process.connect(true);
    this.onStart(process);
    return Promise.resolve(connection);
  }

  find(): Promise<string[]> {
    if (this.findError) return Promise.reject(this.findError);
    return Promise.resolve(this.started.filter((process) => !process.ended || process.leftFile).map((process) => process.id));
  }

  /** What a process that died left is removed. */
  private removeFile(id: string): void {
    for (const process of this.started) if (process.id === id) process.leftFile = false;
  }

  async connect(id: string): Promise<FoundSession | null> {
    await this.slow.get(id);
    const process = this.processOf(id);
    if (!process) {
      this.removeFile(id);
      return null;
    }
    if (!this.silent.has(id)) return { id, process: process.connect(false) };
    return { id, process: null, reason: 'its process does not answer', kill: () => process.die().then(() => this.removeFile(id)) };
  }

  runOf(id: string): string | null | undefined {
    const process = this.started.find((other) => other.id === id && (!other.ended || other.leftFile));
    if (!process) return null;
    return this.nameless.has(id) ? undefined : `run-${process.pid}`;
  }

  clearForegroundCache(): void {
    this.foregroundCacheClears++;
  }
}
