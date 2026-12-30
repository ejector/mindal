// The colours of a program's terminal in an xterm.js without a window: `screen-check.ts` compares
// the ones of `mindal-host` with it. xterm.js answers no colour query (OSC 4, 10, 11, 12) by itself
// and its serializer writes no colours.
import type { QueryParser } from '../src/core/terminal-queries';
import { ANSI_COLOR_KEYS, DARK_THEME, ansiColor, type TerminalTheme } from '../src/core/terminal-theme';

/** OSC 10/11/12 address the foreground, background and cursor colour, in that order. */
type Special = 0 | 1 | 2;
const SPECIAL_COUNT = 3;

type Rgb = readonly [number, number, number];

function hexRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** The 256-colour palette of a theme: its ANSI colours (xterm.js's where it sets none), then xterm.js's cube and greys. */
function defaultPalette(theme: TerminalTheme): Rgb[] {
  const colors: Rgb[] = ANSI_COLOR_KEYS.map((key) => hexRgb(ansiColor(theme, key)));
  const steps = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];
  for (let i = 0; i < 216; i++) colors.push([steps[Math.floor(i / 36) % 6]!, steps[Math.floor(i / 6) % 6]!, steps[i % 6]!]);
  for (let i = 0; i < 24; i++) {
    const c = 8 + i * 10;
    colors.push([c, c, c]);
  }
  return colors;
}

function defaultSpecial(theme: TerminalTheme): Rgb[] {
  return [hexRgb(theme.foreground), hexRgb(theme.background), hexRgb(theme.cursor)];
}

/** An X11 colour spec as xterm.js parses it (`rgb:h/h/h` with 1-4 digits, `#RGB` … `#RRRRGGGGBBBB`), or undefined. */
export function parseColorSpec(spec: string): Rgb | undefined {
  const low = spec.toLowerCase();
  const rgb = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/.exec(low);
  if (rgb) {
    const [, r, g, b] = rgb as unknown as [string, string, string, string];
    if (r.length !== g.length || g.length !== b.length) return undefined;
    const max = 16 ** r.length - 1;
    return [r, g, b].map((c) => Math.round((parseInt(c, 16) / max) * 255)) as unknown as Rgb;
  }
  const hash = /^#([\da-f]+)$/.exec(low);
  if (hash && [3, 6, 9, 12].includes(hash[1]!.length)) {
    const digits = hash[1]!;
    const width = digits.length / 3;
    return [0, 1, 2].map((i) => {
      const c = parseInt(digits.slice(width * i, width * (i + 1)), 16);
      return width === 1 ? c << 4 : width === 2 ? c : width === 3 ? c >> 4 : c >> 8;
    }) as unknown as Rgb;
  }
  return undefined;
}

function sameRgb(a: Rgb, b: Rgb): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** The reply form of a colour: `rgb:rrrr/gggg/bbbb`, as xterm.js reports it. */
export function rgbReply(color: Rgb): string {
  return 'rgb:' + color.map((c) => c.toString(16).padStart(2, '0').repeat(2)).join('/');
}

/** The ESC \ string terminator: xterm.js ends its colour replies with it (the handler does not see the query's). */
const ST = '\x1b\\';

/**
 * A session's colours as the program sees them: the active theme's (with xterm.js's palette where
 * the theme sets no ANSI colours), changed by the program's own OSC 4/10/11/12 sets and restored by
 * OSC 104/110/111/112. Only the program's sets are kept: a colour it never set follows the theme,
 * also when the theme changes.
 */
export class TerminalColors {
  /** Palette colours the program set, by index. */
  private readonly palette = new Map<number, Rgb>();
  /** Foreground, background and cursor colours the program set, by `Special`. */
  private readonly special = new Map<number, Rgb>();

  /** `theme`: the active theme, asked for at each query. */
  constructor(private readonly theme: () => TerminalTheme = () => DARK_THEME) {}

