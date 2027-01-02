// Which part of a file a text page holds, and how it follows the file: read whole up to the limits,
// else its first part, its last part or the part around a line; appended bytes added, everything
// else read again. The requests to main are passed in. No DOM.
import { TextRows } from './text-rows';

/** The most text the page holds. */
export const MAX_TEXT_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_LINES = 500_000;

/** How many bytes one request asks for. */
const PIECE_BYTES = 4 * 1024 * 1024;

/** A file up to this size is read again whole at every change, so no rewrite of it is missed. */
const WHOLE_CHECK_BYTES = 1024 * 1024;

/** Of a larger file, how many bytes before the held end must be the same for it to have only grown. */
const TAIL_CHECK_BYTES = 4096;

export type TextEncodingName = 'utf-8' | 'utf-16le' | 'utf-16be';

/** The file as main sees it now. */
export interface FileInfo {
  size: number;
  mtimeMs: number;
  /** The file's identity (its inode): another one is another file under the same name. */
  ino: string;
  /** Told by a byte order mark; `utf-8` without one. */
  encoding: TextEncodingName;
}

/** What the page asks main for. A request that fails may throw: the next poll tries again. */
export interface TextRequests {
  /** Null while the file is missing, `closed` once the viewer is closed. */
  info(): Promise<FileInfo | null | 'closed'>;
  /** The bytes `from <= at < to`, fewer when the file ends before `to`; null when it is missing. */
  bytes(from: number, to: number): Promise<Uint8Array | null>;
  /** The number of line breaks before a byte; null when it is not known. */
  lineAt(byte: number): Promise<number | null>;
  /** Where a line (counted from 1) starts; past the end, the last line and its start. */
  offsetOf(line: number): Promise<{ line: number; offset: number } | null>;
}

export type TextChange =
  /**
   * `rows` is a new object with other text. `shift` is what a line's index grew by for the same line
   * of the file; null when that is not known: another part of the file is held.
   */
  | { kind: 'replaced'; shift: number | null }
  /**
   * Text was appended, and `dropped` rows left the top. At a limit a last line that no longer fits
   * as a whole may be gone instead.
   */
  | { kind: 'grown'; dropped: number }
  /** Only what the page says about the file changed: numbers, following, missing, more. */
  | { kind: 'state' };

export interface TextFileOptions {
  requests: TextRequests;
  /** Whether the file is a log: without a line it opens at its end and is followed. */
  log: boolean;
  /** The line to open at, counted from 1. */
  line: number | null;
  changed(change: TextChange): void;
  maxBytes?: number;
  maxLines?: number;
  pieceBytes?: number;
}

/** Turns a file's bytes into UTF-8 as they arrive, without the byte order mark at its start. */
class Utf8Stream {
  private readonly decoder: TextDecoder | null;
  private readonly encoder = new TextEncoder();
  private atStart: boolean;

  constructor(encoding: TextEncodingName, atStart: boolean) {
    this.decoder = encoding === 'utf-8' ? null : new TextDecoder(encoding, { ignoreBOM: !atStart });
    this.atStart = atStart;
  }

  push(raw: Uint8Array): Uint8Array {
    if (this.decoder) return this.encoder.encode(this.decoder.decode(raw, { stream: true }));
    const mark = this.atStart && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    if (raw.length > 0) this.atStart = false;
    return mark ? raw.subarray(3) : raw;
  }
}

/** The bytes of one character unit. */
function unitOf(encoding: TextEncodingName): number {
  return encoding === 'utf-8' ? 1 : 2;
}

/** The file's size in whole character units. */
function wholeSize({ size, encoding }: FileInfo): number {
  return size - (size % unitOf(encoding));
}

/** Whether the character unit at `at` is a line break. */
function isBreak(raw: Uint8Array, at: number, encoding: TextEncodingName): boolean {
  if (encoding === 'utf-8') return raw[at] === 10;
  const low = encoding === 'utf-16be' ? 1 : 0;
  return raw[at + low] === 10 && raw[at + 1 - low] === 0;
}

/** How many of the bytes to take so that they hold at most `lines` line breaks. */
function clip(raw: Uint8Array, encoding: TextEncodingName, lines: number): number {
  const unit = unitOf(encoding);
  for (let at = 0, count = 0; at + unit <= raw.length; at += unit) {
    if (isBreak(raw, at, encoding) && ++count === lines) return at + unit;
  }
  return raw.length;
}

