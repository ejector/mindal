// The title bar's text and the OS window title, from the window's state (no DOM, unit-tested):
// the selected session's name and its workspace's name (the sidebar's names, not the program's
// terminal title), like VS Code's window title.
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
