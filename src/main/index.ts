// Electron main: data folder, single-instance lock, the core (Model, sessions, agent API), the
// CLI shim, the window, the settings window, the tray, the app menu, the IPC bridge and quitting.
//
// Closing the window keeps Mindal running (see `window.ts`); it quits only through the tray, the
// app menu or the dock. While programs run it asks whether to leave them running, for the next start
// to take on, or to stop them; with only idle shells it stops these without asking. A termination
// signal and the end of the user's OS session (logout, restart or shutdown) quit without asking:
// after a signal the programs go on, as after a crash, at the end of the session they stop.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, powerMonitor, protocol, session, type Tray, type WebContents } from 'electron';
import { startCore, type Core, type ProgramsAtShutdown } from '../core/core';
import { MindalError } from '../core/protocol';
import { HostBackend, programForShim } from '../core/session-backend';
import { DARK_THEME } from '../core/terminal-theme';
import type { SessionId, UserCommand } from '../core/types';
import { COMMAND_CHANNEL, type AppCommand } from '../preload/commands';
import { BADGE_CHANNEL, MENU_CHANNEL, SELECT_CHANNEL, TITLE_BAR_COLOR, type BadgeMessage, type PageMenu, type SelectMessage } from '../preload/messages';
import { appPage, permissionGranted } from './app-page';
import { AttentionWatch, badgeDescription, badgeText, type LookState, type Notice, type ViewState } from './attention';
import { fileGate, type AppNotice } from './bridge';
import { writeElectronCliShim } from './cli-shim';
import { setupIpc } from './ipc';
import { corruptStateNotice, leftoversNotice, quitAnswer, quitQuestion, type CloseQuestion } from './lifecycle';
import { applyRoleAction, findMenuItem, menuTemplate, pageMenu, roleAction } from './menu';
import { hostProgram, resourcePath } from './resources';
import { createSettingsWindow } from './settings-window';
import { pageDrawsMenu } from './title-bar';
import { createTray } from './tray';
import { VIEWER_SCHEME, VIEWER_SCHEME_PRIVILEGES } from './viewer-protocol';
import { createMainWindow, viewerFocused } from './window';

// Mindal plays no video. On Linux, Chromium's GPU process otherwise probes VA-API (hardware video
// decoding) at startup and logs `vaInitialize failed` wherever no VA-API driver works (e.g. NVIDIA,
// or no intel-media-driver). Switches must be added before `ready`.
if (process.platform === 'linux') app.commandLine.appendSwitch('disable-accelerated-video-decode');

// The viewers' file pages (`mindal view open`) come from the scheme `mindal-view:`, answered by
// the core (`viewerResponse`). A scheme's privileges must be registered before `ready`.
protocol.registerSchemesAsPrivileged([{ scheme: VIEWER_SCHEME_PRIVILEGES.scheme, privileges: { ...VIEWER_SCHEME_PRIVILEGES.privileges } }]);

// `MINDAL_DATA_DIR` overrides the data folder (tests, several isolated instances).
// A relative value is resolved against the current folder (`app.setPath` needs an absolute path);
// the CLI applies the same rule. It must be applied before `ready`, because Electron keys its
// own files (and the single-instance lock) on `userData`. Without it the data folder is Electron's
// default `userData` for the app named `mindal` (no `productName`), which the CLI computes too.
const dataDirOverride = process.env.MINDAL_DATA_DIR;
if (dataDirOverride) app.setPath('userData', resolve(dataDirOverride));
const dataDir = app.getPath('userData');
/** The window's page; `npm run dev` (electron-vite dev) sets ELECTRON_RENDERER_URL to its dev server. */
const page = appPage(app.isPackaged, process.env, __dirname);
/** The settings window's page. */
const settingsPage = appPage(app.isPackaged, process.env, __dirname, 'settings');

