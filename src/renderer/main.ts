// Renderer entry: the window's state (from `app.state` and Model events), the title bar, the
// sidebar, the terminal area and the app menu's commands. Everything is asked of main; the window stores
// only the sidebar's width (in `localStorage`).
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import type { ClaudeSessionOffer, Overlay, OverlayId, Session, SessionId, SettingsState, UserCommand, Viewer, Workspace, WorkspaceId } from '../core/types';
import type { AppCommand } from '../preload/commands';
import {
  TITLE_BAR_COLOR,
  TITLE_BAR_HEIGHT,
  TRAFFIC_LIGHT_GAP,
  type PageMenu,
  type PageMenuItem,
  type WindowState,
  type WindowStateMessage,
} from '../preload/messages';
import { settingsMessage, settingsProperties, TerminalZoom } from './app-settings';
import { drawBadge } from './badge-image';
import { showPopupMenu } from './popup-menu';
import { nextAttention, sessionByNumber, shouldMarkSeen, stepSession } from './navigation';
import { closeTarget, type OverlayDebug } from './overlay';
import { commandFor } from './shortcuts';
import { menuJoin, stepPane } from './split-layout';
import { Sidebar, type ContextMenu } from './sidebar';
import { SidebarSash } from './sidebar-sash';
import { AppState } from './state';
import { DEFAULT_LOOK, TerminalArea } from './terminal-view';
import { barTitle, windowTitle } from './title';
import type { ViewerDebug } from './viewer-view';
import { TitleBar } from './title-bar';
import { foldedAncestors, shownAs, visibleSessions } from './tree';

const api = window.mindal;
const sidebarElement = document.getElementById('sidebar')!;
const terminalElement = document.getElementById('terminal-area')!;
sidebarElement.dataset.platform = api.platform;
// The bar's height, colour and traffic-light gap come from main's constants, which the window
// frame uses too.
document.documentElement.style.setProperty('--titlebar-height', `${TITLE_BAR_HEIGHT}px`);
document.documentElement.style.setProperty('--sidebar-bg', TITLE_BAR_COLOR);
document.documentElement.style.setProperty('--traffic-light-gap', `${TRAFFIC_LIGHT_GAP}px`);
document.documentElement.style.setProperty('--terminal-font', DEFAULT_LOOK.fontFamily);
// The theme's background as main knew it when it made the window, until the settings arrive.
if (api.terminalBackground !== null) document.documentElement.style.setProperty('--terminal-bg', api.terminalBackground);
const titleBar = new TitleBar(document.getElementById('titlebar')!, api.platform);

const state = new AppState();
/** The user's own commands (`commands` in the settings file): their keys. */
let userCommands: readonly UserCommand[] = [];
titleBar.setTitle(barTitle(state));
const terminals = new TerminalArea(terminalElement, {
  isLocked: (session) => state.session(session)?.userInput === 'locked',
  barOf: (session) => state.session(session)?.bar ?? [],
  // A click or the focus in a pane selects its session; the focus stays where it went.
  activate: (session) => {
    if (state.selected !== session) actions.selectSession(session, false);
  },
  splitOf: (session) => state.splitOf(session),
  resizeSplit: (split, sizes) => run('split.resize', { split, sizes }),
  splitShown,
  commands: () => userCommands,
  viewerOf: (session) => state.session(session)?.viewer ?? null,
  overlayOf: (session) => state.session(session)?.overlay ?? null,
  closeOverlay: (session, overlay) => void closeOverlay(session, overlay),
  closeViewer: (session) => void closeViewer(session),
  openViewerInBrowser: (session) => void run('app.openViewer', { session }),
  windowFocused: () => hasFocus(),
  // Unknown (no answer) counts as held: nothing is taken then.
  viewerHasKeyboard: () => api.invoke<WindowStateMessage>('app.windowState').then((state) => state.viewerFocused, () => true),
});

/**
 * Closes a session's viewer (its Close button, Close Session on its pane); the session stays and
 * its terminal takes the keyboard focus when it is the focused pane. The viewer is gone by the
 * answer (its `session.viewer` event comes first).
 */
