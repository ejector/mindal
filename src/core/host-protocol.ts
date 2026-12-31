// What Mindal and a `mindal-host` say to each other, version 1 of `host/PROTOCOL.md`: the frames,
// their content, the file of a host and the request that starts one. No connection and no process.
import { ANSI_COLOR_KEYS, ansiColor, type TerminalTheme } from './terminal-theme';

/** The newest protocol that Mindal speaks; it speaks every one since 1. */
export const PROTOCOL = 1;

/** The types of the frames to the host. */
export const TO = {
  HELLO: 1,
  INPUT: 2,
  RESIZE: 3,
  THEME: 4,
  NOTE: 5,
  WATCH: 6,
  SCREEN: 7,
  HISTORY: 8,
  TEXT: 9,
  PRINT: 10,
  SYNC: 11,
  HANGUP: 12,
  END: 13,
} as const;

/** The types of the frames from the host. */
export const FROM = {
  HELLO: 64,
  OUTPUT: 65,
  OSC: 66,
  MODES: 67,
  DIRTY: 68,
  SCREEN: 69,
  HISTORY: 70,
  TEXT: 71,
  SYNC: 72,
  RESYNC: 73,
  EXIT: 74,
  FAILED: 75,
  ERROR: 76,
} as const;

/** A longer note is not kept by the host. */
export const MAX_NOTE_BYTES = 256 * 1024;
/** The longest side of a terminal. */
export const MAX_SIDE = 4096;
/** A frame from a host that claims to be longer is none: the connection is broken. */
const MAX_FRAME_BYTES = 1024 * 1024 * 1024;

const HEADER_BYTES = 5;

/** `<data folder>/hosts/<session id>.json`, and what a started host prints. */
export interface HostFile {
  protocol: number;
  version: string;
  pid: number;
  socket: string;
  token: string;
}

/** The colours that a host answers colour queries with, each `#rrggbb`. */
export interface HostTheme {
  foreground: string;
  background: string;
  cursor: string;
  ansi: string[];
}

/** What starts a host, on its stdin. */
export interface HostRequest {
  /** The file to run; null: the session only shows its text. */
  program: string | null;
  /** A string is the rest of the command line as it is (Windows only). */
  args: string[] | string;
  cwd: string;
  /** The whole environment of the program: it inherits nothing. */
  env: Record<string, string>;
  cols: number;
  rows: number;
  /** Shown before the program starts. */
  text: string;
  theme: HostTheme;
  note: unknown;
  runId: string | null;
  nonce: string | null;
  /** That of the host file, a new one for each host. */
  token: string;
}

/** An OSC sequence as the program sent it: `0;title` is `osc` 0 and `data` "title". */
export interface HostOsc {
  osc: number;
  data: string;
}

export interface HostModes {
  bracketedPaste: boolean;
  applicationCursor: boolean;
}

/** How a program ended: with `code`, or by a signal (then `code` is 0). */
export interface HostExit {
  code: number;
  signal: number | null;
}

/** How things are: what the OSC and MODES until now come to. */
export interface HostNow {
  /** The last OSC 0 or 2. */
  title: HostOsc | null;
  /** The data of the last OSC 7. */
  folder: string | null;
  /**
   * The OSC 133 and 633 since the last prompt began, and before them each OSC 133 D since the last
   * OSC 133 C; of too many the last ones (`PROTOCOL.md`, HELLO).
   */
  marks: HostOsc[];
  modes: HostModes;
}

/** How a session is when Mindal connects to its host. */
export interface HostFacts extends HostNow {
  /** The version of Mindal that the host came with, and the protocol it speaks. */
  version: string;
  protocol: number;
  pid: number;
  /** Null without a program. */
  programPid: number | null;
  cols: number;
  rows: number;
  /** Null while the program runs, and without one. */
  exit: HostExit | null;
  /** Why the program could not be started, or null. */
  failed: string | null;
  /** The last note that Mindal left. */
  note: unknown;
  runId: string | null;
  nonce: string | null;
  /** Everything since the start of the program comes as events; else the output has to be asked for. */
  watching: boolean;
}

export interface Frame {
  type: number;
  payload: Buffer;
}

export function encodeFrame(type: number, payload: string | Uint8Array): Buffer {
  const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const frame = Buffer.allocUnsafe(HEADER_BYTES + bytes.length);
  frame[0] = type;
  frame.writeUInt32LE(bytes.length, 1);
  frame.set(bytes, HEADER_BYTES);
  return frame;
}

/** JSON as a host reads it: half of a surrogate pair, which it refuses, becomes U+FFFD. */
export function encodeJson(content: unknown): string {
  return JSON.stringify(content ?? null, (_, value: unknown) => (typeof value === 'string' ? value.replace(/\p{Surrogate}/gu, '\uFFFD') : value));
}

/** Puts the received bytes together to frames. */
export class FrameDecoder {
  private pieces: Buffer[] = [];
  private length = 0;

  push(bytes: Buffer): void {
    this.pieces.push(bytes);
    this.length += bytes.length;
  }

