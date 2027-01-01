// The window commands the app menu sends to the renderer, and their keyboard shortcuts per OS
// (the design doc's table), with the key matcher (`commandFor`). Shared by main (`menu.ts` builds
// the menu from it, `viewer-protocol.ts` matches a viewer frame's keys) and the renderer
// (`shortcuts.ts` lets these keys through xterm.js to the menu). The keys of the user's own commands
// are checked against the same table (`takenAccelerators`, `canonicalAccelerator`; the core and the
// CLI do it in `user-commands.ts`) and matched after it. No Electron or DOM here.
//
// Accelerators use Electron's syntax. macOS uses ⌘; Windows and Linux use Ctrl+Shift, Ctrl+Tab and
// Alt+N, because programs in the terminal need Ctrl+<letter> (like VS Code and Windows Terminal).
import type { UserCommand } from '../core/types';

/** The command channel: main → renderer, one `AppCommand` per menu click. */
export const COMMAND_CHANNEL = 'mindal:command';

export type CommandName =
  | 'session.new'
  | 'session.close'
  | 'session.reopen'
  | 'workspace.new'
  | 'session.next'
  | 'session.previous'
  | 'session.number'
  | 'session.nextAttention'
  | 'session.split'
  | 'pane.next'
  | 'pane.previous'
  | 'view.zoomIn'
  | 'view.zoomOut'
  | 'view.zoomReset'
  | 'settings.open';

/** A command of the shortcut table; `number` (1–9) is the session's position in the selected workspace. */
export interface TableCommand {
  command: CommandName;
  number?: number;
}

/**
 * What the menu and the keys send to the window's page: a command of the table, one of the user's own
 * by its name, or the settings file to add one (`commands.add`, the menu's item without any).
 */
export type AppCommand = TableCommand | { command: 'command.run'; name: string } | { command: 'commands.add' };

export interface Shortcut extends TableCommand {
  /** The menu item's label. */
  label: string;
  /** Accelerator on macOS. */
  mac: string;
  /** Accelerator on Windows and Linux. */
  other: string;
  /** More keys the window takes for the command (the menu shows only the first), per OS. */
  alternates?: { mac: readonly string[]; other: readonly string[] };
  /**
   * Off macOS the keys are the app's only while the window shows a split (as VS Code's split
   * terminal keys); otherwise the program in the terminal gets them (Alt+Left/Right are word
   * jumps in readline, zsh and fish).
   */
  splitOnly?: boolean;
}

export const SHORTCUTS: readonly Shortcut[] = [
  { command: 'session.new', label: 'New Session', mac: 'Cmd+T', other: 'Ctrl+Shift+T' },
  { command: 'workspace.new', label: 'New Workspace…', mac: 'Cmd+Shift+N', other: 'Ctrl+Shift+N' },
  { command: 'session.close', label: 'Close Session', mac: 'Cmd+W', other: 'Ctrl+Shift+W' },
  // The browsers' and VS Code's reopen key; off macOS Ctrl+Shift+T is New Session, so Alt is added.
  { command: 'session.reopen', label: 'Reopen Closed Session', mac: 'Cmd+Shift+T', other: 'Ctrl+Alt+Shift+T' },
  { command: 'session.next', label: 'Next Session', mac: 'Cmd+Shift+]', other: 'Ctrl+Tab' },
  { command: 'session.previous', label: 'Previous Session', mac: 'Cmd+Shift+[', other: 'Ctrl+Shift+Tab' },
  { command: 'session.nextAttention', label: 'Next Blocked or Done Session', mac: 'Cmd+J', other: 'Ctrl+Shift+J' },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    (n): Shortcut => ({ command: 'session.number', number: n, label: `Session ${n}`, mac: `Cmd+${n}`, other: `Alt+${n}` }),
  ),
  // The terminals' text size (not the sidebar's or the session bar's). Off macOS these take
  // Ctrl+=, Ctrl+- (readline's undo) and Ctrl+0 from the programs, as the specification asks.
  // Like VS Code, Zoom In takes Shift+= ("+") and the keypad's + too, Zoom Out the keypad's -.
  {
    command: 'view.zoomIn',
    label: 'Zoom In',
    mac: 'Cmd+=',
    other: 'Ctrl+=',
    alternates: { mac: ['Cmd+Shift+=', 'Cmd+numadd'], other: ['Ctrl+Shift+=', 'Ctrl+numadd'] },
  },
  { command: 'view.zoomOut', label: 'Zoom Out', mac: 'Cmd+-', other: 'Ctrl+-', alternates: { mac: ['Cmd+numsub'], other: ['Ctrl+numsub'] } },
  { command: 'view.zoomReset', label: 'Actual Size', mac: 'Cmd+0', other: 'Ctrl+0' },
  // Splits, with VS Code's split terminal keys: a new pane right of the selected session, and
  // the focus moved to the next / previous pane (wrapping around).
  { command: 'session.split', label: 'Split Session', mac: 'Cmd+\\', other: 'Ctrl+Shift+5' },
  { command: 'pane.next', label: 'Focus Next Pane', mac: 'Alt+Cmd+Right', other: 'Alt+Right', splitOnly: true },
  { command: 'pane.previous', label: 'Focus Previous Pane', mac: 'Alt+Cmd+Left', other: 'Alt+Left', splitOnly: true },
  // The settings window, with VS Code's keys: off macOS Ctrl+, is taken from the programs, as
  // VS Code takes it. The menu item opens the window itself (`menu.ts`); the main window's page
  // runs the key as `app.openSettings`.
  { command: 'settings.open', label: 'Settings…', mac: 'Cmd+,', other: 'Ctrl+,' },
];

