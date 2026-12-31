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
 * A question before closing or quitting: the message box's message, its detail line and its
 * buttons. The first button is the default (Enter), the last one is Cancel (Esc).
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

/** A program that runs in a session; `program` is `''` when its name is unknown, null when nobody can tell whether one runs. */
export interface RunningProgram {
  session: string;
  program: string | null;
}

/** Whether the programs of a question run for certain: one that surely runs is enough. */
const areCertain = (running: readonly { program: string | null }[]): boolean => running.some(({ program }) => program !== null);

/**
 * The question before closing session `session` while `program` runs in it (`''`: a program
 * whose name is unknown, e.g. on Windows; null: nobody can tell whether one runs).
 */
export function closeSessionQuestion(session: string, program: string | null): CloseQuestion {
  return {
    message: `Close session "${session}"?`,
    detail: program ? `"${program}" is still running.` : `A program ${program === null ? 'may still be' : 'is still'} running.`,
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
    return only.program
      ? `"${only.program}" is still running in session "${only.session}".`
      : `A program ${only.program === null ? 'may still be' : 'is still'} running in session "${only.session}".`;
  }
  const list = running.map((r) => (r.program ? `"${r.session}" (${r.program})` : `"${r.session}"`)).join(', ');
  return `Programs ${areCertain(running) ? 'are still' : 'may still be'} running in ${running.length} sessions: ${list}.`;
}

/** The buttons of the quit question. */
export const QUIT_BUTTONS = ['Leave Running', 'Stop', 'Cancel'];

/** What a quit does with the programs, by the button of the quit question; null: Mindal does not quit. */
export function quitAnswer(button: number): 'leave' | 'stop' | null {
  return button === 0 ? 'leave' : button === 1 ? 'stop' : null;
}

/**
 * A session in the quit question: `session` is its name, null when Mindal still looks for the process
 * of a session that it does not know. `program` is `''` when its name is unknown, null when nobody
 * can tell whether one runs.
 */
export interface QuitProgram {
  session: string | null;
  program: string | null;
}

/** The quit question names this many sessions, and one more rather than "and 1 more". */
const NAMED_AT_QUIT = 3;
/** Longer names are cut in the quit question. */
const MAX_NAME_AT_QUIT = 30;

/** A name cut to `MAX_NAME_AT_QUIT` characters. */
function shortName(name: string): string {
  const characters = [...name];
  return characters.length <= MAX_NAME_AT_QUIT ? name : `${characters.slice(0, MAX_NAME_AT_QUIT - 1).join('').trimEnd()}…`;
}

/**
 * The question before quitting while programs run, or null when none does (quit without asking).
 * It names a few of them and says what Leave Running and Stop do. Overlays raise no question, but
 * when one is open (`hasOverlay`) it says that Leave Running does not keep them.
 */
export function quitQuestion(running: QuitProgram[], hasOverlay = false): CloseQuestion | null {
  const [only] = running;
  if (!only) return null;
  const isOne = running.length === 1;
  const isCertain = areCertain(running);
  const labels = running.flatMap(({ session, program }) => (session === null ? [] : [`"${shortName(session)}"${program ? ` (${shortName(program)})` : ''}`]));
  const unknown = running.length - labels.length;
  let programs: string;
  if (isOne && only.session !== null && only.program) programs = `"${shortName(only.program)}" is still running in session "${shortName(only.session)}".`;
  else if (isOne) programs = `A program ${isCertain ? 'is still' : 'may still be'} running in ${unknown ? 'a session that is not in the sidebar yet' : `session ${labels[0]!}`}.`;
  else {
    let where = ' that are not in the sidebar yet';
    if (labels.length > 0) {
      if (unknown > 0) labels.push(unknown === 1 ? 'one that is not in the sidebar yet' : `${unknown} that are not in the sidebar yet`);
      const named = labels.length <= NAMED_AT_QUIT + 1 ? labels.slice(0, -1) : labels.slice(0, NAMED_AT_QUIT);
      const last = labels.length <= NAMED_AT_QUIT + 1 ? labels.at(-1)! : `${running.length - NAMED_AT_QUIT} more`;
      where = `: ${named.join(', ')} and ${last}`;
    }
    programs = `Programs ${isCertain ? 'are still' : 'may still be'} running in ${running.length} sessions${where}.`;
  }
  const leave = `Leave Running: ${isOne ? 'it goes on in the background, and you see it' : 'they go on in the background, and you see them'} again when you open Mindal.`;
  const stop = `Stop: ${isOne ? 'it ends' : 'they end'} now. Your sessions come back with their output when you open Mindal.`;
  const overlays = hasOverlay ? '\n\nOpen overlays are closed in both cases, and their programs end.' : '';
  return { message: 'Quit Mindal?', detail: `${programs}\n\n${leave}\n\n${stop}${overlays}`, buttons: [...QUIT_BUTTONS] };
}
