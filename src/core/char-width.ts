// How many columns characters take in an xterm.js, and which of them share a cell: as in
// `mindal-host`, whose terminal is libghostty-vt with its grapheme mode on (flags, keycaps, skin
// tones and families take 2 columns). xterm.js asks for every character it prints. No Node APIs:
// the renderer imports it.
import { CHARACTERS, type CharKind } from './char-width-table';

type Width = 0 | 1 | 2;

const VS15 = 0xfe0e;
const VS16 = 0xfe0f;

/** The number of each kind; from EXTEND on they join any character before them. */
const KIND: Record<CharKind, number> = {
  other: 0,
  prepend: 1,
  regional: 2,
  hangulL: 3,
  hangulV: 4,
  hangulT: 5,
  hangulLV: 6,
  hangulLVT: 7,
  loneLinker: 8,
  consonant: 9,
  emoji: 10,
  emojiBase: 11,
  modifier: 12,
  extend: 13,
  linker: 14,
  zwj: 15,
  zwnj: 16,
  spacing: 17,
};

/** For each character its width (bits 0-1), whether a variation selector changes it (2) and its kind (3-7). */
const LOOKS = new Uint8Array(0x110000).fill(1);
for (const [kind, width, styled, ranges] of CHARACTERS) {
  const numbers = ranges.split(' ').map((number) => parseInt(number, 36));
  for (let i = 0, at = 0; i < numbers.length; i += 2) {
    const start = at + numbers[i]!;
    at = start + numbers[i + 1]!;
    LOOKS.fill((KIND[kind] << 3) | (styled ? 4 : 0) | width, start, at);
  }
}
for (let syllable = 0xac00; syllable <= 0xd7a3; syllable += 28) LOOKS[syllable] = (KIND.hangulLV << 3) | 2;

// What xterm.js keeps between two characters: whether the last one joined (bit 0), the width of
// their cell (1-2), and for the next character the look of the last one (3-10) and these flags.
const JOINED = 1;
/** An emoji, also with what extends it: after a joiner the next emoji shares its cell. */
const EMOJI = 1 << 11;
/** An Indic linker, also with what extends it: the next consonant shares its cell. */
const LINKED = 1 << 12;
/** The second half of a flag. */
const PAIRED = 1 << 13;

function wcwidth(character: number): Width {
  return (LOOKS[character]! & 3) as Width;
}

/** The first character of a cell. */
function first(look: number): number {
  const kind = look >> 3;
  const flags = kind === KIND.emoji || kind === KIND.emojiBase ? EMOJI : kind === KIND.linker || kind === KIND.loneLinker ? LINKED : 0;
  return flags | (look << 3) | ((look & 3) << 1);
}

function joins(last: number, kind: number, preceding: number): boolean {
  if (kind >= KIND.extend || last === KIND.prepend) return true;
  switch (kind) {
    case KIND.hangulL:
    case KIND.hangulLV:
    case KIND.hangulLVT:
      return last === KIND.hangulL;
    case KIND.hangulV:
      return last === KIND.hangulL || last === KIND.hangulV || last === KIND.hangulLV;
    case KIND.hangulT:
      return last >= KIND.hangulV && last <= KIND.hangulLVT;
    case KIND.regional:
      return last === KIND.regional && !(preceding & PAIRED);
    case KIND.consonant:
      return (preceding & LINKED) !== 0;
    case KIND.modifier:
      return last === KIND.emojiBase;
    case KIND.emoji:
    case KIND.emojiBase:
      return last === KIND.zwj && (preceding & EMOJI) !== 0;
    default:
      return false;
  }
}

/** `charProperties` of xterm.js's width provider: `preceding` is the last answer, 0 when there is none. */
function charProperties(character: number, preceding: number): number {
  const look = LOOKS[character]!;
  // The library joins none of these, whatever is before them.
  if (character <= 0xff) return first(look);
  const kind = look >> 3;
  const last = (preceding >> 6) & 31;
  if (!(preceding & 6) || !joins(last, kind, preceding)) {
    // One without a width shares the cell before it, and changes nothing there.
    return look & 3 ? first(look) : preceding | JOINED;
  }
  let width = (preceding >> 1) & 3;
  if (character === VS15 || character === VS16) {
    if (!(preceding & (4 << 3))) return preceding | JOINED;
    width = character === VS16 ? 2 : 1;
  } else if (look & 3 && kind !== KIND.prepend) {
    width = 2;
  }
  let flags = first(look) & ~0x7ff;
  if (kind >= KIND.extend && kind <= KIND.zwj && kind !== KIND.linker) flags |= preceding & LINKED;
  if ((kind >= KIND.extend && kind <= KIND.zwnj && last !== KIND.zwj) || kind === KIND.modifier) flags |= preceding & EMOJI;
  if (kind === KIND.regional && last === KIND.regional) flags |= PAIRED;
  return flags | (look << 3) | (width << 1) | JOINED;
}