async function closeViewer(session: SessionId): Promise<void> {
  await run('view.close', { session });
  if (state.selected === session && !sidebar.hasFocus()) terminals.focus();
}

/**
 * Closes what runs over a session with its program (Close Session on its pane, a key once it has
 * ended); the session or its viewer takes the keyboard focus as after `closeViewer`.
 */
async function closeOverlay(session: SessionId, overlay: OverlayId): Promise<void> {
  await run('overlay.close', { session, overlay });
  if (state.selected === session && !sidebar.hasFocus()) terminals.focus();
}

/** Whether the window shows a split: off macOS the pane keys (Alt+Left/Right) are the app's only then. */
function splitShown(): boolean {
  return state.panes().split !== null;
}

/** A short message at the bottom of the window (a failed action). */
const errorBar = document.createElement('div');
errorBar.className = 'error-bar';
errorBar.hidden = true;
errorBar.setAttribute('role', 'alert');
document.body.appendChild(errorBar);
let errorTimer = 0;
/** Whether the message shown is about the settings file (fixing the file takes it away). */
let errorFromSettings = false;
function showError(error: unknown): void {
  errorBar.textContent = error instanceof Error ? error.message : String(error);
  errorBar.hidden = false;
  errorFromSettings = false;
  clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => (errorBar.hidden = true), 5000);
}

/** Whether settings have been applied (an event that arrives before `app.state` wins over its answer). */
let settingsKnown = false;
/** The terminals' text size: `terminal.font-size` and the zoom (not saved). */
const zoom = new TerminalZoom(DEFAULT_LOOK.fontSize);
/** The terminals' font and theme from the settings. */
let look = DEFAULT_LOOK;

/** Gives every terminal the font and theme from the settings and the zoomed size. */
function applyLook(): void {
  terminals.setLook({ ...look, fontSize: zoom.size });
}

/**
 * Applies the app settings: the session bars' height, text size and colour (the terminal area's
 * ResizeObserver refits the shown terminals to the space the bars leave), the terminals' font,
 * size and theme (a new `terminal.font-size` ends the zoom). The file's problems show at the
 * bottom of the window; settings without problems take away a message about the file.
 */
function applySettings(settings: SettingsState): void {
  settingsKnown = true;
  userCommands = settings.commands;
  for (const [name, value] of settingsProperties(settings)) document.documentElement.style.setProperty(name, value);
  zoom.setBase(settings.values.terminal['font-size']);
  look = { fontFamily: settings.values.terminal['font-family'], fontSize: zoom.size, theme: settings.terminalTheme };
  applyLook();
  // The text size changes the items' widths without resizing the line: the spacers follow.
  terminals.layoutBars();
  const message = settingsMessage(settings);
  if (message !== null) {
    showError(message);
    errorFromSettings = true;
  } else if (errorFromSettings && !errorBar.hidden) {
    clearTimeout(errorTimer);
    errorBar.hidden = true;
    errorFromSettings = false;
  }
}

/**
 * The app's notice at the top of the window (a corrupted state was reset), with a button that
 * dismisses it in main too, so a reload does not show it again.
 */
function showNotice(text: string): void {
  const bar = document.createElement('div');
  bar.className = 'notice-bar';
  bar.setAttribute('role', 'status');
  const message = document.createElement('span');
  message.className = 'notice-text';
  message.textContent = text;
  const dismiss = document.createElement('button');
  dismiss.className = 'notice-dismiss';
  dismiss.type = 'button';
  dismiss.textContent = 'Dismiss';
  dismiss.addEventListener('click', () => {
    bar.remove();
    void run('app.dismissNotice');
    terminals.focus();
  });
  bar.append(message, dismiss);
  document.body.appendChild(bar);
}

async function run<T>(method: string, params?: Record<string, unknown>): Promise<T | undefined> {
  try {
    return await api.invoke<T>(method, params);
  } catch (error) {
    showError(error);
    return undefined;
  }
}

