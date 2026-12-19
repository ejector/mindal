// The window's rules for viewer frames (`mindal view open`): the sandboxed iframes the page lays
// over a session's terminal. The viewer's scheme and its privileges, which navigations a viewer
// frame may make, when a web link it was refused opens in the default browser instead, and which
// keys the app takes while a viewer frame has the keyboard focus. `index.ts` registers the scheme,
// `window.ts` applies the rules. No Electron values here (unit-tested).
import { VIEWER_SCHEME } from '../core/viewer';
import type { ViewerKind } from '../core/types';
import type { AppCommand } from '../preload/commands';
import { commandFor, type KeyLike } from '../renderer/shortcuts';

export { VIEWER_SCHEME };

/**
 * The viewer scheme's privileges (`protocol.registerSchemesAsPrivileged`, before `ready`): a
 * standard URL (host and path, relative links resolve), a secure context, `fetch` and CORS (an
 * opaque-origin page loads fonts, module scripts and `fetch`ed files in CORS mode), and streamed
 * bodies (a video or a large log is not read whole).
 */
export const VIEWER_SCHEME_PRIVILEGES = {
  scheme: VIEWER_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
} as const;

/** An open viewer as the frame rules read it (`core.openViewers()`). */
export interface OpenViewerInfo {
  kind: ViewerKind;
  target: string;
}

/** How long after the user's input a refused web navigation or popup opens in the default browser. */
export const EXTERNAL_OPEN_WINDOW_MS = 1000;

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isWeb(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:';
}

/** Whether `url` is a URL of the viewer's scheme (`mindal-view://<token>/…`). */
export function isViewerFrameUrl(url: string): boolean {
  const parsed = parse(url);
  return parsed !== null && parsed.protocol === `${VIEWER_SCHEME}:` && parsed.hostname !== '';
}

/**
 * Whether a sub-frame of the window (a viewer frame, or a frame `nested` inside one) may navigate
 * to `target`:
 * - a `mindal-view:` URL (the scheme's handler answers only an open viewer's token, in its scope);
 * - `about:blank` / `about:srcdoc` (no content from anywhere);
 * - an `http(s)` URL whose origin is an open URL viewer's target origin, whatever the frame shows
 *   now (a viewer frame's first load starts from `about:blank`, and the page may reuse a frame);
 * - in a nested frame (a page's own iframe), any `http(s)`, `data:` or `blob:` URL, as in a
 *   browser tab.
 * Anything else is refused (a file page's web link, a URL page's link to another origin: they
 * open in the default browser instead, see `opensExternally`). The window's own page is refused
 * by the caller (`isAppPage`).
 */
export function viewerNavigationAllowed(target: string, frame: { nested: boolean }, viewers: readonly OpenViewerInfo[]): boolean {
  const url = parse(target);
  if (!url) return false;
  if (url.protocol === `${VIEWER_SCHEME}:`) return url.hostname !== '';
  if (url.href === 'about:blank' || url.href === 'about:srcdoc') return true;
  if (frame.nested) return isWeb(url) || url.protocol === 'data:' || url.protocol === 'blob:';
  if (!isWeb(url)) return false;
  return viewers.some((viewer) => viewer.kind === 'url' && parse(viewer.target)?.origin === url.origin);
}

/**
 * Whether a refused navigation or popup to `url` opens in the default browser: an `http(s)` URL,
 * within `EXTERNAL_OPEN_WINDOW_MS` of the user's last input (`lastInputAt`, the time of the last
 * mouse press in the window or key press in a viewer frame). A page's own redirect (a script's
 * `location = …`, a `<meta refresh>`) without the user's input never opens the browser.
 */
export function opensExternally(url: string, lastInputAt: number, now: number): boolean {
  const parsed = parse(url);
  if (!parsed || !isWeb(parsed)) return false;
  return now - lastInputAt >= 0 && now - lastInputAt <= EXTERNAL_OPEN_WINDOW_MS;
}

/** The parts of Electron's `Input` (`before-input-event`) the matcher reads. */
export interface InputLike {
  type: string;
  key: string;
  code: string;
  shift: boolean;
  control: boolean;
  alt: boolean;
  meta: boolean;
  isComposing?: boolean;
}

/**
 * The app command of a key pressed while a viewer frame has the keyboard focus, or null: a key
 * down that is in the shortcut table (`commandFor`, the pane keys off macOS only while a split is
 * shown). Copy, paste, reload, developer tools and quit are no commands: the menu's roles act on
 * the focused frame (copy copies the viewer's selection).
 */
export function shortcutForInput(input: InputLike, platform: string, splitShown: boolean): AppCommand | null {
  if (input.type !== 'keyDown' && input.type !== 'rawKeyDown') return null;
  if (input.isComposing === true) return null;
  const key: KeyLike = {
    key: input.key,
    code: input.code,
    ctrlKey: input.control,
    shiftKey: input.shift,
    altKey: input.alt,
    metaKey: input.meta,
  };
  return commandFor(key, platform, splitShown);
}