/** The end of the last line break in the bytes; 0 when there is none. */
function lastBreakEnd(raw: Uint8Array, encoding: TextEncodingName): number {
  const unit = unitOf(encoding);
  for (let end = raw.length - (raw.length % unit); end > 0; end -= unit) if (isBreak(raw, end - unit, encoding)) return end;
  return 0;
}

/** A part of the file: the bytes `from <= at < to`, of which the top lines may be dropped again. */
class Part {
  readonly rows: TextRows;
  to: number;
  /**
   * The number (from 1) of the row index's line 0; null while main counts the lines before it.
   * Dropped lines do not change it.
   */
  firstNumber: number | null;
  /** The bytes before `to`, all of a small file's: a changed file that still has them has grown. */
  private kept: Uint8Array = new Uint8Array(0);
  /** `to` and `kept` as they were after the last line break; null when the part may not go back there. */
  private whole: { to: number; kept: Uint8Array } | null = null;
  private stream: Utf8Stream;

  constructor(
    readonly from: number,
    readonly encoding: TextEncodingName,
    wrap: number | null,
  ) {
    this.rows = new TextRows(wrap);
    this.to = from;
    this.firstNumber = from === 0 ? 1 : null;
    this.stream = new Utf8Stream(encoding, from === 0);
  }

  add(raw: Uint8Array): void {
    this.rows.append(this.stream.push(raw));
    const end = lastBreakEnd(raw, this.encoding);
    if (end > 0) {
      this.keep(raw.subarray(0, end));
      this.whole = { to: this.to, kept: this.kept };
    }
    if (end < raw.length) this.keep(raw.subarray(end));
  }

  /** Has the line that starts at `to` stay, also when it is cut. */
  holdNextLine(): void {
    this.whole = null;
  }

  /** Takes the last line off when it has no line break and a whole line is held; tells whether it did. */
  dropOpenLine(): boolean {
    if (!this.whole || this.whole.to === this.to || !this.rows.dropOpenLine()) return false;
    ({ to: this.to, kept: this.kept } = this.whole);
    this.stream = new Utf8Stream(this.encoding, false);
    return true;
  }

  private keep(raw: Uint8Array): void {
    this.to += raw.length;
    const all = this.from === 0 && this.to <= WHOLE_CHECK_BYTES;
    const size = all ? this.to : Math.min(this.kept.length + raw.length, TAIL_CHECK_BYTES);
    const kept = new Uint8Array(size);
    const fresh = raw.subarray(Math.max(0, raw.length - size));
    kept.set(this.kept.subarray(this.kept.length - (size - fresh.length)));
    kept.set(fresh, size - fresh.length);
    this.kept = kept;
  }

  /** Whether `kept` is everything from the file's start. */
  get keepsAll(): boolean {
    return this.kept.length === this.to;
  }

  /** Whether the file still has the bytes before `to`. */
  async unchanged(requests: TextRequests): Promise<boolean> {
    const { kept, to } = this;
    if (kept.length === 0) return true;
    const now = await requests.bytes(to - kept.length, to);
    return now !== null && now.length === kept.length && now.every((byte, i) => byte === kept[i]);
  }
}

/** What a line's index grew by from one part to another, told by their numbers or the same first byte. */
function shiftBetween(was: Part, now: Part): number | null {
  if (was.firstNumber !== null && now.firstNumber !== null) return was.firstNumber - now.firstNumber;
  return was.from === now.from ? 0 : null;
}

interface Limits {
  bytes: number;
  lines: number;
}

/** A part read anew and the file as it was then: a log may have grown since it was first looked at. */
interface Read {
  part: Part;
  info: FileInfo;
}

/** How reading ended: at the asked byte, at a limit, or because the file got shorter or went away. */
type Filled = 'done' | 'full' | 'short';

export class TextFile {
  private readonly requests: TextRequests;
  private readonly changed: (change: TextChange) => void;
  private readonly limits: Limits;
  private readonly pieceBytes: number;

  private part = new Part(0, 'utf-8', null);
  /** The file as it was when the part was read up to date; null when the part must be read again. */
  private info: FileInfo | null = null;
  /** The file's size up to which the part is known to be up to date (whole character units). */
  private size = 0;