/** Sessions a `markSeen` is on its way for (one request at a time per session). */
const markingSeen = new Set<SessionId>();

/** Whether main last said the window has the focus (`WINDOW_STATE_CHANNEL`, `app.windowState`). */
let windowFocused = false;

/**
 * Whether the user works in this window: the page has the focus, or the window has it (main's
 * word: while a viewer's frame has the keyboard focus, the page may hear late of the window
 * coming back to the front).
 */
function hasFocus(): boolean {
  return document.hasFocus() || windowFocused;
}

/** The window gained or lost the focus (main's word): what the user sees is checked again. */
function setWindowFocused(focused: boolean): void {
  if (focused === windowFocused) return;
  windowFocused = focused;
  markShownSeen(false);
  reportView();
}

/**
 * Resets the shown session's `blocked`/`done` to `idle` once the user has seen it: when they open
 * it (`opened`), or while the window has the focus (a status that arrives for the session in
 * front of the user, or the window coming to the front).
 */
function markShownSeen(opened: boolean): void {
  const id = state.selected;
  if (id === null || markingSeen.has(id)) return;
  if (!shouldMarkSeen(state.session(id), { opened, focused: hasFocus() })) return;
  markingSeen.add(id);
  void api.invoke('session.markSeen', { session: id }).then(
    () => {
      markingSeen.delete(id);
      // A `blocked`/`done` that arrived while this request was on its way was skipped above: mark
      // it now (nothing is sent when the session is no longer blocked/done). No retry after a
      // failure, which would only fail again.
      markShownSeen(false);
    },
    () => markingSeen.delete(id),
  );
}

/**
 * A close from the window (`app.closeSession` / `app.closeWorkspace`). When the user keeps it at
 * the question, the focus goes back where it was (the terminal after the shortcut). A sidebar
 * button (the × that started the close, focused by its click) does not count: the terminal gets
 * the focus then.
 */
async function closeAsking(method: string, params: Record<string, unknown>): Promise<void> {
  const before = document.activeElement;
  const result = await run<{ closed: boolean }>(method, params);
  if (result?.closed !== false) return;
  const sidebarButton = before instanceof HTMLButtonElement && sidebarElement.contains(before);
  if (before instanceof HTMLElement && before.isConnected && before !== document.body && !sidebarButton) before.focus();
  else terminals.focus();
}

/** The page menu (Windows and Linux): main describes the installed app menu, or null on macOS. */
const pageMenuAnswer = run<PageMenu | null>('app.menu');

/**
 * The sidebar's context menu at (`x`, `y`), drawn by the page on every OS: it opens at once, and
 * its handle replaces a submenu's items while it is open (the Claude Sessions rows).
 */
function contextMenu(items: readonly PageMenuItem[], x: number, y: number): ContextMenu {
  let resolvePicked!: (id: string | null) => void;
  const picked = new Promise<string | null>((resolve) => (resolvePicked = resolve));
  const menu = showPopupMenu(items, x, y, {
    run: resolvePicked,
    closed: () => resolvePicked(null),
    focusFallback: () => terminals.focus(),
  });
  return {
    picked,
    get open() {
      return menu.open;
    },
    setSubmenuItems: (parent, submenuItems) => menu.setSubmenuItems(parent, submenuItems),
  };
}

