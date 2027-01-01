// The app's keyboard shortcuts in the window. `commandFor` finds the menu command of a key: the
// window runs it and cancels the key, so neither the program in the terminal nor the menu's own
// accelerator acts on it as well (Electron gives the menu only the keys the page left unhandled).
// The terminal's key handler asks `isAppShortcut`: xterm.js neither sends those keys to the
// program nor cancels them, so the rest (copy, paste, ⌘Q…) reach the menu. No DOM here
// (unit-tested with plain objects). Also: the bytes of keys the terminal sends itself
// (Shift+Enter), and which input flashes the lock line.
import type { UserCommand } from '../core/types';
import { acceleratorFor, appAccelerators, FULL_SCREEN_ACCELERATOR, matchesAccelerator, RENAME_KEY, userCommandFor, type KeyLike } from '../preload/commands';
import { isReport, UNLOCK_KEY } from '../preload/messages';

// The key matcher lives in `commands.ts` (main matches a viewer frame's keys with it too).
export { commandFor, matchesAccelerator, parseAccelerator, type KeyLike } from '../preload/commands';

/**
 * True when the key belongs to the app, not the program in the terminal: on macOS every ⌘ key
 * (the menu's shortcuts, copy/paste, Quit, Hide…; programs never get ⌘), elsewhere exactly the
 * app's accelerators; the pane keys (Alt+Left/Right) only while the window shows a split
 * (`splitShown`). The keys of the user's own `commands` are the app's too.
 */
export function isAppShortcut(event: KeyLike, platform: string, splitShown = false, commands: readonly UserCommand[] = []): boolean {
  if (platform === 'darwin' && event.metaKey) return true;
  if (appAccelerators(platform, splitShown).some((accelerator) => matchesAccelerator(event, accelerator, platform))) return true;
  return userCommandFor(event, commands, platform) !== null;
}

/**
 * Whether a key that xterm.js takes for the program counts as typing (it closes an overlay that
 * waits for a key): all but Toggle Full Screen's key off macOS, which a program gets, but which is
 * the app's in the menu.
 */
export function isTypingKey(event: KeyLike, platform: string): boolean {
  return platform === 'darwin' || !matchesAccelerator(event, FULL_SCREEN_ACCELERATOR, platform);
}

/** The key that renames the item selected in the sidebar while the sidebar has focus. */
export function isRenameKey(event: KeyLike, platform: string): boolean {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
  return event.key === acceleratorFor(RENAME_KEY, platform);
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

/**
 * Whether input the terminal produced in a locked session flashes the lock line: not Enter
 * (it unlocks instead), focus reports or mouse reports (a program's mouse tracking would make
 * it flicker on every move).
 */
export function flashesLockLine(data: string): boolean {
  return data !== UNLOCK_KEY && !isReport(data);
}
