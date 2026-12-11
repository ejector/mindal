// Replies to a program's terminal queries. Main's headless terminal answers every query: device
// attributes (DA1, DA2), status and cursor position reports (DSR), mode and setting reports
// (DECRQM, DECRQSS) on its own, and the colour queries (OSC 4, 10, 11, 12) through
// `answerColorQueries`, with the active theme's colours (`terminal.theme`). So a query gets its
// reply whether or not the window shows the session and whether or not an agent locked it. The
// window's xterm.js swallows the same queries (`swallowQueries`), so a shown session gets exactly
// one reply. Colours a program set reach the window with its snapshot
// (`TerminalColors.windowSequences`).
// No Node APIs and no xterm imports: the renderer imports this module too.
import { ANSI_COLOR_KEYS, DARK_THEME, type TerminalTheme } from './terminal-theme';

/** The `dark` theme's colours, the window's before themes were a setting (`DARK_THEME`). */
export const TERMINAL_THEME = DARK_THEME;

/** The part of an xterm.js (or @xterm/headless) parser this module uses. */
export interface QueryParser {
  registerCsiHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (params: (number | number[])[]) => boolean,
  ): unknown;
  registerDcsHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (data: string, params: (number | number[])[]) => boolean,
  ): unknown;
  registerOscHandler(ident: number, callback: (data: string) => boolean): unknown;
}

/** The CSI queries xterm.js answers. */
const CSI_QUERIES = [
  { final: 'c' }, // DA1
  { prefix: '>', final: 'c' }, // DA2
  { final: 'n' }, // DSR: status, cursor position
  { prefix: '?', final: 'n' }, // DEC DSR: cursor position
  { intermediates: '$', final: 'p' }, // DECRQM, ANSI modes
  { prefix: '?', intermediates: '$', final: 'p' }, // DECRQM, DEC modes
];

/** The DCS queries xterm.js answers. */
const DCS_QUERIES = [{ intermediates: '$', final: 'q' }]; // DECRQSS

/** OSC 10/11/12 address the foreground, background and cursor colour, in that order. */
type Special = 0 | 1 | 2;
const SPECIAL_COUNT = 3;

type Rgb = readonly [number, number, number];

function hexRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** xterm.js's default 16 ANSI colours. */
const XTERM_ANSI = [
  '#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
  '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec',
];

/** The 256-colour palette of a theme: its ANSI colours (xterm.js's where it sets none), then xterm.js's cube and greys. */
function defaultPalette(theme: TerminalTheme): Rgb[] {
  const colors: Rgb[] = ANSI_COLOR_KEYS.map((key, i) => hexRgb(theme[key] ?? XTERM_ANSI[i]!));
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

/** Whether an OSC 4/10/11/12 sequence queries a colour (a `?` spec). */
function isColorQuery(ident: number, data: string): boolean {
  const slots = data.split(';');
  if (ident === 4) return slots.some((spec, i) => i % 2 === 1 && spec === '?');
  return slots.slice(0, SPECIAL_COUNT - (ident - 10)).includes('?');
}

/**
 * Main: answers the colour queries with the session's colours over the active theme (`theme`;
 * `reply` writes to the program); the headless terminal answers the other queries on its own (its
 * `onData`).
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

/**
 * The window: its xterm.js answers no query, main does (see above). A colour sequence that queries
 * is dropped whole, so a set in the same sequence (`OSC 10;?;#000000`, rare) does not change the
 * window's colours; other colour sets still do.
 */
export function swallowQueries(parser: QueryParser): void {
  for (const id of CSI_QUERIES) parser.registerCsiHandler(id, () => true);
  for (const id of DCS_QUERIES) parser.registerDcsHandler(id, () => true);
  for (const ident of [4, 10, 11, 12]) parser.registerOscHandler(ident, (data) => isColorQuery(ident, data));
}