  /** Which part of a file over the limits is read while the page does not follow; else it is the end. */
  private hold: 'start' | 'end' | 'around';
  private readonly line: number;
  private follows: boolean;
  private gone = false;
  private stopped = false;
  /** Whether the part ended at the file's end until the file outgrew the limits while paused. */
  private full = false;
  /** The line after the last one when following paused. */
  private pausedAt = 0;
  private counting: Part | null = null;

  /** One chain of requests at a time. */
  private chain: Promise<void> = Promise.resolve();
  private jobs = 0;

  constructor(options: TextFileOptions) {
    this.requests = options.requests;
    this.changed = options.changed;
    this.limits = { bytes: options.maxBytes ?? MAX_TEXT_BYTES, lines: options.maxLines ?? MAX_TEXT_LINES };
    this.pieceBytes = options.pieceBytes ?? PIECE_BYTES;
    this.line = options.line ?? 1;
    this.follows = options.log && options.line === null;
    this.hold = options.line !== null ? 'around' : options.log ? 'end' : 'start';
  }

  get rows(): TextRows {
    return this.part.rows;
  }

  /** Whether the page stays at the file's end. */
  get following(): boolean {
    return this.follows;
  }

  /** Whether the file is not there now (the text last read stays). */
  get missing(): boolean {
    return this.gone;
  }

  /** Whether the viewer is closed: nothing is asked any more. */
  get closed(): boolean {
    return this.stopped;
  }

  /** The file's size in bytes when the held text was last brought up to date. */
  get fileSize(): number {
    return this.size;
  }

  /** Whether the held text begins at the file's start. */
  get holdsStart(): boolean {
    return this.part.from === 0 && this.rows.firstLine === 0 && (this.rows.length === 0 || this.rows.columnOf(0) === 0);
  }

  /** Whether the held text ends at the file's end. */
  get holdsEnd(): boolean {
    return this.part.to >= this.size;
  }

  /**
   * Whether the held text ended at the file's end until the file outgrew the limits: the page is
   * paused and there is more. False for a part that never reached the end.
   */
  get pausedAtLimit(): boolean {
    return this.full && !this.follows;
  }

  /** How many lines came since following paused (while `pausedAtLimit`, those read before it). */
  get newLines(): number {
    return this.follows ? 0 : Math.max(0, this.rows.nextLine - this.pausedAt);
  }

  /** The number of a line of `rows`, from 1; null while the lines before the part are counted. */
  numberOf(line: number): number | null {
    return this.part.firstNumber === null ? null : this.part.firstNumber + line;
  }

  /**
   * The line of `rows` with a number: the last line, not `exact`, for a number past the file's
   * end; null when the line is outside the held part or the numbers are not known yet.
   */
  findLine(number: number): { line: number; exact: boolean } | null {
    const { firstNumber, rows } = this.part;
    if (firstNumber === null || rows.length === 0) return null;
    const line = number - firstNumber;
    if (line < rows.firstLine) return null;
    if (line < rows.nextLine) return { line, exact: true };
    return this.holdsEnd ? { line: rows.nextLine - 1, exact: false } : null;
  }

  /**
   * Asks whether the file changed and takes the change in; the first call reads it. Returns at once
   * while earlier requests are under way, so slow answers never pile up.
   */
  async poll(): Promise<void> {
    if (this.jobs === 0) await this.run(() => this.refresh());
  }

  /** The user went up from the end, or to a match of the search: the text stays where it is. */
  pause(): void {
    if (!this.follows) return;
    this.follows = false;
    // On the way to the end the held part is still another one, and it stays.
    if (this.holdsEnd) this.hold = 'end';
    this.pausedAt = this.rows.nextLine;
    this.changed({ kind: 'state' });
  }

  /**
   * The user scrolled to the end of the held text. That follows the file when the text ends at the
   * file's end, or did until the limit; at the end of another part it does nothing.
   */
  async reachedEnd(): Promise<void> {
    if (this.holdsEnd || this.full) await this.goToEnd();
  }

  /** Follows the file from its real end, reading its last part when that is not held. */
  async goToEnd(): Promise<void> {
    if (this.stopped) return;
    if (!this.follows) {
      this.follows = true;
      this.changed({ kind: 'state' });
    }
    // While requests are under way, the held part and the size it is compared with are about to change.
    if (this.holdsEnd && this.jobs === 0) return;
    await this.run(async () => {
      if (!this.follows || this.holdsEnd) return;
      const info = await this.look();
      if (info && this.follows) await this.load(info);
    });
  }

