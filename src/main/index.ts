// Electron main: data folder, app start and the main window.
import { app, BrowserWindow } from 'electron';
import { createMainWindow } from './window';

// `MINDAL_DATA_DIR` overrides the data folder (tests, several isolated instances).
// It must be applied before `ready`, because Electron keys its own files on `userData`.
const dataDirOverride = process.env.MINDAL_DATA_DIR;
if (dataDirOverride) app.setPath('userData', dataDirOverride);

app.whenReady().then(() => {
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  // Tray and hide-on-close come in Task 10; for now closing the window quits.
  app.quit();
});