/** Copy and paste (menu roles acting on the terminal's selection and the clipboard). */
export const COPY_ACCELERATOR = { mac: 'Cmd+C', other: 'Ctrl+Shift+C' } as const;
export const PASTE_ACCELERATOR = { mac: 'Cmd+V', other: 'Ctrl+Shift+V' } as const;
/** Reloading the window and its developer tools (Ctrl+R and Ctrl+I belong to the programs elsewhere). */
export const RELOAD_ACCELERATOR = { mac: 'Cmd+R', other: 'Ctrl+Shift+R' } as const;
export const DEVTOOLS_ACCELERATOR = { mac: 'Alt+Cmd+I', other: 'Ctrl+Shift+I' } as const;
/** Quitting the app (Ctrl+Q belongs to the programs on Windows and Linux, like Ctrl+W and Ctrl+M). */
export const QUIT_ACCELERATOR = { mac: 'Cmd+Q', other: 'Ctrl+Shift+Q' } as const;
/**
 * Toggle Full Screen on Windows and Linux (macOS: the menu role's own key). Not one of
 * `appAccelerators`: programs in the terminal get F11, the menu only what the page leaves unhandled.
 */
export const FULL_SCREEN_ACCELERATOR = 'F11';
/**
 * The key (`KeyboardEvent.key`) that renames the item selected in the sidebar while the sidebar has
 * the focus. Not one of `appAccelerators`: programs in the terminal get it.
 */
export const RENAME_KEY = { mac: 'Enter', other: 'F2' } as const;

/** The accelerator of `entry` on `platform` (a Node `process.platform` value). */
export function acceleratorFor(entry: { mac: string; other: string }, platform: string): string {
  return platform === 'darwin' ? entry.mac : entry.other;
}

/** Every key of a shortcut on `platform`: its accelerator (the menu's), then its alternates. */
export function shortcutAccelerators(shortcut: Shortcut, platform: string): string[] {
  const alternates = shortcut.alternates === undefined ? [] : platform === 'darwin' ? shortcut.alternates.mac : shortcut.alternates.other;
  return [acceleratorFor(shortcut, platform), ...alternates];
}

/**
 * Whether a shortcut's keys are the app's on `platform`: always, but for a `splitOnly` one off
 * macOS, which is the app's only while the window shows a split (`splitShown`).
 */
export function shortcutTaken(shortcut: Shortcut, platform: string, splitShown: boolean): boolean {
  return platform === 'darwin' || shortcut.splitOnly !== true || splitShown;
}

/**
 * Every app accelerator on `platform`: the shortcuts (alternates too), copy, paste, reload,
 * developer tools and quit. Without a split shown (`splitShown` false) the `splitOnly` keys are
 * left out off macOS; with it true, every key the menu may carry is listed.
 */