let core: Core | null = null;
/** Settles once the core started (or failed to): a quit during startup waits for it. */
let coreStarted: Promise<void> = Promise.resolve();
let mainWindow: BrowserWindow | null = null;
/** The settings window while it is open (one at a time). */
let settingsWindow: BrowserWindow | null = null;
/** Whether the settings window has been shown: before it paints (`ready-to-show`) it is not revealed. */
let settingsShown = false;
/** Removes the IPC handlers and stops the window bridges (before the core shuts down). */
let stopIpc: (() => void) | null = null;
/** Kept referenced: a collected Tray disappears from the menu bar. */
let tray: Tray | null = null;
/** Set once the core has shut down: the next quit goes through. */
let shutDown = false;
/** A quit was asked for: what runs is being found out, or the question stands. */
let confirmingQuit = false;
/** The quit question stands. */
let askingToQuit = false;
/** Shutting down (a confirmed quit, a signal, the end of the OS session): the window may close. */
let quitting = false;
/** The shutdown that ends with the exit, once started. */
let exiting: Promise<void> | null = null;
/** The main window's page for `mindal session select`: loaded or not, and the selection waiting for it. */
let selectPage: { ready: boolean; pending: SelectMessage | null } = { ready: false, pending: null };
/** What the main window's page last reported it shows (`app.viewState`); reset when the page goes away. */
let view: ViewState = { selected: null, focused: false };
/** The notifications and the badge (once the core has started). */
let attention: AttentionWatch<unknown> | null = null;
/**
 * `MINDAL_TEST_NOTIFICATIONS=1` (tests): notifications are recorded in
 * `globalThis.mindalTestNotifications` instead of shown, `globalThis.mindalTestClicks[i]()` clicks
 * the `i`th one (the same handler as a real click), and the badge's number is kept in
 * `globalThis.mindalTestBadge` too (Linux CI has no notification daemon; tests show nothing).
 */
const testNotifications = process.env.MINDAL_TEST_NOTIFICATIONS === '1';

/** Whether each window's page shows a split (`app.splitShown`): the pane keys of its viewer frames. */
const splitShownIn = new WeakMap<WebContents, boolean>();

function openWindow(): BrowserWindow {
  const window = createMainWindow({
    page,
    quitting: () => quitting,
    onSessionEnd: () => void shutdownAndExit('stop'),
    terminalBackground: core?.settings().terminalTheme.background ?? DARK_THEME.background,
    openViewers: () => core?.openViewers() ?? [],
    viewerSession: (url) => core?.viewerSession(url) ?? null,
    // Called only once the window exists (its key handler).
    splitShown: () => !window.isDestroyed() && (splitShownIn.get(window.webContents) ?? false),
    commands: () => core?.settings().commands ?? [],
  });
  // Whether the page can receive a selection: not while it loads (at start, a reload after a
  // crash, View → Reload) or after its renderer is gone. Once loaded (its listener is set by then:
  // `main.ts` has no top-level await), the selection that waited is sent.
  selectPage = { ready: false, pending: null };
  const target = selectPage;
  const contents = window.webContents;
  // When the page goes away (a navigation or its renderer gone), the user looks at no session
  // until the new page reports what it shows (it may report before `did-finish-load`).
  contents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    target.ready = false;
    view = { selected: null, focused: false };
  });
  contents.on('render-process-gone', () => {
    target.ready = false;
    view = { selected: null, focused: false };
  });
  contents.on('did-finish-load', () => {
    target.ready = true;
    const message = target.pending;
    target.pending = null;
    if (message && !window.isDestroyed()) contents.send(SELECT_CHANNEL, message);
    // A new page draws the Windows badge again.
    if (attention && process.platform === 'win32') setBadge(attention.badgeCount);
  });
  return window;
}

function showWindow(): void {
  if (quitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (core) mainWindow = openWindow();
    return;
  }
  reveal(mainWindow);
}

/**
 * Opens the settings window (Settings… in the menu, Cmd/Ctrl+,), or brings the open one forward.
 * It does not keep the app from quitting: it closes with it.
 */
