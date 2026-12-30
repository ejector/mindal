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
}

interface BufferLine {
  getWidth(column: number): number;
  getString(column: number): string;
  copyCellsFrom(source: BufferLine, from: number, to: number, length: number, reverse: boolean): void;
  /** The text of the cells that hold more than one character, by column. */
  _combined: Record<number, string>;
}

/** The parts of xterm.js's internals that print. xterm.js is pinned to an exact version. */
interface Printer {
  print(characters: Uint32Array, start: number, end: number): void;
  _parser: { precedingJoinState: number };
  _activeBuffer: { x: number; y: number; ybase: number; lines: { get(row: number): BufferLine | undefined } };
}

function printerOf(terminal: object): Printer | null {
  const printer = (terminal as { _core?: { _inputHandler?: Partial<Printer> } })._core?._inputHandler;
  return typeof printer?.print === 'function' && printer._parser && printer._activeBuffer ? (printer as Printer) : null;
}

/** What `charProperties` gave for the last character in the cell before the cursor; 0 when it is empty. */
function cellBefore({ x, y, ybase, lines }: Printer['_activeBuffer']): number {
  const line = lines.get(ybase + y);
  if (!line || x === 0) return 0;
  let properties = 0;
  for (const character of line.getString(line.getWidth(x - 1) === 0 ? x - 2 : x - 1)) {
    properties = charProperties(character.codePointAt(0)!, properties);
  }
  return properties;
}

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
  repairCopies(printer._activeBuffer.lines.get(0));
  const print = printer.print;
  printer.print = function (characters, start, end) {
    // After an escape sequence xterm.js does not know what is before the cursor; the library looks.
    if (this._parser.precedingJoinState === 0 && characters[start]! > 0xff) this._parser.precedingJoinState = cellBefore(this._activeBuffer);
    printing = true;
    try {
      print.call(this, characters, start, end);
    } finally {
      printing = false;
    }
  };
}