  /** Runs a job after the earlier ones; one that fails leaves the rest to the next poll. */
  private run(job: () => Promise<void>): Promise<void> {
    this.jobs++;
    this.chain = this.chain
      .then(() => (this.stopped ? undefined : job()))
      .catch(() => undefined)
      .finally(() => this.jobs--);
    return this.chain;
  }

  /** The file as it is now; null when it is missing or the viewer closed. */
  private async look(): Promise<FileInfo | null> {
    const info = await this.requests.info();
    const closed = info === 'closed';
    const gone = info === null;
    if (closed || gone !== this.gone) {
      this.stopped = closed;
      this.gone = gone;
      this.changed({ kind: 'state' });
    }
    return closed ? null : info;
  }

  private async refresh(): Promise<void> {
    const info = await this.look();
    if (!info) return;
    const { part, info: was } = this;
    // A page that follows holds the file's end, unless going there failed: then it is read now.
    const astray = this.follows && !this.holdsEnd;
    if (was && !astray && info.ino === was.ino && info.encoding === was.encoding) {
      if (info.size === was.size && info.mtimeMs === was.mtimeMs) {
        this.countLines();
        return;
      }
      // Of a large file whose size stayed, the last bytes alone do not tell what was rewritten.
      const comparable = info.size > was.size || part.keepsAll || (info.size < was.size && info.size >= part.to);
      if (comparable && info.size >= part.to && (await part.unchanged(this.requests))) {
        await this.grow(info);
        return;
      }
    }
    await this.load(info);
  }

  /** The file is the held one, longer or not: takes what was appended when the end is held. */
  private async grow(info: FileInfo): Promise<void> {
    const { part } = this;
    const size = wholeSize(info);
    if (this.holdsEnd) {
      if (this.follows && size - part.to > this.limits.bytes) return this.load(info);
      this.info = null;
      const filled = await this.fill(part, size, this.limits, () => this.follows, this.changed);
      if (filled === 'short') return;
      this.full = filled === 'full';
    }
    this.info = info;
    this.size = size;
    if (this.holdsEnd) this.full = false;
    this.changed({ kind: 'state' });
  }

  /**
   * Reads the part again, beside the held one, and puts it in its place; not when the user went up
   * while the page was on its way to the end: then the held text stays.
   */
  private async load(info: FileInfo): Promise<void> {
    const toEnd = this.follows && !this.holdsEnd;
    if (!toEnd) this.info = null;
    const read = await this.read(info);
    if (!read || this.stopped || (toEnd && !this.follows)) return;
    const { part } = read;
    part.rows.setWrap(this.rows.wrap);
    const shift = shiftBetween(this.part, part);
    this.part = part;
    this.info = read.info;
    this.size = wholeSize(read.info);
    this.full = false;
    this.pausedAt = part.rows.nextLine;
    this.changed({ kind: 'replaced', shift });
    this.countLines();
  }

  /** The part to hold of a file; null when it changed under the reading (the next poll reads it). */
  private async read(info: FileInfo): Promise<Read | null> {
    const { encoding } = info;
    const size = wholeSize(info);
    const held = (part: Part | null): Read | null => part && { part, info };
    if (this.follows || this.hold === 'end') return held(await this.readEnd(encoding, size));
    if (this.hold === 'around') {
      // A small file may still have too many lines to be held whole.
      const part = size <= this.limits.bytes ? await this.readStart(encoding, size) : null;
      if (!part || (part.to < size && part.rows.nextLine < this.line)) return this.readAround(info);
      return held(part);
    }
    return held(await this.readStart(encoding, size));
  }

  private async readStart(encoding: TextEncodingName, size: number): Promise<Part | null> {
    const part = new Part(0, encoding, this.rows.wrap);
    part.rows.reserve(Math.min(size, this.limits.bytes));
    return (await this.fill(part, size, this.limits, () => false)) === 'short' ? null : part;
  }

  private async readEnd(encoding: TextEncodingName, size: number): Promise<Part | null> {
    const from = Math.max(0, size - this.limits.bytes);
    const part = new Part(from + (from % unitOf(encoding)), encoding, this.rows.wrap);
    part.rows.reserve(size - part.from);
    if ((await this.fill(part, size, this.limits, () => true)) === 'short') return null;
    this.dropCutLine(part);
    return part;
  }