function openSettings(): void {
  if (quitting || !core) return;
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    // Not painted yet: it shows itself, focused, once it has (an earlier reveal would show an empty window).
    if (settingsShown) reveal(settingsWindow);
    return;
  }
  const window = createSettingsWindow({ page: settingsPage, background: TITLE_BAR_COLOR });
  settingsWindow = window;
  settingsShown = false;
  window.once('show', () => {
    if (settingsWindow === window) settingsShown = true;
  });
  window.on('closed', () => {
    if (settingsWindow === window) settingsWindow = null;
  });
}

/** Brings a window forward: restored if minimized, shown and focused. */
function reveal(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/**
 * `mindal session select`: the window selects the session (unfolding the sessions above it). A
 * hidden or minimized window is shown without the focus (`showInactive`), so an agent does not
 * take it from the app the user works in. On Linux `showInactive` leaves a minimized window
 * minimized: it is restored first.
 */
function selectInWindow(session: SessionId): void {
  const window = mainWindow;
  if (quitting || !window || window.isDestroyed()) throw new MindalError('no_window', 'Mindal has no window');
  const shown = !window.isVisible() || window.isMinimized();
  if (shown && process.platform === 'linux' && window.isMinimized()) window.restore();
  if (shown) window.showInactive();
  sendSelect(window, { session, shown });
}

/** Sends a selection to the window's page; a page that is not ready gets the last one once it has loaded. */
function sendSelect(window: BrowserWindow, message: SelectMessage): void {
  if (selectPage.ready) window.webContents.send(SELECT_CHANNEL, message);
  else selectPage.pending = message;
}

/** A notification's click: the window is shown and focused and selects the session. */
function openFromNotification(session: SessionId): void {
  showWindow();
  const window = mainWindow;
  if (quitting || !window || window.isDestroyed() || !core?.model.getSession(session)) return;
  // The user asked for the session: the terminal takes the keyboard.
  sendSelect(window, { session, shown: true });
}

/** What the user looks at: the main window shown and focused, and the session its page shows. */
function look(): LookState {
  const window = mainWindow;
  const visible = !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
  return { selected: view.selected, focused: visible && view.focused && window.isFocused(), visible };
}

/** Shows a system notification (recorded instead under `MINDAL_TEST_NOTIFICATIONS=1`). */
function showNotification(notice: Notice, release: () => void): unknown {
  const click = (): void => {
    release();
    openFromNotification(notice.session);
  };
  if (testNotifications) {
    const test = globalThis as { mindalTestNotifications?: Notice[]; mindalTestClicks?: (() => void)[] };
    (test.mindalTestNotifications ??= []).push({ ...notice });
    (test.mindalTestClicks ??= []).push(click);
    return notice;
  }
  if (!Notification.isSupported()) {
    release();
    return notice;
  }
  const notification = new Notification({ title: notice.title, body: notice.body, silent: notice.silent });
  notification.on('click', click);
  // On Windows `close` also comes when the toast times out (`timedOut`) or the app is hidden
  // (`applicationHidden`), while the notification stays in the Action Center and can still be
  // clicked: it stays referenced then.
  notification.on('close', ({ reason }) => {
    if (reason !== 'timedOut' && reason !== 'applicationHidden') release();
  });
  notification.on('failed', release);
  notification.show();
  return notification;
}

/**
 * The badge: the dock's (macOS) or the launcher's (Linux, where the desktop supports a count)
 * number; on Windows the taskbar button's overlay icon, which the page draws.
 */
function setBadge(count: number): void {
  if (testNotifications) (globalThis as { mindalTestBadge?: number }).mindalTestBadge = count;
  if (process.platform !== 'win32') {
    app.setBadgeCount(count);
    return;
  }
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  if (count === 0) window.setOverlayIcon(null, '');
  else if (selectPage.ready) window.webContents.send(BADGE_CHANNEL, { count, text: badgeText(count) } satisfies BadgeMessage);
}

/** The badge the page drew: shown when it is still the badge's number. */
function showBadgeImage(count: number, image: string, window: BrowserWindow | null): void {
  if (process.platform !== 'win32' || !window || window !== mainWindow || window.isDestroyed() || attention?.badgeCount !== count) return;
  window.setOverlayIcon(nativeImage.createFromDataURL(image), badgeDescription(count));
}

/**
 * The folder picker for a new workspace: a sheet on macOS, on the window shown first when it is
 * hidden or minimized (as `confirmClose`). `MINDAL_TEST_PICK_FOLDER` answers it in tests.
 */
async function pickFolder(window: BrowserWindow | null): Promise<string | null> {
  const stub = process.env.MINDAL_TEST_PICK_FOLDER;
  if (stub) return resolve(stub);
  const options: Electron.OpenDialogOptions = {
    title: 'New workspace',
    buttonLabel: 'Open as workspace',
    properties: ['openDirectory', 'createDirectory'],
  };
  const parent = window && !window.isDestroyed() ? window : null;
  // A sheet on a hidden or minimized window would hang unseen.
  if (parent && (!parent.isVisible() || parent.isMinimized())) reveal(parent);
  const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

/**
 * A menu command goes to the main window. With the settings window focused, Close Session (⌘W)
 * closes the settings window instead, as ⌘W closes a macOS Settings window; any other command
 * brings the main window forward first (shown when hidden or minimized), as a macOS app's main
 * window comes forward for ⌘T, so what it does is seen.
 */
function sendCommand(command: AppCommand): void {
  const settings = settingsWindow;
  const fromSettings = !!settings && !settings.isDestroyed() && settings.isFocused();
  if (fromSettings && command.command === 'session.close') {
    settings.close();
    return;
  }
  const target = mainWindow;
  if (!target || target.isDestroyed()) return;
  if (fromSettings) reveal(target);
  target.webContents.send(COMMAND_CHANNEL, command);
}

/**
 * Installs the app menu with the user's own commands, again when they change. Off macOS Electron
 * gives it to every open window: the main window's menu bar stays hidden, the settings window has none.
 */
function installMenu(commands: readonly UserCommand[]): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({ platform: process.platform, commands, send: sendCommand, openSettings })));
  if (process.platform !== 'darwin') {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMenuBarVisibility(false);
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.removeMenu();
  }
  // Its page draws the menu off macOS.
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(MENU_CHANNEL);
}

