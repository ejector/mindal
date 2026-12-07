// Electron main: data folder, single-instance lock, the core (Model, sessions, agent API), the
// CLI shim, the window, the app menu and the IPC bridge.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, Menu } from 'electron';
import { startCore, type Core } from '../core/core';
import { COMMAND_CHANNEL, type AppCommand } from '../preload/commands';
import { writeElectronCliShim } from './cli-shim';
import { setupIpc } from './ipc';
import { menuTemplate } from './menu';
import { createMainWindow } from './window';

// `MINDAL_DATA_DIR` overrides the data folder (tests, several isolated instances).
// A relative value is resolved against the current folder (`app.setPath` needs an absolute path);
// the CLI applies the same rule. It must be applied before `ready`, because Electron keys its
// own files (and the single-instance lock) on `userData`. Without it the data folder is Electron's
// default `userData` for the app named `mindal` (no `productName`), which the CLI computes too.
const dataDirOverride = process.env.MINDAL_DATA_DIR;
if (dataDirOverride) app.setPath('userData', resolve(dataDirOverride));
const dataDir = app.getPath('userData');

let core: Core | null = null;
/** Settles once the core started (or failed to): a quit during startup waits for it. */
let coreStarted: Promise<void> = Promise.resolve();
let mainWindow: BrowserWindow | null = null;
/** Removes the IPC handlers and stops the window bridges (before the core shuts down). */
let stopIpc: (() => void) | null = null;
/** Set once the core has shut down: the next quit goes through. */
let shutDown = false;
let quitting = false;

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (core) mainWindow = createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** The folder picker for a new workspace; `MINDAL_TEST_PICK_FOLDER` answers it in tests. */
async function pickFolder(window: BrowserWindow | null): Promise<string | null> {
  const stub = process.env.MINDAL_TEST_PICK_FOLDER;
  if (stub) return resolve(stub);
  const options: Electron.OpenDialogOptions = {
    title: 'New workspace',
    buttonLabel: 'Open as workspace',
    properties: ['openDirectory', 'createDirectory'],
  };
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

/** A menu command goes to the window (the focused one, else the main window). */
function sendCommand(command: AppCommand): void {
  const target = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (target && !target.isDestroyed()) target.webContents.send(COMMAND_CHANNEL, command);
}

/** A failed start: says why, stops what already started and exits 1. */
async function failStart(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  console.error('Mindal could not start:', error);
  dialog.showErrorBox('Mindal could not start', message);
  shutDown = true;
  stopIpc?.();
  stopIpc = null;
  try {
    await core?.shutdown();
  } catch (shutdownError) {
    console.error('Mindal: shutting down failed:', shutdownError);
  }
  app.exit(1);
}

/** A positive whole number from a test-only variable, or undefined. */
function testLimit(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function start(): Promise<void> {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    core = await startCore({
      dataDir,
      api: true,
      // The tests' shell (a command line used as is); the user's login shell otherwise.
      shellOverride: process.env.MINDAL_TEST_SHELL || undefined,
      // Only once the socket is ours: a Mindal already serving this folder keeps its shim.
      beforeStart: () => {
        writeElectronCliShim(join(dataDir, 'bin'), dataDir);
      },
    });
    stopIpc = setupIpc({
      core,
      pickFolder,
      windowOf: (contents) => BrowserWindow.fromWebContents(contents),
      // Lower flow-control limits let E2E tests force a resync.
      maxPendingChars: testLimit('MINDAL_TEST_MAX_PENDING_CHARS'),
      maxUnackedChars: testLimit('MINDAL_TEST_MAX_UNACKED_CHARS'),
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({ platform: process.platform, send: sendCommand })));
    mainWindow = createMainWindow();
  } catch (error) {
    await failStart(error);
    return;
  }

  app.on('activate', () => showWindow());
}

// One Mindal per data folder: a second launch focuses the first one's window and exits.
if (!app.requestSingleInstanceLock()) {
  shutDown = true;
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  coreStarted = app.whenReady().then(start, failStart);
}

// Quitting saves the history and the state and stops every session first.
app.on('before-quit', (event) => {
  if (shutDown) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  const done = (): void => {
    shutDown = true;
    app.exit(0);
  };
  void coreStarted
    .then(() => {
      stopIpc?.();
      stopIpc = null;
      return core?.shutdown();
    })
    .then(done, (error: unknown) => {
      console.error('Mindal: shutting down failed:', error);
      done();
    });
});

app.on('window-all-closed', () => {
  // Tray and hide-on-close come in Task 10; for now closing the window quits.
  app.quit();
});
