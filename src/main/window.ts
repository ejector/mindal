// The main BrowserWindow. Closing it keeps Mindal running (hidden on macOS and Windows, minimized
// on Linux); a crashed window reloads, and the renderer re-reads the state and re-attaches its
// sessions with snapshots (the bridge in `ipc.ts` forgets what the dead renderer had attached).
// The window shows only the app's page: it never navigates elsewhere (a link, a dropped file) and
// opens no other windows, so no other page gets the preload's `window.mindal`.
// The page draws the title bar (`title-bar.ts`): the system title bar is hidden, and off macOS the
// native menu bar too (the app menu stays installed for its accelerators; the page draws it).
import { join } from 'node:path';
import { BrowserWindow, type WebContents } from 'electron';
import { TERMINAL_BG_SWITCH, WINDOW_STATE_CHANNEL, type WindowStateMessage } from '../preload/messages';
import { isAppPage, type AppPage } from './app-page';
import { closeBehavior, CrashReloads } from './lifecycle';
import { resourcePath } from './resources';
import { titleBarOptions } from './title-bar';

export interface MainWindowOptions {
  /** The page to show (see `app-page.ts`). */
  page: AppPage;
  /** True while the app quits: the window may close then. */
  quitting: () => boolean;
  /** The user logs out or the system shuts down (Windows: Electron emits no `before-quit` then). */
  onSessionEnd: () => void;
  /** The terminal theme's background (`#rrggbb`): the window's own and the page's first one. */
  terminalBackground: string;
}

/**
 * Keeps a window's contents on its page: navigation a page starts (a dropped file the renderer
 * did not cancel, a link) is cancelled, in every frame, unless it goes to that page itself (which
 * reloads it), and no other window opens. Loads from main and reloads do not emit these events.
 * The main window and the settings window use it.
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

  // macOS hides the traffic lights in full screen: the page's bar drops their gap.
  const sendWindowState = () => {
    if (win.isDestroyed()) return;
    const message: WindowStateMessage = { fullScreen: win.isFullScreen() };
    win.webContents.send(WINDOW_STATE_CHANNEL, message);
  };
  win.on('enter-full-screen', sendWindowState);
  win.on('leave-full-screen', sendWindowState);

  const page = options.page;
  keepToPage(win.webContents, page);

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
