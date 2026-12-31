// One connection to a `mindal-host` (`host/PROTOCOL.md`): sends what Mindal wants from it and
// reports what comes, in the order in which it happened. It knows nothing of processes and files.
import { connect, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import {
  encodeFrame,
  encodeJson,
  FrameDecoder,
  FROM,
  hostTheme,
  MAX_NOTE_BYTES,
  MAX_SIDE,
  parseAnswer,
  parseError,
  parseExit,
  parseFacts,
  parseFailed,
  parseModes,
  parseOsc,
  parseResync,
  parseSpeaker,
  PROTOCOL,
  TO,
  type Frame,
  type HostExit,
  type HostFacts,
  type HostFile,
  type HostModes,
  type HostNow,
  type HostOsc,
} from './host-protocol';
import type { TerminalTheme } from './terminal-theme';

/** How long a host may take for its HELLO. */
export const CONNECT_TIMEOUT_MS = 5_000;
/** How long a host may take for an answer. */
export const ANSWER_TIMEOUT_MS = 15_000;
/** How long `leave` waits until the host has taken what was sent. */
const LEAVE_TIMEOUT_MS = 3_000;
/** Input is sent in pieces of this size: a host takes no frame over 64 MiB. */
const INPUT_PIECE_BYTES = 1024 * 1024;

/**
 * Why a host could not be asked:
 * - `unreachable`: nobody listens there, or the connection was closed before the HELLO;
 * - `silent`: it is there and does not answer in time;
 * - `newer`: it speaks a later protocol than this Mindal;
 * - `closed`: the connection ended before the answer;
 * - `failed`: it says that it cannot give the answer.
 */
export type HostErrorKind = 'unreachable' | 'silent' | 'newer' | 'closed' | 'failed';

export class HostError extends Error {
  constructor(
    readonly kind: HostErrorKind,
    message: string,
    /** The system's error (`ENOENT`, `ECONNREFUSED`), if there was one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** What a host reports, in the order in which it happened. */
export interface HostEvents {
  /** The program printed something, or `print` did; only while watched. */
  onOutput?(text: string): void;
  /** An OSC 0, 2, 7, 133 or 633, right after the output that ends with it, watched or not. */
  onOsc?(osc: HostOsc): void;
  onModes?(modes: HostModes): void;
  /** The history is not saved as it is now; said once until the next `history`. */
  onDirty?(): void;
  /**
   * Output was dropped because Mindal was too slow; none comes until the next `screen`. With `now`
   * OSC and modes were dropped too, and this is what they came to.
   */
  onResync?(now: HostNow | null): void;
  /** The program ended; nothing more of it comes. */
  onExit?(exit: HostExit): void;
  /** The program could not be started. */
  onFailed?(reason: string): void;
  /** The connection ended although nobody here ended it; nothing comes after it. */
  onClosed?(): void;
}

/** The screen as output for an empty xterm.js of its size. */
export interface HostScreen {
  data: string;
  cols: number;
  rows: number;
}

interface Question {
  resolve(answer: { about: number[]; content: Buffer }): void;
  reject(error: HostError): void;
  timer: NodeJS.Timeout;
}

/** A side of a terminal as a host takes it. */
const side = (length: number): number => Math.min(MAX_SIDE, Math.max(1, Math.floor(length) || 1));

export class HostClient {
  private socket: Socket | null = null;
  private readonly frames = new FrameDecoder();
  private _facts: HostFacts | null = null;
  private events: HostEvents | null = null;
  /** Frames wait: nobody listens yet, or what follows an answer runs first. */
  private held = false;
  private readonly questions = new Map<number, Question>();
  private lastId = 0;
  /** A character may be cut between two pieces of output. */
  private text = new StringDecoder('utf8');
  /** The other side closed the connection; what came before that may still wait. */
  private ended = false;
  /** This side ends the connection: no event comes any more. */
  private leaving = false;
  /** Settles `connect`. */
  private connecting: { resolve(): void; reject(error: HostError): void } | null = null;
  private readonly closedWaiters: Array<() => void> = [];
  private closed = false;

  constructor(
    readonly file: HostFile,
    private readonly answerTimeoutMs = ANSWER_TIMEOUT_MS,
  ) {}

  /** Connects and takes the host's HELLO (`facts`); rejects with a `HostError`. */
  connect(timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new HostError('silent', 'its process does not answer')), timeoutMs);
      const settle = (then: () => void): void => {
        clearTimeout(timer);
        this.connecting = null;
        then();
      };
      const fail = (error: HostError): void => {
        settle(() => reject(error));
        this.leaving = true;
        socket.destroy();
      };
      this.connecting = { resolve: () => settle(resolve), reject: fail };
      let code: string | undefined;
      const socket = (this.socket = connect(this.file.socket));
      socket.on('connect', () => this.send(TO.HELLO, { protocol: PROTOCOL, token: this.file.token }));
      socket.on('data', (bytes) => {
        this.frames.push(bytes);
        this.pump();
      });
      socket.on('error', (error: NodeJS.ErrnoException) => (code = error.code));
      socket.on('close', () => {
        this.connecting?.reject(new HostError('unreachable', 'its process cannot be reached', code));
        this.ended = true;
        this.pump();
      });
    });
  }

  /** Whether the connection is there and nobody here has ended it. */
  get isOpen(): boolean {
    return this._facts !== null && !this.ended && !this.leaving;
  }

  /** How things were when Mindal connected; events tell what changed since. */
  get facts(): HostFacts {
    if (!this._facts) throw new Error('Not connected to the host');
    return this._facts;
  }

  /** Takes the events from here on. They wait until this is called, and so do the answers. */
  listen(events: HostEvents): void {
    this.events = events;
    this.hold();
  }

  /** Lets everything that waits for a promise run before the next frame. */
  private hold(): void {
    this.held = true;
    setImmediate(() => {
      this.held = false;
      this.pump();
    });
  }

  /** Works through the frames that are there. */
  private pump(): void {
    if (this.held || this.closed) return;
    try {
      for (let frame = this.frames.next(); frame; frame = this.frames.next()) {
        if (!this._facts) {
          if (frame.type === FROM.HELLO) this.greet(frame.payload);
          if (this._facts) return;
        } else {
          this.take(frame);
          if (this.held) return;
        }
      }
    } catch (error) {
      // After a frame that makes no sense nothing that follows can be trusted.
      console.error('HostClient: the connection to a host is broken:', error);
      this.connecting?.reject(new HostError('silent', 'its process gives a wrong answer'));
      this.ended = true;
      this.socket?.destroy();
    }
    if (this.ended) this.finish();
  }

  private greet(payload: Buffer): void {
    const { protocol, version } = parseSpeaker(payload);
    if (protocol > PROTOCOL) {
      this.connecting?.reject(new HostError('newer', `its process belongs to a newer version of Mindal (${version || `protocol ${protocol}`})`));
      return;
    }
    this._facts = parseFacts(payload);
    // Until somebody listens.
    this.held = true;
    this.connecting?.resolve();
  }

  private take({ type, payload }: Frame): void {
    switch (type) {
      case FROM.OUTPUT: {
        const text = this.text.write(payload);
        if (text !== '') this.report('onOutput', text);
        return;
      }
      case FROM.OSC:
        return this.report('onOsc', parseOsc(payload));
      case FROM.MODES:
        return this.report('onModes', parseModes(payload));
      case FROM.DIRTY:
        return this.report('onDirty');
      case FROM.RESYNC:
        return this.report('onResync', parseResync(payload));
      case FROM.EXIT:
        return this.programEnded(parseExit(payload));
      case FROM.FAILED:
        // The first client gets it in HELLO already.
        if (this.facts.failed === null) this.report('onFailed', parseFailed(payload));
        return;
      case FROM.SCREEN:
        return this.answer(parseAnswer(payload, 2));
      case FROM.HISTORY:
      case FROM.TEXT:
      case FROM.SYNC:
        return this.answer(parseAnswer(payload));
      case FROM.ERROR: {
        const { id, reason } = parseError(payload);
        this.settle(id)?.reject(new HostError('failed', reason));
        this.hold();
      }
      // Anything else is of a later version.
    }
  }

  /** The program ended. */
  protected programEnded(exit: HostExit): void {
    this.report('onExit', exit);
  }

  private report<K extends keyof HostEvents>(name: K, ...args: Parameters<NonNullable<HostEvents[K]>>): void {
    if (this.leaving) return;
    try {
      (this.events?.[name] as ((...a: typeof args) => void) | undefined)?.(...args);
    } catch (error) {
      console.error(`HostClient: ${name} failed:`, error);
    }
  }

  private answer(answer: { id: number; about: number[]; content: Buffer }): void {
    this.settle(answer.id)?.resolve(answer);
    this.hold();
  }

  private settle(id: number): Question | undefined {
    const question = this.questions.get(id);
    this.questions.delete(id);
    clearTimeout(question?.timer);
    return question;
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of [...this.questions.keys()]) this.settle(id)!.reject(new HostError('closed', 'its process went away'));
    for (const resolve of this.closedWaiters.splice(0)) resolve();
    this.connectionEnded();
    this.report('onClosed');
  }

  /** The connection ended, whoever ended it. */
  protected connectionEnded(): void {}

  // -------------------------------------------------------------------------------------------

  private write(type: number, payload: string | Uint8Array): void {
    if (this.socket?.writable) this.socket.write(encodeFrame(type, payload));
  }

  protected send(type: number, content: unknown = {}): void {
    this.write(type, encodeJson(content));
  }

  private ask(type: number, more: object = {}): Promise<{ about: number[]; content: Buffer }> {
    return new Promise((resolve, reject) => {
      if (this.ended || this.leaving) return reject(new HostError('closed', 'its process went away'));
      const id = (this.lastId = (this.lastId + 1) >>> 0);
      const timer = setTimeout(() => this.settle(id)?.reject(new HostError('silent', 'its process does not answer')), this.answerTimeoutMs);
      this.questions.set(id, { resolve, reject, timer });
      this.send(type, { id, ...more });
    });
  }

  /** Bytes for the program: a string as UTF-8. */
  input(data: string | Uint8Array): void {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    for (let at = 0; at < bytes.length; at += INPUT_PIECE_BYTES) this.write(TO.INPUT, bytes.subarray(at, at + INPUT_PIECE_BYTES));
  }

  resize(cols: number, rows: number): void {
    this.send(TO.RESIZE, { cols: side(cols), rows: side(rows) });
  }

  /** The colours that the host answers colour queries with from here on. */
  setTheme(theme: TerminalTheme): void {
    this.send(TO.THEME, hostTheme(theme));
  }

  /**
   * Leaves a note (any JSON) with the host in place of the last one, for the Mindal that connects
   * next. False when it is too long: then the last one stays.
   */
  setNote(note: unknown): boolean {
    const json = encodeJson(note);
    if (Buffer.byteLength(json) > MAX_NOTE_BYTES) return false;
    this.write(TO.NOTE, json);
    return true;
  }

  /** Whether output is reported. */
  watch(on: boolean): void {
    this.send(TO.WATCH, { on });
  }

  /** Shows Mindal's own text as if the program had printed it, for the window and the history too. */
  print(text: string): void {
    this.send(TO.PRINT, { text });
  }

  /**
   * The whole screen with its history. While watched, what `onOutput` brings after it goes on
   * exactly where the screen ends; what came before is in it.
   */
  async screen(): Promise<HostScreen> {
    const { about, content } = await this.ask(TO.SCREEN);
    return { data: this.decodeScreen(content), cols: about[0]!, rows: about[1]! };
  }

  /** The screen may end inside a character: the output after it goes on there. */
  private decodeScreen(content: Buffer): string {
    this.text = new StringDecoder('utf8');
    return this.text.write(content);
  }

  /** The normal screen with its history, as `history/<session id>.snap` holds it. */
  async history(): Promise<string> {
    return (await this.ask(TO.HISTORY)).content.toString();
  }

  /** The text of the active screen with its history, or of its last `lines` lines. */
  async readText(lines?: number): Promise<string> {
    const answer = await this.ask(TO.TEXT, lines === undefined ? {} : { lines: Math.max(0, Math.floor(lines) || 0) });
    return answer.content.toString();
  }

  /** Resolves when everything that the program printed so far was reported. */
  async sync(): Promise<void> {
    await this.ask(TO.SYNC);
  }

  /** Ends the connection; the host goes on. Resolves when it has taken everything that was sent. */
  async leave(): Promise<void> {
    this.ignore();
    this.socket?.end();
    if (!(await this.whenClosed(LEAVE_TIMEOUT_MS))) this.disconnect();
  }

  /** Ends the connection at once. */
  protected disconnect(): void {
    this.leaving = true;
    this.socket?.destroy();
  }

  /** The frames that still come are nobody's concern; the connection's end is. */
  protected ignore(): void {
    this.leaving = true;
    this.held = false;
    this.pump();
  }

  /** Whether the connection ended within the time. */
  protected whenClosed(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.closedWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}