  /** OSC 4 `index;spec` pairs: sets each colour, or returns its report for a `?` spec. */
  indexed(data: string): string[] {
    const replies: string[] = [];
    const slots = data.split(';');
    let defaults: Rgb[] | undefined;
    for (let i = 0; i + 1 < slots.length; i += 2) {
      const index = /^\d+$/.test(slots[i]!) ? Number(slots[i]) : -1;
      if (index < 0 || index > 255) continue;
      const spec = slots[i + 1]!;
      if (spec === '?') {
        defaults ??= defaultPalette(this.theme());
        replies.push(`\x1b]4;${index};${rgbReply(this.palette.get(index) ?? defaults[index]!)}${ST}`);
      } else this.set(this.palette, index, spec);
    }
    return replies;
  }

  /** OSC 10/11/12 (`first`): each `;` slot addresses the next colour; a `?` slot returns its report. */
  dynamic(first: Special, data: string): string[] {
    const replies: string[] = [];
    data.split(';').forEach((spec, i) => {
      const which = first + i;
      if (which >= SPECIAL_COUNT) return;
      if (spec === '?') replies.push(`\x1b]${10 + which};${rgbReply(this.special.get(which) ?? defaultSpecial(this.theme())[which]!)}${ST}`);
      else this.set(this.special, which, spec);
    });
    return replies;
  }

  /** OSC 104: restores the listed palette colours, or all of them without a list. */
  restoreIndexed(data: string): void {
    if (data === '') {
      this.palette.clear();
      return;
    }
    for (const index of data.split(';').filter((s) => /^\d+$/.test(s)).map(Number)) this.palette.delete(index);
  }

  /** OSC 110/111/112: restores the foreground, background or cursor colour. */
  restoreDynamic(which: Special): void {
    this.special.delete(which);
  }

  /**
   * The sequences that give the window's terminal these colours: restores of every colour (OSC 104,
   * 110, 111, 112: a resynced window may hold older ones), then sets of the colours that differ from
   * the theme's. A window snapshot starts with them, as addon-serialize writes no colours.
   */
  windowSequences(): string {
    let out = `\x1b]104${ST}\x1b]110${ST}\x1b]111${ST}\x1b]112${ST}`;
    const theme = this.theme();
    const palette = defaultPalette(theme);
    const changed = [...this.palette]
      .sort(([a], [b]) => a - b)
      .flatMap(([i, color]) => (sameRgb(color, palette[i]!) ? [] : [`${i};${rgbReply(color)}`]));
    if (changed.length > 0) out += `\x1b]4;${changed.join(';')}${ST}`;
    const special = defaultSpecial(theme);
    for (let i = 0; i < SPECIAL_COUNT; i++) {
      const color = this.special.get(i);
      if (color && !sameRgb(color, special[i]!)) out += `\x1b]${10 + i};${rgbReply(color)}${ST}`;
    }
    return out;
  }

  private set(colors: Map<number, Rgb>, index: number, spec: string): void {
    const color = parseColorSpec(spec);
    if (color) colors.set(index, color);
  }
}

/**
 * Answers the colour queries with the terminal's colours over the active theme (`theme`); xterm.js
 * answers the other queries on its own (its `onData`).
 */
export function answerColorQueries(parser: QueryParser, reply: (data: string) => void, theme: () => TerminalTheme = () => DARK_THEME): TerminalColors {
  const colors = new TerminalColors(theme);
  const send = (replies: string[]): boolean => {
    for (const data of replies) reply(data);
    return true;
  };
  parser.registerOscHandler(4, (data) => send(colors.indexed(data)));
  ([10, 11, 12] as const).forEach((ident) => parser.registerOscHandler(ident, (data) => send(colors.dynamic((ident - 10) as Special, data))));
  parser.registerOscHandler(104, (data) => {
    colors.restoreIndexed(data);
    return true;
  });
  ([110, 111, 112] as const).forEach((ident) =>
    parser.registerOscHandler(ident, () => {
      colors.restoreDynamic((ident - 110) as Special);
      return true;
    }),
  );
  return colors;
}