/** The app menu as the page draws it: off macOS (or with `MINDAL_TEST_PAGE_MENU=1`), else null. */
function appMenu(): PageMenu | null {
  return pageDrawsMenu(process.platform, process.env) ? pageMenu(Menu.getApplicationMenu()?.items ?? []) : null;
}

/**
 * Runs the installed app menu's item with a page id for `contents` and its window, as the native
 * menu does: a role through `roleAction()` (on macOS `MenuItem.click()` does not run most roles),
 * any other item through its click. False when the page draws no menu (macOS) or there is no such
 * (enabled) item.
 */
function runMenuItem(id: string, contents: WebContents, window: BrowserWindow | null): boolean {
  if (!pageDrawsMenu(process.platform, process.env)) return false;
  const item = findMenuItem(Menu.getApplicationMenu()?.items ?? [], id);
  if (!item) return false;
  const action = roleAction(item.role);
  if (action) {
    applyRoleAction(action, { contents, window, app });
  } else {
    // `click(event, focusedWindow, focusedWebContents)`: Electron types it as a bare `Function`.
    const clickable = item as unknown as { click(event: unknown, window?: BrowserWindow, contents?: WebContents): void };
    clickable.click(undefined, window ?? undefined, contents);
  }
  return true;
}

/**
 * Shows a question and resolves with the chosen button's index: the first button is the default,
 * the last is Cancel (Esc). A sheet on macOS, on the window shown first when it is hidden or
 * minimized. `signal` takes the question away.
 */