/** The part of an xterm.js (or @xterm/headless) terminal this module uses. */
interface WidthTerminal {
  readonly unicode: {
    register(provider: { version: string; wcwidth(character: number): Width; charProperties(character: number, preceding: number): number }): void;
    activeVersion: string;
  };
  readonly parser?: { registerCsiHandler(id: { prefix: string; final: string }, handler: (parameters: (number | number[])[]) => boolean): unknown };
}

interface BufferLine {
  readonly length: number;
  getWidth(column: number): number;
  getString(column: number): string;
  getFg(column: number): number;
  set(column: number, cell: [foreground: number, text: string, width: number, code: number]): void;
  setCellFromCodepoint(column: number, character: number, width: number, look: object): void;
  addCodepointToCell(column: number, character: number, width: number): void;
  copyCellsFrom(source: BufferLine, from: number, to: number, length: number, reverse: boolean): void;
  /** The text of the cells that hold more than one character, by column. */
  _combined: Record<number, string>;
}

const MOVES_BACK = ['backspace', 'cursorBackward'] as const;
const ERASES = ['eraseInLine', 'eraseInDisplay', 'eraseChars', 'deleteChars', 'insertChars'] as const;

/** The parts of xterm.js's internals that print. xterm.js is pinned to an exact version. */
interface Printer extends Record<(typeof MOVES_BACK)[number] | (typeof ERASES)[number], (...parameters: unknown[]) => boolean> {
  print(characters: Uint32Array, start: number, end: number): void;
  _parser: { precedingJoinState: number };
  _coreService: { decPrivateModes: { wraparound: boolean } };
  _curAttrData: object;
  _activeBuffer: { x: number; y: number; ybase: number; lines: { get(row: number): BufferLine | undefined } };
}

function printerOf(terminal: object): Printer | null {
  const printer = (terminal as { _core?: { _inputHandler?: Partial<Printer> } })._core?._inputHandler;
  return typeof printer?.print === 'function' && printer._parser && printer._activeBuffer ? (printer as Printer) : null;
}

const columnsOf = (properties: number): number => (properties >> 1) & 3;

/** What `charProperties` gives for the last character of a cell with this text. */
function propertiesOf(text: string): number {
  let properties = 0;
  for (const character of text) properties = charProperties(character.codePointAt(0)!, properties);
  return properties;
}

/**
 * The longest text of a cell that is looked at again after an escape sequence. A longer one only
 * takes more characters without a width: reading it each time would make the work quadratic.
 */
const MAX_LOOKED_AT = 64;

const repaired = new WeakSet<object>();

/**
 * When xterm.js wraps lines again after a resize, it copies parts of rows, but the texts of all
 * later cells with them, over those of cells already in place: one emoji turned into another.
 */
function repairCopies(line: BufferLine | undefined): void {
  const lines = line && (Object.getPrototypeOf(line) as BufferLine);
  if (typeof lines?.copyCellsFrom !== 'function' || repaired.has(lines)) return;
  repaired.add(lines);
  const copy = lines.copyCellsFrom;
  lines.copyCellsFrom = function (source, from, to, length, reverse) {
    const combined = { ...this._combined };
    for (const key of Object.keys(source._combined)) {
      const column = Number(key);
      if (column >= from && column < from + length) combined[column - from + to] = source._combined[column]!;
    }
    copy.call(this, source, from, to, length, reverse);
    this._combined = combined;
  };
}

