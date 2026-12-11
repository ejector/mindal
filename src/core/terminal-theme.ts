// The terminal's colour themes: the built-in `dark` (Mindal's colours before themes were a
// setting) and `light`, and theme files (`<data folder>/themes/<name>.json`, xterm.js theme keys).
// The core resolves `terminal.theme` into a `TerminalTheme` (`settings.ts`); main answers colour
// queries from it (`terminal-queries.ts`) and the window gives it to xterm.js. No Node APIs: the
// renderer imports this module too.

/** The 16 ANSI colours' keys, in palette order (xterm.js's `ITheme` names). */
export const ANSI_COLOR_KEYS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

export type AnsiColorKey = (typeof ANSI_COLOR_KEYS)[number];

/**
 * A terminal's colours: `#rrggbb`, lower-case. An ANSI colour the theme does not set is
 * xterm.js's default one.
 */
export type TerminalTheme = {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  /** The character under a block cursor; xterm.js's default (the background) when not set. */
  cursorAccent?: string;
  /** Selected text; xterm.js's default (the text's own colour) when not set. */
  selectionForeground?: string;
} & Partial<Record<AnsiColorKey, string>>;

/** `terminal.theme: dark`: the colours Mindal always had (VS Code's Dark+ terminal), xterm.js's palette. */
export const DARK_THEME: TerminalTheme = {
  background: '#1e1e1e',
  foreground: '#cccccc',
  cursor: '#cccccc',
  selectionBackground: '#264f78',
};

/** `terminal.theme: light`: VS Code's Light+ terminal colours, with its palette (readable on white). */
export const LIGHT_THEME: TerminalTheme = {
  background: '#ffffff',
  foreground: '#333333',
  cursor: '#333333',
  selectionBackground: '#add6ff',
  black: '#000000',
  red: '#cd3131',
  green: '#00bc00',
  yellow: '#949800',
  blue: '#0451a5',
  magenta: '#bc05bc',
  cyan: '#0598bc',
  white: '#555555',
  brightBlack: '#666666',
  brightRed: '#cd3131',
  brightGreen: '#14ce14',
  brightYellow: '#b5ba00',
  brightBlue: '#0451a5',
  brightMagenta: '#bc05bc',
  brightCyan: '#0598bc',
  brightWhite: '#a5a5a5',
};

/** The themes `terminal.theme` names without a file. */
export const BUILT_IN_THEMES: Readonly<Record<string, TerminalTheme>> = { dark: DARK_THEME, light: LIGHT_THEME };

/** The built-in theme of that name, or undefined (a theme file's name). */
export function builtInTheme(name: string): TerminalTheme | undefined {
  return Object.hasOwn(BUILT_IN_THEMES, name) ? BUILT_IN_THEMES[name] : undefined;
}

/** The keys a theme file may hold. */
const THEME_KEYS: readonly string[] = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', 'selectionForeground', ...ANSI_COLOR_KEYS];

/** A colour as a theme keeps it: `#rgb` / `#rrggbb` (any case) as `#rrggbb` lower-case, else undefined. */
export function themeColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const low = value.toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(low)) return low;
  if (/^#[0-9a-f]{3}$/.test(low)) return `#${[...low.slice(1)].map((c) => c + c).join('')}`;
  return undefined;
}

/**
 * A theme file's colours (`text`: its JSON). `theme` is null when the file is no JSON object (the
 * caller uses `dark`). Otherwise each known key with a colour is used; an unknown key or a wrong
 * colour is a problem in `errors` (as `<key>: …`), and that colour keeps its default. A key the
 * file leaves out: the background, the text and the selection are `dark`'s, the cursor is the
 * text's colour, an ANSI colour xterm.js's.
 */
export function parseThemeFile(text: string): { theme: TerminalTheme | null; errors: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { theme: null, errors: [`not valid JSON (${(error as Error).message})`] };
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { theme: null, errors: ['the file must be a JSON object of colours (like {"background": "#ffffff"})'] };
  }
  const errors: string[] = [];
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    if (!THEME_KEYS.includes(key)) {
      errors.push(`unknown key ${key}`);
      continue;
    }
    const color = themeColor(value);
    if (color === undefined) {
      errors.push(`${key} must be a hex colour "#rgb" or "#rrggbb"; its default is used`);
      continue;
    }
    colors[key] = color;
  }
  const foreground = colors.foreground ?? DARK_THEME.foreground;
  const theme: TerminalTheme = {
    ...colors,
    background: colors.background ?? DARK_THEME.background,
    foreground,
    cursor: colors.cursor ?? foreground,
    selectionBackground: colors.selectionBackground ?? DARK_THEME.selectionBackground,
  };
  return { theme, errors };
}
