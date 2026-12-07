// The main BrowserWindow.
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    title: 'Mindal',
    width: 1200,
    height: 800,
    minWidth: 600,
    minHeight: 400,
    backgroundColor: '#1e1e1e',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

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
