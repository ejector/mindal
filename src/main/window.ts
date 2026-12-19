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
import { ExternalOpens, failedViewerSessions, shortcutForInput, viewerNavigationAllowed, type OpenSessionViewer, type ViewerFrameLike } from './viewer-protocol';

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

  // macOS hides the traffic lights in full screen: the page's bar drops their gap.
  const sendWindowState = () => {
    if (win.isDestroyed()) return;
    const message: WindowStateMessage = { fullScreen: win.isFullScreen() };
    win.webContents.send(WINDOW_STATE_CHANNEL, message);
  };
  win.on('enter-full-screen', sendWindowState);
  win.on('leave-full-screen', sendWindowState);

  // Navigation the page starts (a dropped file the renderer did not cancel, a link) is cancelled
  // in the main frame unless it goes to the app's page itself (which reloads it). Sub-frames are
  // the viewers' frames (`mindal view open`) and the frames nested in their pages: they navigate,
  // and follow a server's redirects, by `viewerNavigationAllowed` and never to the app's page. A
  // refused web link opens in the default browser instead, only right after the user's input and
  // once per input (`ExternalOpens`), so a page's own redirect never opens one. Loads from main and
  // reloads do not emit `will-frame-navigate` (a reload's redirect does emit `will-redirect`).
  const page = options.page;
  const contents = win.webContents;
  const externalOpens = new ExternalOpens();
  // Any frame's mouse press: the first click on a link in a viewer without the focus counts.
  // `before-mouse-event` sees a press before it is routed into a viewer's frame (out of process,
  // whose input `input-event` never sees). Keys count only while a viewer frame has the focus
  // (`before-input-event` below): typing in a terminal never lets a page's redirect through.
  contents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown' || mouse.type === 'mouseUp') externalOpens.input(Date.now());
  });
  const openOutside = (url: string): void => {
    if (!externalOpens.take(url, Date.now())) return;
    shell.openExternal(url).catch((error: unknown) => console.error(`Mindal: could not open ${url}:`, error));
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
  const checkSubFrame = (event: { url: string; frame: WebFrameMain | null; preventDefault: () => void }): void => {
    if (subFrameAllowed(event.url, event.frame)) return;
    event.preventDefault();
    openOutside(event.url);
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
  // A server's redirect emits no `will-frame-navigate`: the same rules, from the page the frame
  // shows (a URL page's redirect to another origin is refused).
  contents.on('will-redirect', (event) => {
    if (!event.isMainFrame) checkSubFrame(event);
  });
  const sendViewer = (message: ViewerMessage): void => {
    if (!contents.isDestroyed()) contents.send(VIEWER_CHANNEL, message);
  };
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
    if (isMainFrame || errorCode === -3) return;
    let failing: ViewerFrameLike & { id: number };
    let frames: Array<ViewerFrameLike & { id: number }>;
    try {
      const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
      // Only the viewer frames themselves (the app page's children), not a page's own iframes.
      if (!frame || frame.parent === null || frame.parent.parent !== null) return;
      frames = viewerFrameList(contents);
      failing = frames.find((entry) => entry.id === frame.frameTreeNodeId) ?? { url: frame.url, name: frame.name, id: frame.frameTreeNodeId };
    } catch {
      return; // disposed meanwhile
    }
    for (const session of failedViewerSessions(validatedURL, failing, frames, options.openViewers(), options.viewerSession)) {
      sendViewer({ session, failed: { url: validatedURL, error: errorDescription } });
    }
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

/** The window's viewer frames (the app page's child frames) with their frame tree IDs; a disposed one is left out. */
function viewerFrameList(contents: WebContents): Array<ViewerFrameLike & { id: number }> {
  const list: Array<ViewerFrameLike & { id: number }> = [];
  for (const frame of contents.mainFrame.frames) {
    try {
      list.push({ url: frame.url, name: frame.name, id: frame.frameTreeNodeId });
    } catch {
      // disposed
    }
  }
  return list;
}

/** Whether a viewer frame (any frame but the main one) has the keyboard focus. */
function viewerFocused(contents: WebContents): boolean {
  const frame = contents.focusedFrame;
  return frame !== null && frame.parent !== null;
}