  /** The next whole frame, or null; throws when what came is no frame. */
  next(): Frame | null {
    if (this.length < HEADER_BYTES) return null;
    if (this.pieces[0]!.length < HEADER_BYTES) this.join();
    const end = HEADER_BYTES + this.pieces[0]!.readUInt32LE(1);
    if (end > MAX_FRAME_BYTES) throw new Error('A frame of the host is too long');
    // A long frame is joined once, when all of it is there.
    if (this.length < end) return null;
    if (this.pieces[0]!.length < end) this.join();
    const all = this.pieces[0]!;
    if (all.length > end) this.pieces[0] = all.subarray(end);
    else this.pieces.shift();
    this.length -= end;
    return { type: all[0]!, payload: all.subarray(HEADER_BYTES, end) };
  }

  private join(): void {
    this.pieces = [Buffer.concat(this.pieces)];
  }
}

export function hostTheme(theme: TerminalTheme): HostTheme {
  return {
    foreground: theme.foreground,
    background: theme.background,
    cursor: theme.cursor,
    ansi: ANSI_COLOR_KEYS.map((key) => ansiColor(theme, key)),
  };
}

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isWhole = (value: unknown): value is number => Number.isSafeInteger(value);
const textOrNull = (value: unknown): string | null => (isText(value) ? value : null);

/** The content of a JSON frame; throws when it is no object. */
function parseObject(payload: Buffer): Fields {
  const content: unknown = JSON.parse(payload.toString());
  if (!isObject(content)) throw new Error('A frame of the host is no JSON object');
  return content;
}

/** The content of a host file, or null when it is none. */
export function parseHostFile(text: string): HostFile | null {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(file)) return null;
  const { protocol, version, pid, socket, token } = file;
  if (!isWhole(protocol) || !isWhole(pid) || pid <= 0 || !isText(socket) || !isText(token)) return null;
  return { protocol, version: textOrNull(version) ?? '', pid, socket, token };
}

function oscOrNull(value: unknown): HostOsc | null {
  return isObject(value) && isWhole(value.osc) && isText(value.data) ? { osc: value.osc, data: value.data } : null;
}

function modes(value: unknown): HostModes {
  const fields = isObject(value) ? value : {};
  return { bracketedPaste: fields.bracketedPaste === true, applicationCursor: fields.applicationCursor === true };
}

function exitOrNull(value: unknown): HostExit | null {
  return isObject(value) && isWhole(value.code) ? { code: value.code, signal: isWhole(value.signal) ? value.signal : null } : null;
}

function required<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`A frame of the host has a wrong ${what}`);
  return value;
}

/** Which protocol a HELLO says that the host speaks, and which version of Mindal it is from. */
export function parseSpeaker(payload: Buffer): { protocol: number; version: string } {
  const { protocol, version } = parseObject(payload);
  return { protocol: required(isWhole(protocol) ? protocol : null, 'protocol'), version: textOrNull(version) ?? '' };
}

const now = (f: Fields): HostNow => ({
  title: oscOrNull(f.title),
  folder: textOrNull(f.folder),
  marks: Array.isArray(f.marks) ? f.marks.map(oscOrNull).filter((mark) => mark !== null) : [],
  modes: modes(f.modes),
});

/** The content of a HELLO; throws without a PID or a size. */
export function parseFacts(payload: Buffer): HostFacts {
  const f = parseObject(payload);
  const whole = (name: string): number => required(isWhole(f[name]) ? f[name] : null, name);
  return {
    ...parseSpeaker(payload),
    pid: whole('pid'),
    programPid: isWhole(f.programPid) ? f.programPid : null,
    cols: whole('cols'),
    rows: whole('rows'),
    exit: exitOrNull(f.exit),
    failed: textOrNull(f.failed),
    ...now(f),
    note: f.note ?? null,
    runId: textOrNull(f.runId),
    nonce: textOrNull(f.nonce),
    watching: f.watching === true,
  };
}

export const parseOsc = (payload: Buffer): HostOsc => required(oscOrNull(parseObject(payload)), 'OSC');
/** The content of a RESYNC: how things are now, or null when only output was dropped. */
export function parseResync(payload: Buffer): HostNow | null {
  const f = parseObject(payload);
  return Array.isArray(f.marks) ? now(f) : null;
}
export const parseModes = (payload: Buffer): HostModes => modes(parseObject(payload));
export const parseExit = (payload: Buffer): HostExit => required(exitOrNull(parseObject(payload)), 'exit code');
export const parseFailed = (payload: Buffer): string => textOrNull(parseObject(payload).reason) ?? '';

/** The answer to the question `id`; `about` numbers of 16 bits come before its content. */
export function parseAnswer(payload: Buffer, about = 0): { id: number; about: number[]; content: Buffer } {
  const start = 4 + 2 * about;
  if (payload.length < start) throw new Error('An answer of the host is too short');
  return {
    id: payload.readUInt32LE(0),
    about: Array.from({ length: about }, (_, i) => payload.readUInt16LE(4 + 2 * i)),
    content: payload.subarray(start),
  };
}

/** The content of an ERROR. */
export function parseError(payload: Buffer): { id: number; reason: string } {
  const { id, reason } = parseObject(payload);
  return { id: required(isWhole(id) ? id : null, 'ID'), reason: textOrNull(reason) ?? '' };
}