const actions = {
  /** The user opens a session (click, shortcut, keyboard in the sidebar). */
  selectSession(id: SessionId, focusTerminal = true): void {
    state.select(id);
    if (focusTerminal) terminals.focus();
    markShownSeen(true);
  },
  focusTerminal(): void {
    terminals.focus();
  },
  selectWorkspace(id: WorkspaceId): void {
    state.selectWorkspace(id);
  },
  async newSession(workspace: WorkspaceId | null = state.selectedWorkspace): Promise<void> {
    if (workspace === null) return;
    const session = await run<Session>('session.create', { workspace });
    if (!session) return;
    state.upsertSession(session);
    state.select(session.id);
    terminals.focus();
  },
  /** A new shell pane right of a session (in its folder), selected and focused. */
  async splitSession(id: SessionId | null = state.selected): Promise<void> {
    if (id === null) return;
    const session = await run<Session>('app.splitSession', { session: id });
    if (!session) return;
    state.upsertSession(session);
    state.select(session.id);
    terminals.focus();
  },
  /**
   * One of the user's own commands over the selected session, with the keyboard, wherever that was.
   * A failure (another program runs there) shows in the message bar.
   */
  async runCommand(name: string): Promise<void> {
    const id = state.selected;
    if (id === null) return;
    const session = await run<Session>('app.runCommand', { name, session: id });
    if (session && state.selected === id) terminals.focus();
  },
  /** Takes a session out of its split: it is shown alone when it is the selected one. */
  unsplitSession(id: SessionId): void {
    void run('session.unsplit', { session: id });
  },
  /**
   * Split With from the sidebar: `withSession` is shown beside `id` (one joins the other's split,
   * `menuJoin`), then `id` is opened as by a click (selected, its pane focused, marked seen). The split reaches the state through
   * the join's events, and the terminal area shows the selected session's split.
   */
  async joinFromMenu(id: SessionId, withSession: SessionId): Promise<void> {
    const session = state.session(id);
    const splits = (session && state.workspace(session.workspace)?.splits) ?? [];
    const joined = await run<Session>('session.join', menuJoin(splits, id, withSession));
    if (!joined || !state.session(id)) return;
    actions.selectSession(id);
  },
  async newWorkspace(): Promise<void> {
    const created = await run<{ workspace: Workspace; session: Session } | null>('workspace.new');
    if (!created) return;
    state.upsertWorkspace(created.workspace);
    state.upsertSession(created.session);
    state.select(created.session.id);
    terminals.focus();
  },
  /** Closes a session; main asks first when a program runs in it. */
  closeSession(id: SessionId | null = state.selected): void {
    if (id !== null) void closeAsking('app.closeSession', { session: id });
  },
  /**
   * Reopen Closed Session: the newest session closed from the window comes back under its ID, at
   * its place; it is selected (its folded parents unfold) and its terminal focused. Nothing
   * happens when there is nothing to reopen.
   */
  async reopenSession(): Promise<void> {
    const session = await run<Session | null>('app.reopenSession');
    if (!session) return;
    state.upsertSession(session);
    actions.reveal(session.id);
    actions.selectSession(session.id);
  },
  /** Closes a workspace; main always asks first. */
  closeWorkspace(id: WorkspaceId): void {
    void closeAsking('app.closeWorkspace', { workspace: id });
  },
  async renameSession(id: SessionId, name: string): Promise<void> {
    await run('session.rename', { session: id, name });
  },
  async renameWorkspace(id: WorkspaceId, name: string): Promise<void> {
    await run('workspace.rename', { workspace: id, name });
  },
  /** Drag and drop: `to` is the final 1-based position; the Model orders and tells every window. */
  moveWorkspace(id: WorkspaceId, to: number): void {
    void run('workspace.move', { workspace: id, to });
  },
  /** Before or after the hovered session: the Model refuses one that is not a sibling. */
  moveSession(id: SessionId, anchor: SessionId, after: boolean): void {
    void run('session.move', { session: id, [after ? 'after' : 'before']: anchor });
  },
  /** The fold arrow (and Left/Right in the sidebar): the Model saves it and tells every window. */
  foldSession(id: SessionId, folded: boolean): void {
    void run('session.fold', { session: id, folded });
  },
  /** Unfolds the folded sessions above a session, so its row shows. */
  reveal(id: SessionId): void {
    const session = state.session(id);
    if (!session) return;
    for (const ancestor of foldedAncestors(state.sessionsOf(session.workspace), id)) actions.foldSession(ancestor, false);
  },
};

/** Settles once the window's state has the session (its event may come after the answer), or after 2 s. */
function whenKnown(id: SessionId): Promise<void> {
  if (state.session(id)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      off();
      clearTimeout(timer);
      resolve();
    };
    const off = state.onChange(() => state.session(id) && done());
    const timer = setTimeout(done, 2000);
  });
}