async function ask(question: CloseQuestion, window: BrowserWindow | null, signal?: AbortSignal): Promise<number> {
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    buttons: question.buttons,
    defaultId: 0,
    cancelId: question.buttons.length - 1,
    // Windows shows custom labels such as Close All as command links otherwise.
    noLink: true,
    message: question.message,
    detail: question.detail,
    signal,
  };
  const parent = window && !window.isDestroyed() ? window : null;
  // Hidden (macOS: ⌘W reaches the app menu with the window closed to the tray) or minimized: show
  // the window first, or a sheet on it would hang unseen.
  if (parent && (!parent.isVisible() || parent.isMinimized())) reveal(parent);
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return response;
}

/**
 * Asks before closing a session or workspace (`ask`): the default button closes, as VS Code's
 * question before killing a terminal's process. An agent that closes the target takes the question
 * away. `MINDAL_TEST_AUTO_CONFIRM=1` answers the default button (tests).
 */
async function confirmClose(question: CloseQuestion, signal: AbortSignal, window: BrowserWindow | null): Promise<number> {
  return process.env.MINDAL_TEST_AUTO_CONFIRM === '1' ? 0 : ask(question, window, signal);
}

/** A failed start: says why, stops what already started (not the programs that it found running) and exits 1. */
async function failStart(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  console.error('Mindal could not start:', error);
  dialog.showErrorBox('Mindal could not start', message);
  shutDown = true;
  stopIpc?.();
  stopIpc = null;
  try {
    await core?.shutdown('leaveFound');
  } catch (shutdownError) {
    console.error('Mindal: shutting down failed:', shutdownError);
  }
  app.exit(1);
}

/**
 * Grants web permissions (camera, microphone, geolocation, storage access, …) only as
 * `permissionGranted` allows: the viewers load pages from anywhere into this session, and
 * Electron grants every request without a handler.
 */
function denyPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(permissionGranted(page, permission, details.requestingUrl));
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, _origin, details) => permissionGranted(page, permission, details.requestingUrl));
}

/**
 * Answers the viewer scheme from the core: an open viewer's file in its scope (streamed, with the
 * request's `Range`), its rendered markdown or a helper page; anything else 404.
 */
