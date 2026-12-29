// The settings window: the app settings with a control each (`settings.html`). Main keeps one at a
// time (`index.ts`). A normal window with the system's frame and title bar on every OS, no menu
// bar off macOS (the app menu's accelerators stay with the main window there); closing it
// destroys it (it never hides to the tray). Like the main window, it shows only its own page: it
// never navigates elsewhere and opens no other windows, so no other page gets `window.mindal`.
import { join } from 'node:path';
import { BrowserWindow } from 'electron';
import type { AppPage } from './app-page';
import { resourcePath } from './resources';
import { keepToPage } from './window';

export interface SettingsWindowOptions {
  /** The settings page (see `app-page.ts`). */
  page: AppPage;
  /** The window's background before the page paints (`#rrggbb`). */
  background: string;
}

export function createSettingsWindow(options: SettingsWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    title: 'Settings',
    width: 640,
    height: 720,
    minWidth: 480,
    minHeight: 400,
    resizable: true,
    backgroundColor: options.background,
    icon: resourcePath('icon.png'),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Off macOS the window has no menu bar: the app menu belongs to the main window.
  if (process.platform !== 'darwin') win.removeMenu();

  win.once('ready-to-show', () => win.show());

  const page = options.page;
  keepToPage(win.webContents, page);

  // The title stays "Settings" (the page's own title would replace it).
  win.on('page-title-updated', (event) => event.preventDefault());

  const load = page.kind === 'url' ? win.loadURL(page.url) : win.loadFile(page.path);
  load.catch((error: unknown) => {
    console.error('Mindal: failed to load the settings window:', error);
    if (!win.isDestroyed()) win.show();
  });

  return win;
}
