// The main BrowserWindow. Closing it keeps Mindal running (hidden on macOS and Windows, minimized
// on Linux); a crashed window reloads, and the renderer re-reads the state and re-attaches its
// sessions with snapshots (the bridge in `ipc.ts` forgets what the dead renderer had attached).
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { closeBehavior, CrashReloads } from './lifecycle';
import { resourcePath } from './resources';

export interface MainWindowOptions {
  /** True while the app quits: the window may close then. */
  quitting: () => boolean;
  /** The user logs out or the system shuts down (Windows: Electron emits no `before-quit` then). */
  onSessionEnd: () => void;
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    title: 'Mindal',
    width: 1200,
    height: 800,
    minWidth: 600,
    minHeight: 400,
    backgroundColor: '#1e1e1e',
    // Windows and Linux take the window's icon from here; macOS from the dock (`index.ts`).
    icon: resourcePath('icon.png'),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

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

  // `npm run dev` (electron-vite dev) sets ELECTRON_RENDERER_URL to its dev server.
  const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
  const load = devUrl ? win.loadURL(devUrl) : win.loadFile(join(__dirname, '../renderer/index.html'));
  load.catch((error: unknown) => {
    // `ready-to-show` may never fire after a failed load; show the window so the app is not invisible.
    console.error('Mindal: failed to load the window contents:', error);
    if (!win.isDestroyed()) win.show();
  });

  return win;
}
