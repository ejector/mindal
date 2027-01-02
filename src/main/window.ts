// The main BrowserWindow. Closing it keeps Mindal running (hidden on macOS and Windows, minimized
// on Linux); a crashed window reloads, and the renderer re-reads the state and re-attaches its
// sessions with snapshots (the bridge in `ipc.ts` forgets what the dead renderer had attached).
// The window shows only the app's page: it never navigates elsewhere (a link, a dropped file) and
// opens no other windows, so no other page gets the preload's `window.mindal`.
// The page draws the title bar (`title-bar.ts`): the system title bar is hidden, and off macOS the
// native menu bar too (the app menu stays installed for its accelerators; the page draws it).
import { join } from 'node:path';
import { BrowserWindow, shell, webFrameMain, type WebContents, type WebFrameMain } from 'electron';
import { COMMAND_CHANNEL } from '../preload/commands';
import { TERMINAL_BG_SWITCH, VIEWER_CHANNEL, WINDOW_STATE_CHANNEL, type ViewerMessage, type WindowStateMessage } from '../preload/messages';
import { isAppPage, type AppPage } from './app-page';
import { closeBehavior, CrashReloads } from './lifecycle';
import { resourcePath } from './resources';
import { titleBarOptions } from './title-bar';
import {
  ExternalOpens,
  failedViewerSessions,
  FOCUS_LOOK_MS,
  FrameFocusWatch,
  shortcutForInput,
  ViewerFrameSessions,
  viewerNavigationAllowed,
  type OpenSessionViewer,
} from './viewer-protocol';

/** The session of each window's viewer frames (`ViewerFrameSessions`): `ipc.ts` reads them for the bridge. */
const frameSessions = new WeakMap<WebContents, ViewerFrameSessions>();

/** The session a window's viewer frame belongs to (by its frame tree ID), or null when unknown. */
export function viewerFrameSession(contents: WebContents, frameTreeNodeId: number): string | null {
  return frameSessions.get(contents)?.session(frameTreeNodeId) ?? null;
}

export interface MainWindowOptions {
  /** The page to show (see `app-page.ts`). */
  page: AppPage;
  /** True while the app quits: the window may close then. */
  quitting: () => boolean;
  /** The user logs out or the system shuts down (Windows: Electron emits no `before-quit` then). */
  onSessionEnd: () => void;
  /** The terminal theme's background (`#rrggbb`): the window's own and the page's first one. */
  terminalBackground: string;
  /** The open viewers (`core.openViewers()`): which web origins a viewer frame may load. */
  openViewers: () => readonly OpenSessionViewer[];
  /** The session whose open file viewer a `mindal-view:` URL belongs to (`core.viewerSession`), or null. */
  viewerSession: (url: string) => string | null;
  /** Whether the window's page shows a split now (`app.splitShown`): the pane keys off macOS. */
  splitShown: () => boolean;
  /** The selected session, as the window's page last reported it (`app.viewState`). */
  selectedSession: () => string | null;
}

/**
 * Keeps a window's contents on its page: navigation a page starts (a dropped file the renderer
 * did not cancel, a link) is cancelled, in every frame, unless it goes to that page itself (which
 * reloads it), and no other window opens. Loads from main and reloads do not emit these events.
 * The settings window uses it; the main window has its own rules, which let its viewers' frames
 * navigate.
 */