async function openClaude(method: string, args: Record<string, unknown>): Promise<void> {
  const { session } = await api.invoke<{ session: SessionId }>(method, args);
  await whenKnown(session);
  actions.selectSession(session);
}

const sidebar = new Sidebar(
  sidebarElement,
  state,
  {
    ...actions,
    newSession: (workspace) => void actions.newSession(workspace),
    newWorkspace: () => void actions.newWorkspace(),
    splitSession: (id) => void actions.splitSession(id),
    joinFromMenu: (id, withSession) => void actions.joinFromMenu(id, withSession),
    contextMenu,
    async claudeSessions(target) {
      return (await api.invoke<{ rows: ClaudeSessionOffer[] }>('app.claudeSessions', target)).rows;
    },
    async resumeClaude(target, claude) {
      await openClaude('app.resumeClaude', { ...target, claude });
    },
    async newClaude(target) {
      await openClaude('app.newClaude', target);
    },
  },
  api.platform,
);
// The sidebar's right edge resizes it; the width is the one thing the window keeps itself. While
// it is dragged, the shown terminal's column changes are paced.
new SidebarSash(document.getElementById('sidebar-sash')!, sidebarElement, window.localStorage, (dragging) =>
  terminals.setColumnPacing(dragging),
);

// The title bar's Split Session button splits the selected session, as Cmd+\ / Ctrl+Shift+5 do;
// it is disabled while no session is selected (no terminal is shown).
titleBar.setSplitHandler(() => void actions.splitSession());
titleBar.setSplitEnabled(state.selected !== null);

state.onChange(() => {
  sidebar.render();
  titleBar.setTitle(barTitle(state));
  titleBar.setSplitEnabled(state.selected !== null);
  // Electron copies the page's title to the OS window title. Written only when it changes:
  // terminal titles (a spinner) change many times a second.
  const title = windowTitle(state);
  if (document.title !== title) document.title = title;
  const ids = state.sessionIds();
  terminals.retain(ids);
  // Each opened pane's viewer (`session.viewer`, or `app.state` after a reload) over its terminal,
  // and what runs over the session (`session.overlay`) over both.
  for (const id of ids) {
    terminals.setViewer(id, state.session(id)?.viewer ?? null);
    terminals.setOverlay(id, state.session(id)?.overlay ?? null);
  }
  // The selected session's split side by side (or the session alone), the selected session's
  // pane focused. A newly focused pane takes the keyboard, unless the user is working in the
  // sidebar.
  if (terminals.show(state.panes(), state.selected) && !sidebar.hasFocus()) terminals.focus();
  markShownSeen(false);
  reportView();
  reportSplitShown();
});
window.addEventListener('focus', () => {
  markShownSeen(false);
  reportView();
});
window.addEventListener('blur', () => reportView());

/** The view main last heard of (`app.viewState`), as text: sent again only when it changes. */
let reportedView = '';

/**
 * Tells main which session the window shows and whether it has the focus: a session's status
 * raises a notification only while the user does not look at it.
 */
function reportView(): void {
  const view = { selected: state.selected, focused: hasFocus() };
  const text = JSON.stringify(view);
  if (text === reportedView) return;
  reportedView = text;
  void api.invoke('app.viewState', view).catch(() => (reportedView = ''));
}

/** Whether main last heard that a split is shown (`app.splitShown`), null before the first report. */
let reportedSplit: boolean | null = null;

/**
 * Tells main whether a split is shown: while a viewer's frame has the keyboard focus, main matches
 * the app's shortcuts itself, and off macOS the pane keys are the app's only in a split.
 */
function reportSplitShown(): void {
  const shown = splitShown();
  if (shown === reportedSplit) return;
  reportedSplit = shown;
  void api.invoke('app.splitShown', { shown }).catch(() => (reportedSplit = null));
}

