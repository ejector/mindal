// The title bar's text and the OS window title, from the window's state (no DOM, unit-tested):
// the selected session's name and its workspace's name (the sidebar's names, not the program's
// terminal title), like VS Code's window title; and the title bar's Split Session button's tooltip
// with the OS's shortcut.
import { acceleratorFor, SHORTCUTS } from '../preload/commands';
import type { AppState } from './state';

/** The app's name: the title with no session selected, and the end of the OS window title. */
export const APP_NAME = 'Mindal';

/** What the title needs from `AppState`. */
export type TitleState = Pick<AppState, 'selected' | 'session' | 'workspace'>;

/** `<session> — <workspace>` for the selected session, or null when none is selected. */
function placeTitle(state: TitleState): string | null {
  const session = state.selected === null ? undefined : state.session(state.selected);
  if (!session) return null;
  const workspace = state.workspace(session.workspace);
  return workspace ? `${session.name} — ${workspace.name}` : session.name;
}

/** The middle of the title bar: `<session> — <workspace>` for the selected session, else `Mindal`. */
export function barTitle(state: TitleState): string {
  return placeTitle(state) ?? APP_NAME;
}

/** The OS window title (taskbar, Alt+Tab): `<session> — <workspace> — Mindal`, or `Mindal`. */
export function windowTitle(state: TitleState): string {
  const place = placeTitle(state);
  return place === null ? APP_NAME : `${place} — ${APP_NAME}`;
}

/** macOS's modifier symbols, in macOS's order (Control, Option, Shift, Command). */
const MAC_MODIFIERS: readonly (readonly [symbol: string, names: readonly string[]])[] = [
  ['⌃', ['Ctrl', 'Control']],
  ['⌥', ['Alt', 'Option']],
  ['⇧', ['Shift']],
  ['⌘', ['Cmd', 'Command', 'CmdOrCtrl', 'CommandOrControl']],
];

/** macOS's symbols for the arrow keys. */
const MAC_KEYS: Readonly<Record<string, string>> = { Left: '←', Right: '→', Up: '↑', Down: '↓' };

/**
 * An accelerator (`Alt+Cmd+Right`) as the OS shows it: on macOS the modifiers as symbols in
 * macOS's order, then the key, no separators (`⌥⌘→`); elsewhere unchanged (`Ctrl+Shift+5`).
 */
export function shortcutText(accelerator: string, platform: string): string {
  if (platform !== 'darwin') return accelerator;
  // The key is the last part; `+` itself as a key leaves an empty part before it.
  const parts = accelerator.split('+');
  const key = accelerator.endsWith('+') && parts.length > 1 ? '+' : (parts.pop() ?? '');
  const modifiers = new Set(parts.filter((part) => part !== ''));
  const symbols = MAC_MODIFIERS.filter(([, names]) => names.some((name) => modifiers.has(name))).map(([symbol]) => symbol);
  return symbols.join('') + (MAC_KEYS[key] ?? key);
}

/** The Split Session button's tooltip: `Split Session (⌘\)` on macOS, `Split Session (Ctrl+Shift+5)` elsewhere. */
export function splitButtonTooltip(platform: string): string {
  const split = SHORTCUTS.find((shortcut) => shortcut.command === 'session.split');
  if (!split) return 'Split Session';
  return `${split.label} (${shortcutText(acceleratorFor(split, platform), platform)})`;
}
