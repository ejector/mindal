// Electron main: data folder, app start and the main window.
import { resolve } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { createMainWindow } from './window';

// `MINDAL_DATA_DIR` overrides the data folder (tests, several isolated instances).
// A relative value is resolved against the current folder (`app.setPath` needs an absolute path);
// the CLI applies the same rule. It must be applied before `ready`, because Electron keys its
// own files on `userData`.
const dataDirOverride = process.env.MINDAL_DATA_DIR;
if (dataDirOverride) app.setPath('userData', resolve(dataDirOverride));

app.whenReady().then(() => {
  createMainWindow();

  app.on('activate', () => {
    // Show the existing window (it may be hidden), or create one if there is none.
    const [existing] = BrowserWindow.getAllWindows();
    if (existing) existing.show();
    else createMainWindow();
  });
});

app.on('window-all-closed', () => {
  // Tray and hide-on-close come in Task 10; for now closing the window quits.
  app.quit();
});