export function appAccelerators(platform: string, splitShown: boolean): string[] {
  return [
    ...SHORTCUTS.filter((shortcut) => shortcutTaken(shortcut, platform, splitShown)).flatMap((shortcut) => shortcutAccelerators(shortcut, platform)),
    ...[COPY_ACCELERATOR, PASTE_ACCELERATOR, RELOAD_ACCELERATOR, DEVTOOLS_ACCELERATOR, QUIT_ACCELERATOR].map((entry) => acceleratorFor(entry, platform)),
  ];
}

/**
 * The keys that Electron gives the roles of the macOS menu (`menuTemplate`, the items of its Window
 * menu included) which are not among `appAccelerators`: Hide, Hide Others, Undo, Redo, Cut, Select
 * All, Toggle Full Screen, Minimize.
 */
const MAC_ROLE_ACCELERATORS = ['Cmd+H', 'Cmd+Alt+H', 'Cmd+Z', 'Cmd+Shift+Z', 'Cmd+X', 'Cmd+A', 'Cmd+Ctrl+F', 'Cmd+M'] as const;

/**
 * Every key that Mindal takes itself on `platform`, so that no command of the user's may have it:
 * the app's (the pane keys too, whether a split is shown or not), those of the menu's roles, and off
 * macOS the sidebar's Rename key (Enter, macOS's, alone is no key of a command).
 */
export function takenAccelerators(platform: string): string[] {
  return [...appAccelerators(platform, true), ...(platform === 'darwin' ? MAC_ROLE_ACCELERATORS : [FULL_SCREEN_ACCELERATOR, RENAME_KEY.other])];
}

/** Checks a value received over IPC. */
export function isAppCommand(value: unknown): value is AppCommand {
  if (!value || typeof value !== 'object') return false;
  const { command, number, name } = value as Record<string, unknown>;
  if (command === 'command.run') return typeof name === 'string';
  if (command === 'commands.add') return true;
  if (!SHORTCUTS.some((s) => s.command === command)) return false;
  if (command === 'session.number') return typeof number === 'number' && Number.isInteger(number) && number >= 1 && number <= 9;
  return number === undefined;
}

/** The parts of a `KeyboardEvent` the matcher reads. */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  /** An input method composes a text: its keys (F7 for katakana) are its own. */
  isComposing?: boolean;
}

interface ParsedAccelerator {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** `KeyboardEvent.code` of the key (physical key, so Shift+] still matches `BracketRight`). */
  code: string;
  /** For a letter or one of `CHARACTER_CODES`: the lowercase character, matched against the layout's character (`key`). */
  char?: string;
}

/** The punctuation that layouts put on different keys, some on a letter's: found by its character, as a letter is. */
const CHARACTER_CODES: Record<string, string> = {
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
};

const NAMED_CODES: Record<string, string> = {
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '=': 'Equal',
  '-': 'Minus',
  // Electron's names of the keypad's + and -.
  numadd: 'NumpadAdd',
  numsub: 'NumpadSubtract',
  '\\': 'Backslash',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Tab: 'Tab',
  Enter: 'Enter',
  Space: 'Space',
};

/**
 * Parses an Electron accelerator such as `Ctrl+Shift+T`, `Cmd+Shift+]`, `Alt+1`, `Cmd+=`, `Ctrl+-`,
 * `Cmd+,`, `Cmd+numadd`, `Cmd+\`, `Alt+Right` or `F2`: one of the app's own table, or a canonical one
 * (`canonicalAccelerator`). An unknown name is not noticed here.
 */
export function parseAccelerator(accelerator: string): ParsedAccelerator {
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  let code: string;
  let char: string | undefined;
  if (/^[A-Z]$/i.test(key)) {
    code = `Key${key.toUpperCase()}`;
    char = key.toLowerCase();
  } else if (CHARACTER_CODES[key] !== undefined) {
    code = CHARACTER_CODES[key];
    char = key;
  } else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) code = key;
  else code = NAMED_CODES[key] ?? key;
  return {
    ctrl: mods.has('ctrl') || mods.has('control'),
    shift: mods.has('shift'),
    alt: mods.has('alt') || mods.has('option'),
    meta: mods.has('cmd') || mods.has('command') || mods.has('super') || mods.has('meta'),
    code,
    ...(char === undefined ? {} : { char }),
  };
}

/** The names of the modifiers in a user's key, lower-cased, as the canonical form writes them. */
const MODIFIER_NAMES: Record<string, string> = {
  cmd: 'Cmd',
  command: 'Cmd',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
};