export function keepToPage(contents: WebContents, page: AppPage): void {
  contents.on('will-navigate', (event) => {
    if (!isAppPage(page, event.url)) event.preventDefault();
  });
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame || !isAppPage(page, event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    title: 'Mindal',
    width: 1200,
    height: 800,
    minWidth: 600,
    minHeight: 400,
    // The terminal theme's, so a light theme never shows dark first (main keeps it up to date).
    backgroundColor: options.terminalBackground,
    // Windows and Linux take the window's icon from here; macOS from the dock (`index.ts`).
    icon: resourcePath('icon.png'),
    ...titleBarOptions(process.platform),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The page sets `--terminal-bg` from it before `app.state` answers.
      additionalArguments: [`${TERMINAL_BG_SWITCH}${options.terminalBackground}`],
    },
  });

  // Never `autoHideMenuBar`: a lone Alt would bring the native menu bar back under the page's bar.
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);

  win.once('ready-to-show', () => win.show());

  // macOS hides the traffic lights in full screen: the page's bar drops their gap. The window's
  // focus too: while a viewer frame has the keyboard focus, the page sees no `focus` event when
  // the window comes back to the front.
  const sendWindowState = () => {
    if (win.isDestroyed()) return;
    const message: WindowStateMessage = {
      fullScreen: win.isFullScreen(),
      focused: win.isFocused(),
      viewerFocused: viewerFocused(win.webContents),
    };
    win.webContents.send(WINDOW_STATE_CHANNEL, message);
  };
  win.on('enter-full-screen', sendWindowState);
  win.on('leave-full-screen', sendWindowState);
  win.on('focus', sendWindowState);
  win.on('blur', sendWindowState);

  // Navigation the page starts (a dropped file the renderer did not cancel, a link) is cancelled
  // in the main frame unless it goes to the app's page itself (which reloads it). Sub-frames are
  // the viewers' frames (`mindal view open`) and the frames nested in their pages: they navigate,
  // and follow a server's redirects, by `viewerNavigationAllowed` and never to the app's page. A
  // refused web link opens in the default browser instead, only right after the user's input to
  // that very viewer frame and once per input (`ExternalOpens`), so a page's own redirect never
  // opens one. Loads from main and reloads do not emit `will-frame-navigate` (a reload's redirect
  // does emit `will-redirect`).
  const page = options.page;
  const contents = win.webContents;
  const externalOpens = new ExternalOpens();
  const sessions = new ViewerFrameSessions();
  frameSessions.set(contents, sessions);
  const sendViewer = (message: ViewerMessage): void => {
    if (!contents.isDestroyed()) contents.send(VIEWER_CHANNEL, message);
  };
  // Any frame's mouse press: the first click on a link in a viewer without the focus counts.
  // `before-mouse-event` sees a press before it is routed into a viewer's frame (out of process,
  // whose input `input-event` never sees); the press counts only for the viewer frame it gave the
  // focus to (`openOutside`). Keys count only while a viewer frame has the focus
  // (`before-input-event` below): typing in a terminal never lets a page's redirect through.
  // After a press main also watches where the keyboard focus goes (`FrameFocusWatch`) and tells
  // the page which session's viewer frame took it: a press in a viewer's frame sends the page no
  // `mousedown` (a press there gives `before-mouse-event` the frame's own coordinates, so the point
  // cannot tell the frame either).
  const focusedViewerFrame = (): number | null => (contents.isDestroyed() ? null : viewerFrameOf(contents.focusedFrame));
  const focusWatch = new FrameFocusWatch(focusedViewerFrame, (frame) => {
    const session = sessions.session(frame);
    if (session !== null) sendViewer({ session, focused: true });
  });
  // A page's script can take the keyboard too, from a hidden pane as well. From another viewer's
  // page it goes there without any event, here or in the app's page, so main looks from time to
  // time; the app's page takes it back, or selects the viewer's pane when that is shown.
  const focusLook = setInterval(() => {
    const frame = focusedViewerFrame();
    const session = frame === null ? null : sessions.session(frame);
    if (session !== null && session !== options.selectedSession()) sendViewer({ session, focused: true });
  }, FOCUS_LOOK_MS);
  contents.once('destroyed', () => {
    focusWatch.stop();
    clearInterval(focusLook);
  });
  contents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown' || mouse.type === 'mouseUp') externalOpens.input(Date.now());
    if (mouse.type === 'mouseDown') focusWatch.pressed();
  });
  /**
   * Opens `url` in the default browser when the user's input allows it (`ExternalOpens`); whether
   * it did. `from` is the frame the navigation comes from, undefined for a popup (Electron does
   * not name its opener).
   */
  const openOutside = (url: string, from?: WebFrameMain | null): boolean => {
    const source = { focused: viewerFrameOf(contents.focusedFrame), ...(from === undefined ? {} : { opener: viewerFrameOf(from) }) };
    if (!externalOpens.take(url, Date.now(), source)) return false;
    shell.openExternal(url).catch((error: unknown) => console.error(`Mindal: could not open ${url}:`, error));
    return true;
  };
  const subFrameAllowed = (url: string, frame: WebFrameMain | null): boolean => {
    if (frame === null || isAppPage(page, url)) return false;
    try {
      // A frame whose parent is not the main frame is nested inside a viewer's page.
      const nested = (frame.parent?.parent ?? null) !== null;
      return viewerNavigationAllowed(url, { nested, current: frame.url }, options.openViewers());
    } catch {
      return false; // the frame was disposed meanwhile
    }
  };
  /** Whether the frame was allowed to go on; a refused one is cancelled (or opened outside). */
  const checkSubFrame = (event: { url: string; frame: WebFrameMain | null; preventDefault: () => void }): { allowed: boolean; openedOutside: boolean } => {
    if (subFrameAllowed(event.url, event.frame)) return { allowed: true, openedOutside: false };
    event.preventDefault();
    return { allowed: false, openedOutside: openOutside(event.url, event.frame) };
  };
  // The URL each viewer frame's navigation is at now (where it started, then each redirect it
  // followed), by frame tree ID: a refused redirect names the URL that redirected.
  const navigating = new Map<number, string>();
  /** Forgets what was kept for viewer frames that are gone (closed or replaced, even mid-load). */
  const forgetGoneFrames = (): void => {
    const ids = viewerFrameIds(contents);
    for (const id of navigating.keys()) if (!ids.has(id)) navigating.delete(id);
    sessions.retain(ids);
  };
  contents.on('will-navigate', (event) => {
    if (!isAppPage(page, event.url)) event.preventDefault();
  });
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) {
      if (!isAppPage(page, event.url)) event.preventDefault();
      return;
    }
    checkSubFrame(event);
  });
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame || event.isSameDocument) return;
    const id = viewerFrameId(event.frame);
    if (id === null) return;
    forgetGoneFrames();
    navigating.set(id, event.url);
    // Its first navigation: no page has run in the frame yet, so its name is the window's.
    try {
      sessions.note(id, event.frame?.name ?? '');
    } catch {
      // disposed meanwhile
    }
  });
  // A committed navigation redirects no more.
  contents.on('did-frame-navigate', (_event, _url, _code, _status, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isMainFrame) return;
    try {
      const id = viewerFrameId(webFrameMain.fromId(frameProcessId, frameRoutingId) ?? null);
      if (id !== null) navigating.delete(id);
    } catch {
      // disposed meanwhile
    }
  });
  /** The sessions whose viewer the viewer frame `id`'s failed load of `url` belongs to. */
  const viewerFailures = (url: string, id: number): string[] =>
    failedViewerSessions(url, sessions.session(id), options.openViewers(), options.viewerSession);
  // A server's redirect emits no `will-frame-navigate`: the same rules, from the page the frame
  // shows (a URL page's redirect to another origin is refused). Chromium reports no failed load
  // for a refused redirect, and a viewer's first page would stay blank: a viewer frame's redirect
  // that is refused and not opened outside shows Mindal's error panel, as a failed load does.
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame) return;
    const id = viewerFrameId(event.frame);
    const from = id === null ? undefined : navigating.get(id);
    const { allowed, openedOutside } = checkSubFrame(event);
    if (id === null) return;
    if (allowed) {
      navigating.set(id, event.url);
      return;
    }
    navigating.delete(id);
    if (openedOutside || from === undefined) return;
    const error = `Redirected to ${event.url}, which the viewer does not follow.`;
    for (const session of viewerFailures(from, id)) sendViewer({ session, failed: { url: from, error } });
  });
  // The app's page opens no windows. A viewer's popup (a `target="_blank"` link, `window.open`)
  // to one of an open viewer's own pages is shown in that viewer; to the web it opens in the
  // default browser right after the user's input; any other is dropped.
  contents.setWindowOpenHandler((details) => {
    const session = options.viewerSession(details.url);
    if (session !== null) sendViewer({ session, url: details.url });
    else openOutside(details.url);
    return { action: 'deny' };
  });
  // A viewer frame's page that could not be loaded (nothing listens at a URL, a server refuses to
  // be framed): Electron leaves a sub-frame blank, so the window shows Mindal's error panel in
  // the viewer. A cancelled navigation (ERR_ABORTED, -3: a refused link) is no failure.
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isMainFrame) return;
    let id: number | null;
    try {
      id = viewerFrameId(webFrameMain.fromId(frameProcessId, frameRoutingId) ?? null);
    } catch {
      return; // disposed meanwhile
    }
    if (id === null) return;
    // A failed (or cancelled) navigation redirects no more.
    navigating.delete(id);
    if (errorCode === -3) return;
    for (const session of viewerFailures(validatedURL, id)) sendViewer({ session, failed: { url: validatedURL, error: errorDescription } });
  });
  // The app's shortcuts while a viewer frame has the keyboard focus: its keys never reach the
  // page's own key handler (`main.ts`), so main matches them against the shortcut table and sends
  // the command as the menu does. Cancelling the key also keeps the menu's accelerator from
  // running it a second time. Copy, paste, reload, developer tools and quit are no commands: the
  // menu's roles act on the focused frame (copy copies the viewer's selection).
  contents.on('before-input-event', (event, input) => {
    if (!viewerFocused(contents)) return;
    if (input.type === 'keyDown' || input.type === 'rawKeyDown') externalOpens.input(Date.now());
    const command = shortcutForInput(input, process.platform, options.splitShown());
    if (!command) return;
    event.preventDefault();
    contents.send(COMMAND_CHANNEL, command);
  });

  win.on('close', (event) => {
    if (options.quitting()) return;
    event.preventDefault();
    if (closeBehavior(process.platform) === 'minimize') {
      win.minimize();
    } else if (process.platform === 'darwin' && win.isFullScreen()) {
      // Hidden while full screen, macOS would leave an empty black Space and a broken window.
      win.once('leave-full-screen', () => win.hide());
      win.setFullScreen(false);
    } else {
      win.hide();
    }
  });

  win.on('session-end', () => options.onSessionEnd());

  const crashes = new CrashReloads();
  win.webContents.on('render-process-gone', (_event, details) => {
    if (options.quitting() || win.isDestroyed()) return;
    console.error(`Mindal: the window's renderer is gone (${details.reason}, exit code ${details.exitCode})`);
    if (crashes.shouldReload(Date.now())) win.webContents.reload();
    else console.error('Mindal: the window crashed too often; not reloading it (View → Reload reloads it)');
  });

  const load = page.kind === 'url' ? win.loadURL(page.url) : win.loadFile(page.path);
  load.catch((error: unknown) => {
    // `ready-to-show` may never fire after a failed load; show the window so the app is not invisible.
    console.error('Mindal: failed to load the window contents:', error);
    if (!win.isDestroyed()) win.show();
  });

  return win;
}