/** Gives a terminal the widths of this module. `allowProposedApi` must be on. */
export function useCharWidths(terminal: WidthTerminal): void {
  const printer = printerOf(terminal);
  let printing = false;
  terminal.unicode.register({
    version: 'mindal',
    wcwidth,
    charProperties(character, preceding) {
      const properties = charProperties(character, preceding);
      if (!printing || !(properties & JOINED)) return properties;
      const buffer = printer!._activeBuffer;
      if ((preceding & 6) === 4 && (properties & 6) === 2) {
        // The cell gets narrow: xterm.js would leave the cursor where it is.
        buffer.x--;
      } else if (buffer.x === 0) {
        // Nothing to join. xterm.js would give the character a cell of its own; this way it goes
        // before the row, where a write does nothing.
        buffer.x--;
        return 0;
      }
      return properties;
    },
  });
  terminal.unicode.activeVersion = 'mindal';
  if (!printer) return;
  const lineOf = ({ lines, ybase, y }: Printer['_activeBuffer']): BufferLine => lines.get(ybase + y)!;
  repairCopies(lineOf(printer._activeBuffer));

  // Where the cursor came by steps back, until the next character.
  let steppedBack = '';
  const place = ({ x, y }: Printer['_activeBuffer']): string => `${x},${y}`;
  /**
   * A program that takes an emoji with U+FE0F for one column (vim does) writes on over its second
   * half. xterm.js would erase it; this way it stays, in one column. Not after steps back over it:
   * these are as many as the program thinks there are, so it is the emoji that it writes over.
   */
  const keepHalf = (): void => {
    const buffer = printer._activeBuffer;
    const line = lineOf(buffer);
    const half = buffer.x;
    if (half === 0 || half >= line.length || line.getWidth(half - 1) !== 2 || place(buffer) === steppedBack) return;
    const text = line.getString(half - 1).replaceAll(String.fromCharCode(VS16), '');
    if (columnsOf(propertiesOf(text)) !== 1) return;
    line.set(half - 1, [line.getFg(half - 1), text, 1, text.charCodeAt(0)]);
    line.setCellFromCodepoint(half, 0, 1, printer._curAttrData);
  };
  for (const name of MOVES_BACK) {
    const move = printer[name];
    printer[name] = function (...parameters) {
      const done = move.apply(this, parameters);
      steppedBack = place(this._activeBuffer);
      return done;
    };
  }
  for (const name of ERASES) {
    const erase = printer[name];
    printer[name] = function (...parameters) {
      keepHalf();
      return erase.apply(this, parameters);
    };
  }

  // `mindal-host` turns the grapheme mode off before a character that stays out of the cell before
  // it, in a screen that it gives back. It holds for one character: no program can lose the mode.
  let apart = false;
  terminal.parser?.registerCsiHandler({ prefix: '?', final: 'l' }, ([mode]) => {
    apart ||= mode === 2027;
    return false;
  });

  const print = printer.print;
  printer.print = function (characters, start, end) {
    const buffer = this._activeBuffer;
    const line = lineOf(buffer);
    const last = line.length - 1;
    const wraps = this._coreService.decPrivateModes.wraparound;
    if (!wraps && end - start > 1 && buffer.x + 2 * (end - start) > last) {
      // Without the wrap a character may find no room at the edge: the next one must not join it.
      for (; start < end; start++) this.print(characters, start, start + 1);
      return;
    }
    // The cell that the next character may join: the one before the cursor. Without the wrap the
    // cursor stays on the last column, and it is that one when it has a character.
    let column = apart ? -1 : buffer.x - 1;
    if (apart) apart = false;
    else if (!wraps && column >= last - 1 && line.getString(last)) column = last;
    else if (column > 0 && line.getWidth(column) === 0) column--;
    // xterm.js joins only to a cell that ends at the cursor and can grow.
    const byHand = column >= 0 && (column + line.getWidth(column) > buffer.x || column === last && !wraps);
    let state = this._parser.precedingJoinState;
    if ((state === 0 || byHand || !wraps) && characters[start]! > 0xff) {
      // After an escape sequence xterm.js does not know what is before the cursor; the library looks.
      const text = column < 0 ? '' : line.getString(column);
      state = text.length > MAX_LOOKED_AT ? 0 : propertiesOf(text);
    }
    if (byHand) {
      for (; start < end; start++) {
        const next = charProperties(characters[start]!, state);
        if (!(next & JOINED)) break;
        const before = line.getWidth(column);
        const after = columnsOf(next) || before;
        if (after > before) continue;
        line.addCodepointToCell(column, characters[start]!, after);
        state = next;
        if (after < before) {
          line.setCellFromCodepoint(column + 1, 0, 1, this._curAttrData);
          buffer.x = column + 1;
          start++;
          break;
        }
      }
      if (start < end) {
        keepHalf();
        if (line.getWidth(column) === 1) state = propertiesOf(line.getString(column));
      }
    }
    if (!wraps && start < end && buffer.x >= last) {
      const next = charProperties(characters[start]!, state);
      if (!(next & JOINED)) {
        // It goes to the last column. A wide one has no room there, and then nothing changes.
        buffer.x = last;
        if (columnsOf(next) === 2) start++;
      }
    }
    steppedBack = '';
    this._parser.precedingJoinState = state;
    printing = true;
    try {
      print.call(this, characters, start, end);
    } finally {
      printing = false;
    }
  };
}
