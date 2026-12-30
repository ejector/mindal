// The app's lifecycle rules, without Electron values (unit-tested): what closing the window does
// per OS, the tray's icon and menu, the quit confirmation, the close confirmation's texts and when
// a crashed window reloads. `index.ts`, `window.ts`, `tray.ts` and `bridge.ts` apply them.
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

/** The window's message when nobody can tell whether programs of an earlier Mindal still run (`Core.leftoversError`). */
export function leftoversNotice(reason: string): string {
  return `${reason}. Programs that an earlier Mindal started may still be running.`;
}

/**
 * A close confirmation: the message box's message, its detail line and its buttons. The first
 * button is the default (Enter), the last one is Cancel (Esc).
 */
export interface CloseQuestion {
  message: string;
  detail: string;
  buttons: string[];
}

/** The buttons of a session's or a workspace's close question. */
export const CLOSE_BUTTONS = ['Close', 'Cancel'];

/** The buttons of the question before closing a session with helpers (`closeHelpersQuestion`). */
export const CLOSE_HELPERS_BUTTONS = ['Close All', 'Close Only This Session', 'Cancel'];

/** A program that runs in a session; `program` is `''` when its name is unknown. */
export interface RunningProgram {
  session: string;
  program: string;
}

/**
 * The question before closing session `session` while `program` runs in it (`''`: a program
 * whose name is unknown, e.g. on Windows).
 */
export function closeSessionQuestion(session: string, program: string): CloseQuestion {
  return {
    message: `Close session "${session}"?`,
    detail: program === '' ? 'A program is still running.' : `"${program}" is still running.`,
    buttons: [...CLOSE_BUTTONS],
  };
}

/**
 * The question before closing session `session` that has `helpers` helper sessions (its
 * descendants in the sidebar tree): Close All (the default), Close Only This Session (the helpers
 * move up a level) or Cancel. `running`: the programs that run in the session and its helpers,
 * named after the helper count as the workspace question names them.
 */
export function closeHelpersQuestion(session: string, helpers: number, running: RunningProgram[]): CloseQuestion {
  const count =
    helpers === 1
      ? 'This session has 1 helper session. Close it too?'
      : `This session has ${helpers} helper sessions. Close them too?`;
  return {
    message: `Close session "${session}"?`,
    detail: running.length === 0 ? count : `${count}\n\n${runningLine(running)}`,
    buttons: [...CLOSE_HELPERS_BUTTONS],
  };
}

/**
 * The question before closing workspace `workspace`: `running` are the programs that run in its
 * sessions (empty: nothing runs, the detail says its `sessionCount` sessions will be closed).
 */
export function closeWorkspaceQuestion(
  workspace: string,
  running: RunningProgram[],
  sessionCount: number,
): CloseQuestion {
  const message = `Close workspace "${workspace}"?`;
  const buttons = [...CLOSE_BUTTONS];
  if (running.length === 0) {
    const detail =
      sessionCount === 0
        ? 'The workspace has no sessions.'
        : sessionCount === 1
          ? 'Its session will be closed.'
          : `Its ${sessionCount} sessions will be closed.`;
    return { message, detail, buttons };
  }
  return { message, detail: runningLine(running), buttons };
}

/** The programs that run in sessions, in one sentence (`running` is not empty). */
function runningLine(running: RunningProgram[]): string {
  const [only] = running;
  if (running.length === 1 && only) {
    return only.program === ''
      ? `A program is still running in session "${only.session}".`
      : `"${only.program}" is still running in session "${only.session}".`;
  }
  const list = running.map((r) => (r.program === '' ? `"${r.session}"` : `"${r.session}" (${r.program})`)).join(', ');
  return `Programs are still running in ${running.length} sessions: ${list}.`;
}
