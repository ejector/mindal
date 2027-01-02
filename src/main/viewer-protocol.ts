// The window's rules for viewer frames (`mindal view open`): the sandboxed iframes the page lays
// over a session's terminal. The viewer's scheme and its privileges, which navigations a viewer
// frame may make, when a web link it was refused opens in the default browser instead, which keys
// the app takes while a viewer frame has the keyboard focus, which session each viewer frame
// belongs to (`ViewerFrameSessions`), which of the window's frames show a session's viewer
// (`viewerFramesOf`) and whose viewer a failed load belongs to. `index.ts` registers the scheme,
// `window.ts` applies the rules, `bridge.ts` finds a viewer's frames. No Electron values here
// (unit-tested).
import { VIEWER_SCHEME, viewerUrlToken } from '../core/viewer';
import type { ViewerKind } from '../core/types';
import { commandFor, type AppCommand, type KeyLike } from '../preload/commands';
import { sessionOfFrameName } from '../preload/messages';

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

/** An open viewer with its session (`core.openViewers()`). */
export interface OpenSessionViewer extends OpenViewerInfo {
  session: string;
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

/** Whether `url` is an `http(s)` URL. */
export function isWebUrl(url: string): boolean {
  const parsed = parse(url);
  return parsed !== null && isWeb(parsed);
}

/** The origin of an `http(s)` URL, or null for anything else. */
export function webOrigin(url: string): string | null {
  const parsed = parse(url);
  return parsed !== null && isWeb(parsed) ? parsed.origin : null;
}

/** How a sub-frame of the window that is about to navigate stands (`viewerNavigationAllowed`). */
export interface ViewerFrameInfo {
  /** A frame nested inside a viewer's page (its parent is not the app's page). */
  nested: boolean;
  /**
   * The URL the frame shows now (`WebFrameMain.url`): `about:blank` (or empty) before its first
   * load. For a server's redirect it is still the page the frame showed before the navigation.
   */
  current: string;
}

/** Whether a frame showing `url` has shown nothing yet (a new frame's first load starts there). */
function isBlank(url: string): boolean {
  return url === '' || url === 'about:blank';
}

/**
 * Whether a sub-frame of the window (a viewer frame, or a frame `nested` inside one) may navigate
 * (or be redirected) to `target`:
 * - a `mindal-view:` URL (the scheme's handler answers only an open viewer's token, in its scope);
 * - `about:blank` / `about:srcdoc` (no content from anywhere);
 * - an `http(s)` URL whose origin is an open URL viewer's target origin, when the frame shows
 *   nothing yet (its first load) or already shows that origin (the page's own links and
 *   redirects). A frame showing a `mindal-view:` page or another origin never goes there, so a
 *   file page's web link opens in the browser even while another session shows that origin;
 * - in a nested frame (a page's own iframe), any `http(s)`, `data:` or `blob:` URL, as in a
 *   browser tab.
 * Anything else is refused (a file page's web link, a URL page's link or redirect to another
 * origin: a refused link opens in the default browser instead, see `ExternalOpens`). The
 * window's own page is refused by the caller (`isAppPage`).
 */
export function viewerNavigationAllowed(target: string, frame: ViewerFrameInfo, viewers: readonly OpenViewerInfo[]): boolean {
  const url = parse(target);
  if (!url) return false;
  if (url.protocol === `${VIEWER_SCHEME}:`) return url.hostname !== '';
  if (url.href === 'about:blank' || url.href === 'about:srcdoc') return true;
  if (frame.nested) return isWeb(url) || url.protocol === 'data:' || url.protocol === 'blob:';
  if (!isWeb(url)) return false;
  if (!isBlank(frame.current) && parse(frame.current)?.origin !== url.origin) return false;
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

/**
 * Which viewer frame the user's input went to and which one a refused navigation or popup comes
 * from, each by the frame tree ID of a viewer frame (the app page's child frame that holds it).
 */
export interface OpenSource {
  /**
   * The viewer frame that holds the keyboard focus now, or null when the app's page has it (the
   * sidebar, a terminal, the title bar). A mouse press in a frame gives it the focus, so a press
   * counts for the frame it went to.
   */
  focused: number | null;
  /**
   * The viewer frame the navigation or redirect comes from; undefined for a popup, whose opener
   * Electron does not name (`setWindowOpenHandler`).
   */
  opener?: number | null;
}

/**
 * The user's last input and the one external open it allows: `input()` records a mouse press in
 * the window or a key press in a viewer frame; `take(url, now, source)` tells whether a refused
 * navigation or popup opens in the default browser and, when it does, uses the input up. It opens
 * only when the input went to a viewer frame and to the very frame the navigation comes from
 * (`OpenSource`), as a browser counts user activation per frame: a click in the sidebar, a
 * terminal or another viewer never lets a page's own redirect through. It also needs
 * `opensExternally`. One input opens at most one browser tab, as a browser allows one popup per
 * user activation: a page looping `window.open` after a click opens one tab, not dozens.
 */
export class ExternalOpens {
  private lastInputAt = -Infinity;

  input(now: number): void {
    this.lastInputAt = now;
  }

  take(url: string, now: number, source: OpenSource): boolean {
    if (source.focused === null) return false;
    if (source.opener !== undefined && source.opener !== source.focused) return false;
    if (!opensExternally(url, this.lastInputAt, now)) return false;
    this.lastInputAt = -Infinity;
    return true;
  }
}

/** How long after a mouse press main watches where the keyboard focus goes (`FrameFocusWatch`). */
export const FOCUS_WATCH_MS = 1000;
/** How often it looks meanwhile. */
export const FOCUS_POLL_MS = 25;

/** How often main looks whether a viewer that is not the selected session's has the keyboard (`window.ts`). */
export const FOCUS_LOOK_MS = 200;

/**
 * Where a mouse press moved the keyboard focus, by viewer frame (`focused()`: the frame tree ID of
 * the viewer frame that holds it, null for the app's page). Electron emits no event when the focus
 * moves between frames, and a press in a viewer's frame sends the app's page no `mousedown` (nor a
 * `blur` when the focus comes straight from another viewer's frame). `pressed()` reads where the
 * focus is and looks again every `FOCUS_POLL_MS` until it moves (the press reaches the frame's
 * process after main saw it), for at most `FOCUS_WATCH_MS`: a move into a viewer frame is passed
 * to `moved`. A new press starts the watch again.
 */
export class FrameFocusWatch {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly focused: () => number | null,
    private readonly moved: (frame: number) => void,
    private readonly now: () => number = Date.now,
  ) {}

  pressed(): void {
    this.stop();
    const before = this.focused();
    const started = this.now();
    this.timer = setInterval(() => {
      const current = this.focused();
      if (current !== before) {
        this.stop();
        if (current !== null) this.moved(current);
      } else if (this.now() - started >= FOCUS_WATCH_MS) {
        this.stop();
      }
    }, FOCUS_POLL_MS);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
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

/**
 * The session each of the window's viewer frames belongs to, by frame tree ID. A frame is noted at
 * its first navigation (`note`), when it shows nothing yet and no page has run in it: its `name` is
 * then still the one the window gave it (`viewerFrameName`). A page may rename its frame later
 * (`window.name`), even to another session's name; that changes nothing here.
 */
export class ViewerFrameSessions {
  private readonly sessions = new Map<number, string | null>();

  /** A viewer frame starts a navigation: the first one records the session its `name` names. */
  note(id: number, name: string): void {
    if (!this.sessions.has(id)) this.sessions.set(id, sessionOfFrameName(name));
  }

  /** The session of the viewer frame `id`, or null (not noted, or not named as a viewer's frame). */
  session(id: number): string | null {
    return this.sessions.get(id) ?? null;
  }

  /** Forgets the frames that are gone (`ids` are the window's viewer frames now). */
  retain(ids: ReadonlySet<number>): void {
    for (const id of this.sessions.keys()) if (!ids.has(id)) this.sessions.delete(id);
  }
}

/** One of the window's viewer frames (the app page's child frames) as the matcher reads it. */
export interface ViewerFrameLike {
  /** The URL the frame shows now. */
  url: string;
  /** The session the frame belongs to (`ViewerFrameSessions`), or null when unknown. */
  session: string | null;
}

/** An open viewer as `viewerFramesOf` reads it: a file viewer's token is its URL's host. */
export interface FramedViewer extends OpenSessionViewer {
  /** A file viewer's token (`viewerUrlToken` of the URL main gave its frame), null for a URL viewer. */
  token: string | null;
}

/**
 * The frames among `frames` that show a session's viewer: a file viewer's by the token in their
 * URL (any page of its scope); a URL viewer's by the session the frame belongs to.
 */
export function viewerFramesOf<F extends ViewerFrameLike>(viewer: FramedViewer, frames: readonly F[]): F[] {
  if (viewer.kind !== 'url') return viewer.token === null ? [] : frames.filter((frame) => viewerUrlToken(frame.url) === viewer.token);
  return frames.filter((frame) => frame.session === viewer.session);
}

/**
 * The sessions whose viewer a failed load of a viewer frame (`did-fail-load`) belongs to: a file
 * viewer's by the token in the URL (`viewerSession`); a URL viewer's when the failing frame belongs
 * to its session (`failingSession`) and its target has the URL's origin.
 */
export function failedViewerSessions(
  url: string,
  failingSession: string | null,
  viewers: readonly OpenSessionViewer[],
  viewerSession: (url: string) => string | null,
): string[] {
  const parsed = parse(url);
  if (!parsed) return [];
  if (parsed.protocol === `${VIEWER_SCHEME}:`) {
    const session = viewerSession(url);
    return session === null ? [] : [session];
  }
  if (!isWeb(parsed) || failingSession === null) return [];
  return viewers
    .filter((viewer) => viewer.session === failingSession && viewer.kind === 'url' && webOrigin(viewer.target) === parsed.origin)
    .map((viewer) => viewer.session);
}
