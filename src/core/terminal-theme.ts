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

/** xterm.js's default 16 ANSI colours, in palette order: what a theme that sets none shows. */
export const XTERM_ANSI_COLORS: readonly string[] = [
  '#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
  '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec',
];

/** The ANSI colour `key` of a theme as the terminal shows it: the theme's, else xterm.js's default. */
export function ansiColor(theme: TerminalTheme, key: AnsiColorKey): string {
  return theme[key] ?? XTERM_ANSI_COLORS[ANSI_COLOR_KEYS.indexOf(key)]!;
}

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

/** A theme file's `base`: the built-in theme its missing and wrong colours come from. */
export type ThemeBase = 'dark' | 'light';

/** The colour keys a theme file may hold (besides `base`). */
const THEME_KEYS: readonly string[] = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', 'selectionForeground', ...ANSI_COLOR_KEYS];

/** A colour as a theme keeps it: `#rgb` / `#rrggbb` (any case) as `#rrggbb` lower-case, else undefined. */
export function themeColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const low = value.toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(low)) return low;
  if (/^#[0-9a-f]{3}$/.test(low)) return `#${[...low.slice(1)].map((c) => c + c).join('')}`;
  return undefined;
}

/** The relative luminance (WCAG, 0 black … 1 white) of a `#rrggbb` colour. */
export function relativeLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const channel = (c: number): number => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 0xff) + 0.7152 * channel((n >> 8) & 0xff) + 0.0722 * channel(n & 0xff);
}

/** Whether the theme's background is light (WCAG relative luminance above 0.5). */
export function isLightTheme(theme: TerminalTheme): boolean {
  return relativeLuminance(theme.background) > 0.5;
}

/**
 * A theme file's colours (`text`: its JSON). `theme` is null when the file is no JSON object (the
 * caller uses `dark`). Otherwise each known key with a colour is used; an unknown key or a wrong
 * colour is a problem in `errors` (as `<key>: …`). The colours the file leaves out or gets wrong
 * come from its base: `"base": "dark"` or `"base": "light"`, else `light` when the file's
 * background is light (relative luminance above 0.5) and `dark` otherwise. The cursor the file
 * leaves out is its text's colour.
 */
export function parseThemeFile(text: string): { theme: TerminalTheme | null; base: ThemeBase; errors: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { theme: null, base: 'dark', errors: [`not valid JSON (${(error as Error).message})`] };
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { theme: null, base: 'dark', errors: ['the file must be a JSON object of colours (like {"background": "#ffffff"})'] };
  }
  const problems: (string | { wrong: string })[] = [];
  const colors: Record<string, string> = {};
  let named: ThemeBase | undefined;
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    if (key === 'base') {
      if (value === 'dark' || value === 'light') named = value;
      else problems.push({ wrong: 'base' });
      continue;
    }
    if (!THEME_KEYS.includes(key)) {
      problems.push(`unknown key ${key}`);
      continue;
    }
    const color = themeColor(value);
    if (color === undefined) {
      problems.push({ wrong: key });
      continue;
    }
    colors[key] = color;
  }
  const base: ThemeBase = named ?? (colors.background !== undefined && relativeLuminance(colors.background) > 0.5 ? 'light' : 'dark');
  const errors = problems.map((p) => {
    if (typeof p === 'string') return p;
    if (p.wrong === 'base') return `base must be "dark" or "light"; the ${base} theme is the base`;
    return `${p.wrong} must be a hex colour "#rgb" or "#rrggbb"; the ${base} theme's is used`;
  });
  const fallback = base === 'light' ? LIGHT_THEME : DARK_THEME;
  const theme: TerminalTheme = { ...fallback, ...colors, cursor: colors.cursor ?? colors.foreground ?? fallback.cursor };
  return { theme, base, errors };
}