/** A command from the app menu (its shortcuts). */
function runCommand(command: AppCommand): void {
  switch (command.command) {
    case 'session.new':
      void actions.newSession();
      break;
    case 'session.close': {
      // What covers the focused pane's terminal goes first, as agterm's ⌘W closes an overlay.
      const target = closeTarget(terminals.focusedContent());
      if (target.kind === 'overlay') void closeOverlay(target.session, target.overlay);
      else if (target.kind === 'viewer') void closeViewer(target.session);
      else actions.closeSession();
      break;
    }
    case 'session.reopen':
      void actions.reopenSession();
      break;
    case 'workspace.new':
      void actions.newWorkspace();
      break;
    case 'session.next':
    case 'session.previous': {
      // Over the rows the sidebar shows; a hidden selected session steps from its visible row.
      const selected = state.selected === null ? undefined : state.session(state.selected);
      const from = selected ? shownAs(state.sessionsOf(selected.workspace), selected.id) : null;
      const id = stepSession(state.visibleFlat(), from, command.command === 'session.next' ? 1 : -1);
      if (id !== null) actions.selectSession(id);
      break;
    }
    case 'session.number': {
      const workspace = state.selectedWorkspace;
      const id = workspace === null ? null : sessionByNumber(visibleSessions(state.sessionsOf(workspace)), command.number ?? 0);
      if (id !== null) actions.selectSession(id);
      break;
    }
    case 'view.zoomIn':
    case 'view.zoomOut':
      if (zoom.step(command.command === 'view.zoomIn' ? 1 : -1)) applyLook();
      break;
    case 'view.zoomReset':
      if (zoom.reset()) applyLook();
      break;
    case 'session.split':
      void actions.splitSession();
      break;
    case 'pane.next':
    case 'pane.previous': {
      // Only within a shown split (the menu's accelerator may fire without one: a single pane
      // gives stepPane nothing to step to, so nothing happens).
      const panes = state.panes().panes.map((pane) => pane.session);
      const id = stepPane(panes, state.selected, command.command === 'pane.next' ? 1 : -1);
      if (id !== null) actions.selectSession(id);
      break;
    }
    case 'session.nextAttention': {
      // Also a session under a folded one: its parents unfold.
      const id = nextAttention(state.flat(), state.selected);
      if (id === null) break;
      actions.reveal(id);
      actions.selectSession(id);
      break;
    }
    case 'settings.open':
      // Opens the settings window, or brings it forward (the menu item does the same in main).
      void run('app.openSettings');
      break;
    case 'command.run':
      void actions.runCommand(command.name);
      break;
    case 'commands.add':
      void run('app.openSettingsFile');
      break;
  }
}