/** The frame tree IDs of the window's viewer frames (the app page's child frames); a disposed one is left out. */
function viewerFrameIds(contents: WebContents): Set<number> {
  const ids = new Set<number>();
  if (contents.isDestroyed()) return ids;
  for (const frame of contents.mainFrame.frames) {
    try {
      ids.add(frame.frameTreeNodeId);
    } catch {
      // disposed
    }
  }
  return ids;
}

/** A viewer frame itself (the app page's child, not a page's own iframe): its frame tree ID, else null. */
function viewerFrameId(frame: WebFrameMain | null | undefined): number | null {
  try {
    return frame && frame.parent !== null && frame.parent.parent === null ? frame.frameTreeNodeId : null;
  } catch {
    return null; // disposed meanwhile
  }
}

/**
 * The viewer frame a frame is in (itself, or the app page's child that holds it): its frame tree
 * ID, null for the app's page itself or a disposed frame.
 */
function viewerFrameOf(frame: WebFrameMain | null | undefined): number | null {
  try {
    let current = frame ?? null;
    while (current?.parent?.parent) current = current.parent;
    return current && current.parent !== null ? current.frameTreeNodeId : null;
  } catch {
    return null; // disposed meanwhile
  }
}

/** Whether a viewer frame (any frame but the main one) has the keyboard focus. */
export function viewerFocused(contents: WebContents): boolean {
  const frame = contents.focusedFrame;
  return frame !== null && frame.parent !== null;
}
