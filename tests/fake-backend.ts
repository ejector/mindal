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

/** Not the PIDs of real processes: a test may end what is left of the processes that it started. */
let lastPid = 2 ** 30;

/** The process of a session, seen from its other side. It stays when Mindal disconnects. */
export class FakeProcess {
  readonly id: string;
  readonly pid = ++lastPid;
  readonly programPid: number | null;
  readonly screen: XtermScreen;
  /** What Mindal sent, in order. */
  readonly written: Array<string | Uint8Array> = [];
  readonly sizes: Array<[number, number]> = [];
  readonly signals: NodeJS.Signals[] = [];
  readonly printed: string[] = [];
  note: unknown;
  theme: TerminalTheme;
  watched = true;
  /** `end` was called, or the process died. */
  ended = false;
  /** What `foreground` answers. */
  foreground: string | null | undefined = null;
  /** A signal does not end the program. */
  ignoresSignals = false;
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
      this.connection?.report('onResync');
    });
  }

  /** The connection is lost; the process goes on. */
  loseConnection(): Promise<void> {
    return this.happens(() => this.connection?.lose());
  }

  /** The process is killed, and its program with it. */
  die(): Promise<void> {
    return this.happens(() => {
      this.ended = true;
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
    else {
      const isMark = (mark: Osc | undefined, kind: string): boolean => mark?.osc === 133 && mark.data.split(';')[0] === kind;
      if (isMark(osc, 'A')) this.marks = this.marks.slice(-1).filter((last) => isMark(last, 'D'));
      this.marks.push(osc);
    }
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

  input(data: string | Uint8Array): void {
    if (this.isRunning) this.written.push(data);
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
        if (this.isOpen && !this.isLeaving) resolve(answer());
        else reject(new HostError('closed', 'its process went away'));
        this.hold();
      });
    });
  }

  private close(): void {
    this.isOpen = false;
    this.process.disconnect();
  }

  lose(): void {
    this.report('onClosed');
    this.close();
  }

  listen(events: SessionProcessEvents): void {
    this.events = events;
    this.hold();
  }

  input(data: string | Uint8Array): void {
    this.send(() => this.process.input(data));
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
    return this.process.signal(signal);
  }

  async foreground(): Promise<string | null | undefined> {
    return this.process.isRunning ? this.process.foreground : null;
  }

  async end(): Promise<void> {
    this.process.ended = true;
    this.close();
  }

  async leave(): Promise<void> {
    this.events = {};
    // All that was sent is done, also what waits behind an answer. A host may still answer what
    // waits, or not; here nobody can count on it.
    this.isLeaving = true;
    while (this.waiting.length > 0) this.waiting.shift()!();
    this.close();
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
  foregroundCacheClears = 0;

  last(): FakeProcess {
    return this.started.at(-1)!;
  }

  /** The process that holds a session now. */
  processOf(id: string): FakeProcess | undefined {
    return this.started.find((process) => process.id === id && !process.ended);
  }

  /** The process is in `started` when this returns, before its promise resolves. */
  start(start: SessionStart): Promise<SessionProcess> {
    if (this.startError) return Promise.reject(this.startError);
    if (this.processOf(start.id)) return Promise.reject(new Error(`Session ${start.id} has a process already`));
    const process = new FakeProcess(start, start.program === null ? null : this.programError);
    this.started.push(process);
    return Promise.resolve(process.connect(true));
  }

  find(): Promise<string[]> {
    if (this.findError) return Promise.reject(this.findError);
    return Promise.resolve(this.started.filter((process) => !process.ended).map((process) => process.id));
  }

  async connect(id: string): Promise<FoundSession | null> {
    const process = this.processOf(id);
    if (!process) return null;
    if (!this.silent.has(id)) return { id, process: process.connect(false) };
    return { id, process: null, reason: 'its process does not answer', kill: () => process.die() };
  }

  clearForegroundCache(): void {
    this.foregroundCacheClears++;
  }
}