// Subscribe first: events that arrive before the state are applied on top of it.
api.onEvent((message) => (message.event === 'settings.changed' ? applySettings(message.data) : state.apply(message)));
api.onOutput((message) => terminals.receive(message));
api.onCommand(runCommand);
// A viewer frame's local `target="_blank"` link (its own page), its page that failed to load, or
// its frame that a mouse press gave the keyboard focus (its pane is selected).
api.onViewer((message) => {
  if ('focused' in message) terminals.viewerFocused(message.session);
  else if ('url' in message) terminals.navigateViewer(message.session, message.url);
  else terminals.viewerFailed(message.session, message.failed);
});
// `mindal session select`: the sessions above it unfold and it is selected (the window's state
// may learn of a new session after the request). Selected by an agent, not opened by the user:
// its blocked/done counts as seen only while the window has the focus (`state.onChange`). Only
// the latest request is applied: one waiting for its session to appear never overrides a later
// one. The keyboard follows `state.onChange`'s rule (the sidebar and open menus keep it), except
// right after main showed a hidden window without the focus (`showInactive`), which moves the
// page's focus to its first button: then the terminal takes it, unless a text field (a rename)
// has it.
let selectRequest = 0;
api.onSelect(({ session, shown }) => {
  const request = ++selectRequest;
  void whenKnown(session).then(() => {
    if (request !== selectRequest || !state.session(session)) return;
    actions.reveal(session);
    state.select(session);
    if (shown && !(document.activeElement instanceof HTMLInputElement)) terminals.focus();
  });
});
// Windows: the taskbar badge's overlay icon is drawn here.
api.onBadge(({ count, text }) => void api.invoke('app.badgeImage', { count, image: drawBadge(text) }).catch(() => {}));
// The window's full-screen state and focus: a message that arrives before the first answer wins
// over it.
let windowStateKnown = false;
api.onWindowState((message) => {
  windowStateKnown = true;
  titleBar.setFullScreen(message.fullScreen);
  setWindowFocused(message.focused);
  // A viewer whose page loads while the window gets the focus may lose the keyboard to this page.
  if (message.focused) terminals.holdViewerKeyboard();
});
void run<WindowStateMessage>('app.windowState').then((message) => {
  if (!message || windowStateKnown) return;
  titleBar.setFullScreen(message.fullScreen);
  setWindowFocused(message.focused === true);
});
// The page menu's items run with the terminal focused, so Copy and Paste act on it.
function showPageMenu(menu: PageMenu | null | undefined): void {
  if (!menu) return;
  titleBar.setMenu(menu, {
    run: (id) => {
      terminals.focus();
      void run('app.runMenuItem', { id });
    },
    closed: () => terminals.focus(),
  });
}
void pageMenuAnswer.then(showPageMenu);
api.onMenu(() => void run<PageMenu | null>('app.menu').then(showPageMenu));
// The shortcuts are handled here, before the terminal or a text field sees them; cancelling the
// key keeps the menu's accelerator from running the command a second time.
window.addEventListener(
  'keydown',
  (event) => {
    const command = commandFor(event, api.platform, splitShown(), userCommands);
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    // A held key runs a command of the user's once: its repeats would only find the program running.
    if (command.command === 'command.run' && event.repeat) return;
    runCommand(command);
  },
  true,
);

/** Diagnostics (and E2E tests): what a session's terminal in this window shows (an overlay's too, by its ID). */
Object.defineProperty(window, 'mindalDebug', {
  value: {
    terminalText: (session: SessionId): string[] | null => terminals.view(session)?.text() ?? null,
    /** The columns in which a session's terminal has a character, row by row. */
    columns: (session: SessionId, character: string): number[] | null => terminals.view(session)?.columns(character) ?? null,
    selected: (): SessionId | null => state.selected,
    attaches: (session: SessionId): number | null => terminals.view(session)?.attaches ?? null,
    terminalSize: (session: SessionId): { cols: number; rows: number } | null => terminals.view(session)?.size ?? null,
    /** A session's bar text, by default the selected one's ('' when hidden). */
    bar: (session: SessionId | null = state.selected): string => (session === null ? '' : terminals.barText(session)),
    /** The sessions shown side by side, left to right. */
    panes: (): SessionId[] => terminals.shownSessions(),
    /** The shown panes' widths in CSS px, left to right. */
    paneWidths: (): number[] => terminals.paneWidths(),
    cols: (session: SessionId): number | null => terminals.view(session)?.terminal.cols ?? null,
    look: (session: SessionId): { fontFamily: string; fontSize: number; background: string } | null => terminals.view(session)?.look ?? null,
    /** A session's viewer as the window shows it (shown, the strip's name, the frame's src and sandbox), null without one. */
    viewer: (session: SessionId): ViewerDebug | null => terminals.viewerDebug(session),
    /** A session's viewer as the window's state knows it (also for a session it has not opened), null without one. */
    knownViewer: (session: SessionId): Viewer | null => state.session(session)?.viewer ?? null,
    /** A session's overlay as the window's state knows it (also for a session it does not show), null without one. */
    knownOverlay: (session: SessionId): Overlay | null => state.session(session)?.overlay ?? null,
    /** What runs over a session as the window shows it, by default the selected one; null without one. */
    overlay: (session: SessionId | null = state.selected): OverlayDebug | null => (session === null ? null : terminals.overlayDebug(session)),
  },
});

void (async () => {
  const initial = await run<WindowState>('app.state');
  state.load(initial ?? { workspaces: [], sessions: [] });
  if (initial?.notice) showNotice(initial.notice);
  if (initial && !settingsKnown) applySettings(initial.settings);
})();