function handleViewerScheme(started: Core): void {
  protocol.handle(VIEWER_SCHEME, async (request) => {
    try {
      const answer = await started.viewerResponse(request.url, request.headers.get('range'));
      // A Buffer is a view, typed over `ArrayBufferLike`; a small one shares Node's pooled memory
      // with other Buffers. `Response` copies only the view's own bytes (the Fetch spec copies a
      // BufferSource body), so it never sends or keeps the rest of the pool.
      const body = Buffer.isBuffer(answer.body)
        ? (answer.body as Uint8Array<ArrayBuffer>)
        : (Readable.toWeb(answer.body) as ReadableStream<Uint8Array<ArrayBuffer>>);
      return new Response(body, { status: answer.status, headers: answer.headers });
    } catch (error) {
      console.error('Mindal: a viewer request failed:', error);
      return new Response('Mindal could not answer this request.', {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
  });
}

/** A positive whole number from a test-only variable, or undefined. */
function testLimit(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** `MINDAL_TEST_CLAUDE_SESSIONS_GATE=<path>`: the listing waits for that file (unpackaged app only). */
function claudeSessionsGate(): (() => Promise<void>) | undefined {
  const path = process.env.MINDAL_TEST_CLAUDE_SESSIONS_GATE;
  return path && !app.isPackaged ? fileGate(path) : undefined;
}

async function start(): Promise<void> {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const backend = new HostBackend({ dataDir, program: hostProgram() });
    core = await startCore({
      dataDir,
      backend,
      api: true,
      // The tests' shell (a command line used as is); the user's login shell otherwise.
      shellOverride: process.env.MINDAL_TEST_SHELL || undefined,
      onSelect: selectInWindow,
      // Under `npm run dev` the page is the Vite dev server's: no viewer may show its origin.
      refusedViewerOrigins: page.kind === 'url' ? [page.url] : undefined,
      // Only once the socket is ours: a Mindal already serving this folder keeps its shim.
      beforeStart: async () => {
        await writeElectronCliShim(join(dataDir, 'bin'), dataDir, await programForShim(backend));
      },
    });
    handleViewerScheme(core);
    denyPermissions();
    // What went wrong at the start: the window says so until the user dismisses it.
    const { corruptStateCopy, leftoversError } = core;
    let noticeText: string | null = [
      ...(corruptStateCopy === null ? [] : [corruptStateNotice(corruptStateCopy)]),
      ...(leftoversError === null ? [] : [leftoversNotice(leftoversError)]),
    ].join(' ') || null;
    const notice: AppNotice = { text: () => noticeText, dismiss: () => (noticeText = null) };
    stopIpc = setupIpc({
      core,
      // The settings page acts only on `settings.changed`.
      pages: [{ page }, { page: settingsPage, events: ['settings.changed'] }],
      pickFolder,
      notice,
      openSettings,
      windowOf: (contents) => BrowserWindow.fromWebContents(contents),
      appMenu,
      runMenuItem,
      windowState: (window) => ({
        fullScreen: window?.isFullScreen() ?? false,
        focused: window?.isFocused() ?? false,
        viewerFocused: window ? viewerFocused(window.webContents) : false,
      }),
      confirmClose,
      onViewState: (next, window) => {
        if (window && window === mainWindow) view = next;
      },
      badgeImage: showBadgeImage,
      onSplitShown: (shown, contents) => splitShownIn.set(contents, shown),
      // E2E holds the Claude sessions listing back until this file exists (the menu's `Loading…`).
      claudeSessionsGate: claudeSessionsGate(),
      // Lower flow-control limits let E2E tests force a resync.
      maxPendingChars: testLimit('MINDAL_TEST_MAX_PENDING_CHARS'),
      maxUnackedChars: testLimit('MINDAL_TEST_MAX_UNACKED_CHARS'),
    });
    let menuCommands = JSON.stringify(core.settings().commands);
    installMenu(core.settings().commands);
    core.model.subscribe((message) => {
      if (message.event !== 'settings.changed') return;
      const { commands } = message.data;
      if (JSON.stringify(commands) === menuCommands) return;
      menuCommands = JSON.stringify(commands);
      installMenu(commands);
    });
    // The unpackaged app has Electron's dock icon otherwise. `icon-mac.png` follows Apple's icon
    // grid (padding and shadow), so the icon is as large as the other apps' icons.
    if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(resourcePath('icon-mac.png'));
    // The window's background follows the terminal theme (what a reload shows before the page paints).
    core.model.subscribe((message) => {
      if (message.event !== 'settings.changed' || !mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.setBackgroundColor(message.data.terminalTheme.background);
    });
    mainWindow = openWindow();
    const started = core;
    attention = new AttentionWatch({
      sessions: () => started.model.listSessions(),
      workspaceName: (id) => started.model.getWorkspace(id)?.name,
      settings: () => started.model.getSettings().values,
      look,
      show: showNotification,
      setBadge,
    });
    const watch = attention;
    core.model.subscribe((message) => watch.onEvent(message));
    tray = createTray({ show: showWindow, quit: () => app.quit() });
  } catch (error) {
    await failStart(error);
    return;
  }

  // The dock icon (macOS) shows the hidden window.
  app.on('activate', () => showWindow());
}

/** Brings Mindal and its main window to the front, wherever the user asked for the quit (the tray, the dock). */
function bringForward(): void {
  if (process.platform === 'darwin') app.focus({ steal: true });
  if (mainWindow && !mainWindow.isDestroyed()) reveal(mainWindow);
}

/**
 * What a quit does with the sessions' programs: asked while any runs, `stop` without a question when
 * only idle shells are there. Null: Mindal does not quit. The question always stands on the main
 * window: on macOS one without a window holds up everything in main until it is answered, the
 * agents' requests and a termination signal too. `MINDAL_TEST_AUTO_CONFIRM=1`: `stop` (tests).
 */
async function confirmQuit(): Promise<ProgramsAtShutdown | null> {
  if (process.env.MINDAL_TEST_AUTO_CONFIRM === '1' || !core) return 'stop';
  const { model } = core;
  const programs = await core.programsToLose();
  const running = [...programs].map(([id, program]) => ({ session: model.getSession(id)?.name ?? null, program }));
  const question = quitQuestion(running, model.listSessions().some((session) => session.overlay !== null));
  if (!question) return 'stop';
  // A signal or the end of the OS session came meanwhile.
  if (quitting) return null;
  bringForward();
  askingToQuit = true;
  try {
    return quitAnswer(await ask(question, mainWindow));
  } finally {
    askingToQuit = false;
  }
}

// One Mindal per data folder: a second launch focuses the first one's window and exits.
if (!app.requestSingleInstanceLock()) {
  shutDown = true;
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  coreStarted = app.whenReady().then(start, failStart);
}

/**
 * Saves the history and the state, stops every session's program or leaves them running, and exits;
 * runs once. It waits for the core's start (a quit during startup).
 */
function shutdownAndExit(programs: ProgramsAtShutdown): Promise<void> {
  exiting ??= (async () => {
    quitting = true;
    await coreStarted;
    try {
      await core?.shutdown(programs);
    } catch (error) {
      console.error('Mindal: shutting down failed:', error);
    }
    // Last: the window is still alive while the core shuts down, and its requests must still be
    // answered (an error reply), not fail with "No handler registered".
    stopIpc?.();
    stopIpc = null;
    shutDown = true;
    tray?.destroy();
    tray = null;
    app.exit(0);
  })();
  return exiting;
}

// Quitting (tray, app menu, dock, `app.quit()`): ask if programs run, then shut down and exit. What is
// answered holds for everything that runs by then. A second quit only shows the question again.
app.on('before-quit', (event) => {
  if (shutDown) return;
  event.preventDefault();
  if (quitting) return;
  if (askingToQuit) bringForward();
  if (confirmingQuit) return;
  confirmingQuit = true;
  void coreStarted
    .then(() => confirmQuit())
    .catch((error: unknown) => {
      console.error('Mindal: the quit confirmation failed:', error);
      return null;
    })
    .then((programs) => {
      confirmingQuit = false;
      if (programs !== null) void shutdownAndExit(programs);
    });
});

// A termination signal (`kill`, Ctrl+C in a terminal, a Linux logout) quits without asking:
// nobody may be there to answer, and the system kills the app soon. The sessions' programs go on
// for the next start: a killed Mindal must not take them with it. These listeners replace
// Electron's own handlers, which would go through `before-quit` and its question; registered
// before `ready`, Electron's handlers (installed later) would replace them instead.
void app.whenReady().then(() => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => void shutdownAndExit('leave'));
  }
  // Logout, restart or shutdown (macOS, Linux; Windows uses the window's `session-end`): stop the
  // programs, which would not outlive it anyway, and quit
  // without the question, which would cancel the system's termination ("Mindal interrupted …").
  // preventDefault asks the system to wait for the shutdown, which exits the app when done (the
  // docs pass an event with it; Electron's typings leave the argument out).
  powerMonitor.on('shutdown', ((event?: Electron.Event) => {
    event?.preventDefault?.();
    void shutdownAndExit('stop');
  }) as () => void);
});

// The window never really closes before quitting (it hides), but Electron would quit on this
// event without a listener.
app.on('window-all-closed', () => {});
