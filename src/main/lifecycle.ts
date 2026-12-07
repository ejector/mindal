// The app's lifecycle rules, without Electron values (unit-tested): what closing the window does
// per OS, the tray's icon and menu, the quit confirmation and when a crashed window reloads.
// `index.ts`, `window.ts` and `tray.ts` apply them.
import type { MenuItemConstructorOptions } from 'electron';

/**
 * Closing the window keeps Mindal and its sessions running: macOS and Windows hide the window
 * (the dock or the tray shows it again); Linux minimizes it, because a tray icon is not
 * available on every desktop and a hidden window could not be found again.
 */
export function closeBehavior(platform: string): 'hide' | 'minimize' {
  return platform === 'linux' ? 'minimize' : 'hide';
}

/**
 * The tray icon's file in `resources/`: a template image on macOS (the menu bar tints it), the
 * colored icon elsewhere. `@2x` variants next to them are picked up by Electron.
 */
export function trayIconFile(platform: string): string {
  return platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
}

export interface TrayActions {
  show: () => void;
  quit: () => void;
}

/** The tray icon's menu. */
export function trayMenuTemplate(actions: TrayActions): MenuItemConstructorOptions[] {
  return [
    { id: 'show', label: 'Show Mindal', click: () => actions.show() },
    { type: 'separator' },
    { id: 'quit', label: 'Quit Mindal', click: () => actions.quit() },
  ];
}

/**
 * The quit confirmation's question, or null when nothing runs (quit without asking). Quitting
 * kills the sessions' programs; their output and the shells come back at the next start.
 */
export function quitConfirmMessage(runningSessions: number): string | null {
  if (runningSessions <= 0) return null;
  return runningSessions === 1 ? '1 session is running. Quit?' : `${runningSessions} sessions are running. Quit?`;
}

/** At most this many reloads of a crashed window within `CRASH_WINDOW_MS`. */
export const MAX_CRASH_RELOADS = 3;
export const CRASH_WINDOW_MS = 60_000;

/**
 * Decides whether a crashed window reloads: yes, unless it crashed `MAX_CRASH_RELOADS` times in
 * the last minute (a window that crashes at every load would otherwise reload forever; View →
 * Reload still works).
 */
export class CrashReloads {
  private crashes: number[] = [];

  constructor(
    private readonly max = MAX_CRASH_RELOADS,
    private readonly windowMs = CRASH_WINDOW_MS,
  ) {}

  /** A crash at `now` (ms): should the window reload? */
  shouldReload(now: number): boolean {
    this.crashes = this.crashes.filter((at) => now - at < this.windowMs);
    if (this.crashes.length >= this.max) return false;
    this.crashes.push(now);
    return true;
  }
}

/** The window's message after a corrupted state file was reset. */
export function corruptStateNotice(copy: string): string {
  return `The saved state was corrupted and has been reset. A copy was kept at ${copy}.`;
}
