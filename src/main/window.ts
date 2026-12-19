// The main BrowserWindow. Closing it keeps Mindal running (hidden on macOS and Windows, minimized
// on Linux); a crashed window reloads, and the renderer re-reads the state and re-attaches its
// sessions with snapshots (the bridge in `ipc.ts` forgets what the dead renderer had attached).
// The window shows only the app's page: it never navigates elsewhere (a link, a dropped file) and
// opens no other windows, so no other page gets the preload's `window.mindal`.
// The page draws the title bar (`title-bar.ts`): the system title bar is hidden, and off macOS the
// native menu bar too (the app menu stays installed for its accelerators; the page draws it).
import { join } from 'node:path';
import { BrowserWindow, shell, type WebContents, type WebFrameMain } from 'electron';
import { TERMINAL_BG_SWITCH, WINDOW_STATE_CHANNEL, type WindowStateMessage } from '../preload/messages';
import { isAppPage, type AppPage } from './app-page';
import { closeBehavior, CrashReloads } from './lifecycle';
import { resourcePath } from './resources';
import { titleBarOptions } from './title-bar';
import { ExternalOpens, viewerNavigationAllowed, type OpenViewerInfo } from './viewer-protocol';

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
  openViewers: () => readonly OpenViewerInfo[];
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
  contents.on('input-event', (_event, input) => {
    // Any frame's mouse press: the first click on a link in a viewer without the focus counts.
    // Keys only in a viewer frame: typing in a terminal never lets a page's redirect through.
    if (input.type === 'mouseDown' || input.type === 'mouseUp') externalOpens.input(Date.now());
    else if ((input.type === 'keyDown' || input.type === 'rawKeyDown') && viewerFocused(contents)) externalOpens.input(Date.now());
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
  // The app's page opens no windows. A viewer's popup (a `target="_blank"` link, `window.open`)
  // to the web opens in the default browser right after the user's input; any other is dropped.
  contents.setWindowOpenHandler((details) => {
    openOutside(details.url);
    return { action: 'deny' };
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

/** Whether a viewer frame (any frame but the main one) has the keyboard focus. */
function viewerFocused(contents: WebContents): boolean {
  const frame = contents.focusedFrame;
  return frame !== null && frame.parent !== null;
}
