// The app's keyboard shortcuts in the window. `commandFor` finds the menu command of a key: the
// window runs it and cancels the key, so neither the program in the terminal nor the menu's own
// accelerator acts on it as well (Electron gives the menu only the keys the page left unhandled).
// The terminal's key handler asks `isAppShortcut`: xterm.js neither sends those keys to the
// program nor cancels them, so the rest (copy, paste, ⌘Q…) reach the menu. No DOM here
// (unit-tested with plain objects). Also: the bytes of keys the terminal sends itself
// (Shift+Enter), and which input flashes the lock line.
import { appAccelerators, shortcutAccelerators, shortcutTaken, SHORTCUTS, type AppCommand } from '../preload/commands';
import { FOCUS_REPORTS, UNLOCK_KEY } from '../preload/messages';

/** The parts of a `KeyboardEvent` the matcher reads. */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

interface ParsedAccelerator {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** `KeyboardEvent.code` of the key (physical key, so Shift+] still matches `BracketRight`). */
  code: string;
  /** For a letter or `,`: the lowercase character, matched against the layout's character (`key`). */
  char?: string;
}

const NAMED_CODES: Record<string, string> = {
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '=': 'Equal',
  '-': 'Minus',
  // Electron's names of the keypad's + and -.
  numadd: 'NumpadAdd',
  numsub: 'NumpadSubtract',
  '\\': 'Backslash',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Tab: 'Tab',
  Enter: 'Enter',
  Space: 'Space',
};

/**
 * Parses an Electron accelerator such as `Ctrl+Shift+T`, `Cmd+Shift+]`, `Alt+1`, `Cmd+=`, `Ctrl+-`,
 * `Cmd+,`, `Cmd+numadd`, `Cmd+\`, `Alt+Right` or `F2`.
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
  } else if (key === ',') {
    code = 'Comma';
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

/**
 * Whether the event's key is the accelerator's key. A letter or `,` matches the character the
 * layout gives (AZERTY's Cmd+Z is on the `KeyW` key and its `,` on `KeyM`; Dvorak's `Comma` key
 * gives `w`, so that Cmd+key is Cmd+W only), and the physical key only when the layout gives a
 * letter of another script (a Cyrillic layout gives U+0446 on the `KeyW` key, so that Cmd+key is
 * Cmd+W). Digits, brackets, `=`, `-`, `\`, the arrows, the keypad's + and - and Tab match the
 * physical key (Shift changes their character).
 */
function matchesKey(event: KeyLike, a: ParsedAccelerator): boolean {
  if (a.char === undefined) return event.code === a.code;
  const key = event.key.toLowerCase();
  if (key === a.char) return true;
  return /^\p{L}$/u.test(key) && !/^[a-z]$/.test(key) && event.code === a.code;
}

/** True when the event is exactly this accelerator (same modifiers, same key). */
export function matchesAccelerator(event: KeyLike, accelerator: string): boolean {
  const a = parseAccelerator(accelerator);
  return (
    matchesKey(event, a) &&
    event.ctrlKey === a.ctrl &&
    event.shiftKey === a.shift &&
    event.altKey === a.alt &&
    event.metaKey === a.meta
  );
}

/**
 * True when the key belongs to the app, not the program in the terminal: on macOS every ⌘ key
 * (the menu's shortcuts, copy/paste, Quit, Hide…; programs never get ⌘), elsewhere exactly the
 * app's accelerators; the pane keys (Alt+Left/Right) only while the window shows a split
 * (`splitShown`).
 */
export function isAppShortcut(event: KeyLike, platform: string, splitShown = false): boolean {
  if (platform === 'darwin' && event.metaKey) return true;
  return appAccelerators(platform, splitShown).some((accelerator) => matchesAccelerator(event, accelerator));
}

/**
 * The menu command of a key (the design doc's shortcut table), or null. Off macOS the pane keys
 * (Alt+Left/Right) are commands only while the window shows a split (`splitShown`).
 */
export function commandFor(event: KeyLike, platform: string, splitShown = false): AppCommand | null {
  const shortcut = SHORTCUTS.find(
    (s) => shortcutTaken(s, platform, splitShown) && shortcutAccelerators(s, platform).some((accelerator) => matchesAccelerator(event, accelerator)),
  );
  if (!shortcut) return null;
  return shortcut.number === undefined ? { command: shortcut.command } : { command: shortcut.command, number: shortcut.number };
}

/** The key that renames the item selected in the sidebar while the sidebar has focus. */
export function isRenameKey(event: KeyLike, platform: string): boolean {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
  return platform === 'darwin' ? event.key === 'Enter' : event.key === 'F2';
}

/**
 * What Shift+Enter sends to the program: ESC CR. Claude Code reads these bytes as "new line" in
 * its prompt; they are what its `/terminal-setup` makes VS Code's terminal send for Shift+Enter
 * (`workbench.action.terminal.sendSequence` with `"\u001b\r"`). xterm.js 6 has no kitty keyboard
 * protocol, through which Ghostty, Kitty and iTerm2 report Shift+Enter, and on its own sends `\r`.
 */
export const SHIFT_ENTER_INPUT = '\x1b\r';

/** The parts of a key event `keyInput` reads. */
export interface KeyInputEvent extends KeyLike {
  type: string;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * The bytes the terminal sends for a key instead of xterm.js's own, or null to leave the key to
 * xterm.js. Only Shift+Enter (no Ctrl, Alt or Meta; NumpadEnter too) on keydown and keypress
 * (xterm.js sends on either; keyup sends nothing), and not while an IME composes (an IME may
 * commit with Shift+Enter).
 */
export function keyInput(event: KeyInputEvent): string | null {
  if (event.type !== 'keydown' && event.type !== 'keypress') return null;
  if (event.isComposing === true || event.keyCode === 229) return null;
  if (event.key !== 'Enter' || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return null;
  return SHIFT_ENTER_INPUT;
}

/** A mouse report: X10/normal (`ESC [ M` + 3 bytes) or SGR (`ESC [ <` b;x;y `M`/`m`). */
const MOUSE_REPORT = /^(\x1b\[(M[\s\S]{3}|<\d+;\d+;\d+[Mm]))+$/;

/**
 * Whether input the terminal produced in a locked session flashes the lock line: not Enter
 * (it unlocks instead), focus reports or mouse reports (a program's mouse tracking would make
 * it flicker on every move).
 */
export function flashesLockLine(data: string): boolean {
  return data !== UNLOCK_KEY && !FOCUS_REPORTS.includes(data) && !MOUSE_REPORT.test(data);
}