  /** The part with the asked line in its middle, or so near it as the file's end lets it. */
  private async readAround(was: FileInfo): Promise<Read | null> {
    const target = await this.requests.offsetOf(this.line);
    if (!target) return null;
    // The last line of a log that grew since `was` may start past the end it had then.
    const info = target.offset > wholeSize(was) ? await this.look() : was;
    if (!info || info.ino !== was.ino || info.encoding !== was.encoding) return null;
    const { encoding } = info;
    const size = wholeSize(info);
    if (target.offset > size) return null;
    const { bytes, lines } = this.limits;
    const from = Math.max(0, Math.min(target.offset - Math.floor(bytes / 2), size - bytes));
    const part = new Part(from - (from % unitOf(encoding)), encoding, this.rows.wrap);
    part.rows.reserve(Math.min(size - part.from, bytes));
    const before = await this.fill(part, target.offset, { bytes, lines: Math.floor(lines / 2) }, () => true);
    if (before === 'short') return null;
    part.firstNumber = target.line - part.rows.nextLine;
    part.holdNextLine();
    if ((await this.fill(part, size, this.limits, () => false)) === 'short') return null;
    // Against `was`: the line was found before a newer `info`.
    if (!(await this.stillAt(target, was))) return null;
    this.dropCutLine(part);
    return { part, info };
  }

  /**
   * Whether a line still starts where it was found when the file was `was`. It is looked up again
   * only when the file changed since: it may have been rewritten, or a log have grown.
   */
  private async stillAt(target: { line: number; offset: number }, was: FileInfo): Promise<boolean> {
    const info = await this.look();
    if (!info) return false;
    if (info.ino === was.ino && info.size === was.size && info.mtimeMs === was.mtimeMs) return true;
    // The line found, not the one asked for: past the end that is the last one, which moves in a log.
    const now = await this.requests.offsetOf(target.line);
    return now !== null && now.line === target.line && now.offset === target.offset;
  }

  /** A part that starts inside a line starts at the next one, unless that line is all it holds. */
  private dropCutLine(part: Part): void {
    if (part.from > 0 && part.rows.firstLine === 0 && part.rows.lineCount > 1) part.rows.dropLines(1);
  }

  /**
   * Reads up to the byte `until`. With `keepEnd` the top is dropped to stay within the limits,
   * else reading stops at them, and a line cut there is left out when a whole one is held.
   */
  private async fill(part: Part, until: number, limits: Limits, keepEnd: () => boolean, changed?: (change: TextChange) => void): Promise<Filled> {
    const unit = unitOf(part.encoding);
    const { rows } = part;
    while (part.to < until) {
      let want = Math.max(unit, this.pieceBytes - (this.pieceBytes % unit));
      let atLimit = false;
      const toEnd = keepEnd();
      const lines = limits.lines - (rows.lineCount - (rows.lastLineOpen ? 1 : 0));
      if (!toEnd) {
        const room = limits.bytes - rows.byteLength;
        if (room < unit || lines <= 0) {
          if (part.dropOpenLine()) changed?.({ kind: 'grown', dropped: 0 });
          return 'full';
        }
        atLimit = room - (room % unit) <= want;
        if (atLimit) want = room - (room % unit);
      }
      const end = Math.min(until, part.to + want);
      const raw = await this.requests.bytes(part.to, end);
      if (this.stopped || !raw || raw.length < end - part.to) return 'short';
      const taken = toEnd ? raw.length : clip(raw, part.encoding, lines);
      const full = taken < raw.length || (atLimit && end < until);
      part.add(raw.subarray(0, taken));
      if (full) part.dropOpenLine();
      // Following may have paused while the bytes were on their way: then nothing leaves the top.
      const dropped = toEnd && keepEnd() ? rows.dropTo(limits.bytes, limits.lines) : 0;
      changed?.({ kind: 'grown', dropped });
      if (full) return 'full';
    }
    return 'done';
  }

  /** Has main count the lines before a part that does not begin at the file's start. */
  private countLines(): void {
    const { part } = this;
    if (part.firstNumber !== null || this.counting === part) return;
    this.counting = part;
    void this.requests
      .lineAt(part.from)
      .catch(() => null)
      .then((lines) => {
        if (this.counting === part) this.counting = null;
        if (lines === null || this.part !== part || this.stopped) return;
        part.firstNumber = lines + 1;
        this.changed({ kind: 'state' });
      });
  }
}