/** The modifiers in the order of the canonical form. */
const MODIFIER_ORDER = ['Cmd', 'Ctrl', 'Alt', 'Shift'];

/** The keys with a name that a user's command may have. */
const KEY_NAMES = ['Up', 'Down', 'Left', 'Right', 'Tab', 'Enter', 'Space'];

/** A key as the canonical form writes it, or null when no command may have it. */
function canonicalKey(text: string): string | null {
  if (/^([a-z0-9]|f([1-9]|1[0-9]|2[0-4]))$/i.test(text)) return text.toUpperCase();
  if (/^[[\]=\-\\,./;'`]$/.test(text)) return text;
  return KEY_NAMES.find((name) => name.toLowerCase() === text.toLowerCase()) ?? null;
}

/**
 * A key as a person writes it (`cmd + shift + g`, `Option+Command+Up`) in the one form that keys
 * are compared in and that Electron takes as an accelerator: `Cmd+Shift+G`, `Cmd+Alt+Up`. Null when
 * it is no key: an unknown modifier or key name, a modifier given twice, no key at all. Unlike
 * `parseAccelerator`, which reads the app's own table, it lets nothing unknown through.
 */
export function canonicalAccelerator(text: string): string | null {
  const parts = text.split('+').map((part) => part.trim());
  const key = canonicalKey(parts.pop() ?? '');
  if (key === null) return null;
  const modifiers = new Set<string>();
  for (const part of parts) {
    const name = part.toLowerCase();
    if (!Object.hasOwn(MODIFIER_NAMES, name) || modifiers.has(MODIFIER_NAMES[name]!)) return null;
    modifiers.add(MODIFIER_NAMES[name]!);
  }
  return [...MODIFIER_ORDER.filter((name) => modifiers.has(name)), key].join('+');
}

/**
 * Whether the event's key is the accelerator's key. A letter or one of `, . / ; ' \`` matches the
 * character the layout gives (AZERTY's Cmd+Z is on the `KeyW` key and its `,` on `KeyM`; Dvorak's
 * `Comma` key gives `w`, so that Cmd+key is Cmd+W only), and the physical key only when the layout
 * gives a letter of another script (a Cyrillic layout gives U+0446 on the `KeyW` key, so that
 * Cmd+key is Cmd+W) or, for the punctuation, a dead key (US International's `'`). Two cases where the character says nothing about the key:
 * - Alt on macOS makes another character of it (Alt+G types `©`, Alt+S `ß`, Alt+E waits for a
 *   second key): the physical key counts then, unless a Latin letter was typed (for punctuation:
 *   any ASCII character). Elsewhere Ctrl+Alt is AltGr, and a symbol that it types on one of these keys
 *   is the program's. For the keys of the user's commands `typesAnother` says so of the other keys too.
 * - Shift makes another character of the punctuation (Shift+, types `<`): the physical key alone
 *   counts, unless a Latin letter is on it.
 * Digits, brackets, `=`, `-`, `\`, the arrows, the keypad's + and -, Tab, Enter and Space match the
 * physical key (Shift changes their character).
 */
function matchesKey(event: KeyLike, a: ParsedAccelerator, platform: string): boolean {
  if (a.char === undefined) return event.code === a.code;
  const key = event.key.toLowerCase();
  const letter = /^[a-z]$/.test(key);
  const punctuation = !/^[a-z]$/.test(a.char);
  if (punctuation && a.shift) return event.code === a.code && !letter;
  if (key === a.char) return true;
  if (event.code !== a.code || letter) return false;
  if (/^\p{L}$/u.test(key) || (punctuation && key === 'dead')) return true;
  return platform === 'darwin' && a.alt && !(punctuation && /^[!-~]$/.test(key));
}

/** True when the event is exactly this accelerator (same modifiers, same key) on `platform`. */
export function matchesAccelerator(event: KeyLike, accelerator: string, platform: string): boolean {
  const a = parseAccelerator(accelerator);
  return (
    matchesKey(event, a, platform) &&
    event.ctrlKey === a.ctrl &&
    event.shiftKey === a.shift &&
    event.altKey === a.alt &&
    event.metaKey === a.meta
  );
}

/**
 * Whether the held Shift may be what the layout needs to type one of `CHARACTER_CODES` (German Shift+7
 * types `/`, AZERTY's Shift with the `Comma` key `.`). Not on the character's own key of the US layout
 * (with Cmd or Ctrl macOS may leave Shift out of the character: Cmd+Shift+/ types `/`), not with Alt on
 * macOS, whose characters say nothing about the key, and not on the keypad.
 */
function typesWithShift(event: KeyLike, platform: string): boolean {
  if (!event.shiftKey || !Object.hasOwn(CHARACTER_CODES, event.key) || CHARACTER_CODES[event.key] === event.code) return false;
  return !(platform === 'darwin' && event.altKey) && !event.code.startsWith('Numpad');
}

/**
 * Whether a press with Ctrl+Alt off macOS, which is AltGr, types a character other than that of the
 * accelerator's key: it is the program's then (German AltGr+7 types `{`, Polish AltGr+A `ą`). For every
 * key of a user's command that types something: letters, digits, `[ ] = - \`, the punctuation and
 * Space. Two characters are the key's own too: a letter of another script than Latin (a Cyrillic layout
 * gives U+043F on the `KeyG` key), and with Shift anything on a key without a letter, as each layout
 * has its own there (Shift+7 types `&` or `/`). A dead key types nothing yet.
 */
function typesAnother(event: KeyLike, accelerator: string, platform: string): boolean {
  if (platform === 'darwin' || !event.ctrlKey || !event.altKey || !/^.$/u.test(event.key)) return false;
  const name = accelerator.slice(accelerator.lastIndexOf('+') + 1).toLowerCase();
  if (event.shiftKey && !/^[a-z]$/.test(name)) return false;
  if (/^\p{L}$/u.test(event.key) && !/^\p{Script=Latin}$/u.test(event.key)) return false;
  return event.key.toLowerCase() !== (name === 'space' ? ' ' : name);
}

/**
 * The one of the user's keys (canonical accelerators) that the event is, or null. Mindal's own keys
 * are asked for before (`commandFor`). A press that types another character with AltGr is none
 * (`typesAnother`). An exact match (`matchesAccelerator`) wins; without one, a Shift
 * that the layout needs for a punctuation character does not count, so that `Ctrl+/` can be pressed on
 * a German layout (Shift+7) unless `Ctrl+Shift+7` is a key of the user's too.
 */
export function fittingAccelerator(event: KeyLike, accelerators: readonly string[], platform: string): string | null {
  const exact = accelerators.find((accelerator) => matchesAccelerator(event, accelerator, platform) && !typesAnother(event, accelerator, platform));
  if (exact !== undefined) return exact;
  if (!typesWithShift(event, platform)) return null;
  // Field by field: a spread of a KeyboardEvent copies none of them.
  const { key, code, ctrlKey, altKey, metaKey } = event;
  const unshifted: KeyLike = { key, code, ctrlKey, altKey, metaKey, shiftKey: false };
  return accelerators.find((accelerator) => parseAccelerator(accelerator).char === key && matchesAccelerator(unshifted, accelerator, platform)) ?? null;
}

/** The user's own command that a key runs, or null; Mindal's own keys are asked for before. */
export function userCommandFor(event: KeyLike, commands: readonly UserCommand[], platform: string): UserCommand | null {
  if (event.isComposing === true) return null;
  const key = fittingAccelerator(event, commands.flatMap((command) => command.key ?? []), platform);
  return key === null ? null : (commands.find((command) => command.key === key) ?? null);
}

/**
 * The menu command of a key (the design doc's shortcut table, then the user's own `commands`), or
 * null. Off macOS the pane keys (Alt+Left/Right) are commands only while the window shows a split
 * (`splitShown`).
 */
export function commandFor(event: KeyLike, platform: string, splitShown = false, commands: readonly UserCommand[] = []): AppCommand | null {
  const shortcut = SHORTCUTS.find(
    (s) => shortcutTaken(s, platform, splitShown) && shortcutAccelerators(s, platform).some((accelerator) => matchesAccelerator(event, accelerator, platform)),
  );
  if (!shortcut) {
    const own = userCommandFor(event, commands, platform);
    return own && { command: 'command.run', name: own.name };
  }
  return shortcut.number === undefined ? { command: shortcut.command } : { command: shortcut.command, number: shortcut.number };
}
