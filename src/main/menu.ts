// The app menu: the window commands with their per-OS accelerators (`src/preload/commands.ts`),
// copy/paste and the standard roles. A click sends the command to the window, which acts on its
// selection. The window handles the commands' keys itself and cancels them (see
// `src/renderer/shortcuts.ts`), so an accelerator here runs only for a key the window left
// unhandled; copy and paste always come through the menu. The template is built without touching
// Electron (unit-tested); `index.ts` installs it.
// On Windows and Linux no item may take Ctrl+<letter> from the programs in the terminal, Electron's
// role defaults included: no `windowMenu` (Ctrl+M, Ctrl+W), no `selectAll` (Ctrl+A), and roles
// with such a default get an explicit accelerator.
// Quit (the app menu's Quit on macOS, File → Quit elsewhere) goes through `app.quit()`, which asks
// for a confirmation while sessions are running (`index.ts`).
// Settings… (the app menu on macOS, File elsewhere) opens the settings window itself: it is not a
// command for the main window's page.
// The Commands menu holds the user's own commands (`commands` in the settings file), or without any an
// item that opens that file; `index.ts` installs the menu again when they change.
//
// The page's title bar draws the same menu on Windows and Linux: `pageMenu()` describes the
// installed menu for it, `findMenuItem()` resolves the item it runs, `roleAction()` says how to
// run a role item and `applyRoleAction()` runs it (on macOS, Electron's `MenuItem.click()` does
// not run most roles).
import type { MenuItemConstructorOptions } from 'electron';
import type { UserCommand } from '../core/types';
import {
  acceleratorFor,
  COPY_ACCELERATOR,
  DEVTOOLS_ACCELERATOR,
  FULL_SCREEN_ACCELERATOR,
  PASTE_ACCELERATOR,
  QUIT_ACCELERATOR,
  RELOAD_ACCELERATOR,
  SHORTCUTS,
  type AppCommand,
  type CommandName,
} from '../preload/commands';
import type { PageMenu, PageMenuItem } from '../preload/messages';

export interface MenuOptions {
  /** `process.platform`. */
  platform: string;
  /** The user's own commands, in the order of the file. */
  commands: readonly UserCommand[];
  /** Sends a command to the window. */
  send: (command: AppCommand) => void;
  /** Opens the settings window, or brings it forward (Settings…). */
  openSettings: () => void;
}

/** Every item but separators has an `id`: the page menu runs items by id. */
export function menuTemplate({ platform, commands, send, openSettings }: MenuOptions): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin';
  const item = (command: CommandName, number?: number): MenuItemConstructorOptions => {
    const shortcut = SHORTCUTS.find((s) => s.command === command && s.number === number);
    if (!shortcut) throw new Error(`No shortcut for ${command}`);
    return {
      id: number === undefined ? command : `${command}.${number}`,
      label: shortcut.label,
      accelerator: acceleratorFor(shortcut, platform),
      click: () => send(number === undefined ? { command } : { command, number }),
    };
  };
  const settings: MenuItemConstructorOptions = { ...item('settings.open'), click: () => openSettings() };

  const edit: MenuItemConstructorOptions[] = mac
    ? [
        { id: 'edit.undo', role: 'undo' },
        { id: 'edit.redo', role: 'redo' },
        { type: 'separator' },
        { id: 'edit.cut', role: 'cut' },
        { id: 'edit.copy', role: 'copy', accelerator: COPY_ACCELERATOR.mac },
        { id: 'edit.paste', role: 'paste', accelerator: PASTE_ACCELERATOR.mac },
        { id: 'edit.selectAll', role: 'selectAll' },
      ]
    : // Ctrl+C, Ctrl+V, Ctrl+A… belong to the programs in the terminal. Electron registers no
      // accelerator for the copy and paste roles on Windows and Linux (it leaves Ctrl+C/V to
      // Chromium's own editing keys), so Ctrl+Shift+C/V are registered explicitly.
      [
        { id: 'edit.copy', role: 'copy', accelerator: COPY_ACCELERATOR.other, registerAccelerator: true },
        { id: 'edit.paste', role: 'paste', accelerator: PASTE_ACCELERATOR.other, registerAccelerator: true },
      ];

  const own: MenuItemConstructorOptions[] = commands.map(({ name, key }) => ({
    id: `commands.run:${name}`,
    // A single `&` would mark a mnemonic.
    label: name.replaceAll('&', '&&'),
    ...(key === null ? {} : { accelerator: key }),
    click: () => send({ command: 'command.run', name }),
  }));
  if (own.length === 0) own.push({ id: 'commands.add', label: 'Add Commands in settings.yaml…', click: () => send({ command: 'commands.add' }) });

  // No `&` mnemonics on Windows/Linux: Alt+F, Alt+E… belong to readline and TUIs (VS Code's
  // terminal leaves them to the shell too).
  return [
    // macOS: the `appMenu` role's items, written out to put Settings… after About (the role's
    // labels and keys: About, Services, Hide, Hide Others, Show All, Quit). macOS titles this menu
    // with the app's name whatever its label.
    ...(mac
      ? [
          {
            id: 'app',
            label: 'Mindal',
            submenu: [
              { id: 'app.about', role: 'about' },
              { type: 'separator' },
              settings,
              { type: 'separator' },
              { id: 'app.services', role: 'services' },
              { type: 'separator' },
              { id: 'app.hide', role: 'hide' },
              { id: 'app.hideOthers', role: 'hideOthers' },
              { id: 'app.unhide', role: 'unhide' },
              { type: 'separator' },
              { id: 'app.quit', role: 'quit' },
            ],
          } as MenuItemConstructorOptions,
        ]
      : []),
    {
      id: 'file',
      label: 'File',
      submenu: [
        item('session.new'),
        item('workspace.new'),
        { type: 'separator' },
        item('session.close'),
        item('session.reopen'),
        ...(mac
          ? []
          : [
              { type: 'separator' } as MenuItemConstructorOptions,
              settings,
              { type: 'separator' } as MenuItemConstructorOptions,
              { id: 'file.quit', role: 'quit', accelerator: QUIT_ACCELERATOR.other } as MenuItemConstructorOptions,
            ]),
      ],
    },
    { id: 'edit', label: 'Edit', submenu: edit },
    {
      id: 'view',
      label: 'View',
      submenu: [
        { id: 'view.reload', role: 'reload', accelerator: acceleratorFor(RELOAD_ACCELERATOR, platform) },
        { id: 'view.toggleDevTools', role: 'toggleDevTools', accelerator: acceleratorFor(DEVTOOLS_ACCELERATOR, platform) },
        { type: 'separator' },
        // The terminals' text size (the window's own commands, not the page zoom roles).
        item('view.zoomReset'),
        item('view.zoomIn'),
        item('view.zoomOut'),
        { type: 'separator' },
        // Splits: the window acts on its selected session (the pane commands on its shown split;
        // without one they do nothing, so an accelerator that fires anyway changes nothing).
        item('session.split'),
        item('pane.next'),
        item('pane.previous'),
        { type: 'separator' },
        // F11 is Electron's default for the role off macOS: written out so that the installed
        // menu carries it and the page menu can show it.
        mac
          ? { id: 'view.toggleFullScreen', role: 'togglefullscreen' }
          : { id: 'view.toggleFullScreen', role: 'togglefullscreen', accelerator: FULL_SCREEN_ACCELERATOR },
      ],
    },
    {
      id: 'go',
      label: 'Go',
      submenu: [
        item('session.next'),
        item('session.previous'),
        item('session.nextAttention'),
        { type: 'separator' },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => item('session.number', n)),
      ],
    },
    { id: 'commands', label: 'Commands', submenu: own },
    mac
      ? { id: 'window', role: 'windowMenu' }
      : // Not the `windowMenu` role, whose Minimize and Close take Ctrl+M and Ctrl+W.
        {
          id: 'window',
          label: 'Window',
          submenu: [{ id: 'window.minimize', label: 'Minimize', click: (_item, window) => window?.minimize() }],
        },
  ];
}

/**
 * The part of an installed menu item the page menu reads: Electron's `MenuItem` satisfies it
 * (`label` holds the role's label, `accelerator` only an explicit one).
 */
export interface MenuLike {
  label: string;
  role?: string | null;
  type?: string;
  id?: string | null;
  accelerator?: string | null;
  visible?: boolean;
  /** False for a disabled item: the page draws it greyed out and does not run it. */
  enabled?: boolean;
  submenu?: { items: MenuLike[] } | null;
}

/** The macOS app menu: the template's (id `app`), or one built from the `appMenu` role. */
const isAppMenu = (item: MenuLike): boolean => item.id === 'app' || item.role?.toLowerCase() === 'appmenu';

/** The top-level menus the page shows: visible, with a submenu, not the macOS app menu. */
const shownOnPage = (top: MenuLike): boolean => top.visible !== false && !isAppMenu(top) && !!top.submenu;

/** A page item's id: its own, or the path id `"<top>/<index>"`. */
const pageId = (item: MenuLike, topIndex: number, index: number): string => (item.id ? item.id : `${topIndex}/${index}`);

/**
 * The page's description of an installed menu (`Menu.getApplicationMenu().items`): its top-level
 * menus without the macOS app menu, their visible items and separators in order. An item
 * without an id gets the path id `"<top>/<index>"`, counted over `items` (Electron generates the
 * macOS window menu's items without ids).
 */
export function pageMenu(items: readonly MenuLike[]): PageMenu {
  const menu: PageMenu = [];
  items.forEach((top, topIndex) => {
    if (!shownOnPage(top) || !top.submenu) return;
    const entries: PageMenuItem[] = [];
    top.submenu.items.forEach((item, index) => {
      if (item.visible === false) return;
      if (item.type === 'separator') entries.push({ kind: 'separator' });
      else
        entries.push({
          kind: 'item',
          id: pageId(item, topIndex, index),
          // The page draws the text itself: no mnemonics, `&&` is an `&`.
          label: item.label.replace(/&(&?)/g, '$1'),
          accelerator: item.accelerator ?? null,
          enabled: item.enabled !== false,
        });
    });
    menu.push({ label: top.label, items: entries });
  });
  return menu;
}

/**
 * The installed item a page id names, or null. Only the enabled items `pageMenu()` describes
 * resolve: no top-level menu, no item of the macOS app menu or of an invisible one, no invisible
 * or disabled item (the native menu does not run one either), no separator.
 */
export function findMenuItem<T extends MenuLike>(items: readonly T[], id: string): T | null {
  if (!id) return null;
  for (const [topIndex, top] of items.entries()) {
    if (!shownOnPage(top) || !top.submenu) continue;
    const found = (top.submenu.items as T[]).find(
      (item, index) =>
        item.visible !== false && item.enabled !== false && item.type !== 'separator' && pageId(item, topIndex, index) === id,
    );
    if (found) return found;
  }
  return null;
}

/**
 * How the page menu runs a role item, as data the caller applies: a method of the window's web
 * contents, an action on its window, or one on `app`. The table covers the template's roles and
 * those of the items Electron generates for macOS's `windowMenu` role (minimize, zoom, front).
 */
export type RoleAction =
  | { target: 'contents'; action: 'copy' | 'paste' | 'cut' | 'undo' | 'redo' | 'selectAll' | 'reload' | 'toggleDevTools' }
  /** `toggleFullScreen` → `setFullScreen(!isFullScreen())`; `zoom` → maximize or unmaximize. */
  | { target: 'window'; action: 'toggleFullScreen' | 'minimize' | 'zoom' }
  /** `quit` → `app.quit()` (with its confirmation); `focus` → `app.focus({ steal: true })` (Bring All to Front). */
  | { target: 'app'; action: 'quit' | 'focus' };

const ROLE_ACTIONS: Record<string, RoleAction> = {
  copy: { target: 'contents', action: 'copy' },
  paste: { target: 'contents', action: 'paste' },
  cut: { target: 'contents', action: 'cut' },
  undo: { target: 'contents', action: 'undo' },
  redo: { target: 'contents', action: 'redo' },
  selectall: { target: 'contents', action: 'selectAll' },
  reload: { target: 'contents', action: 'reload' },
  toggledevtools: { target: 'contents', action: 'toggleDevTools' },
  togglefullscreen: { target: 'window', action: 'toggleFullScreen' },
  minimize: { target: 'window', action: 'minimize' },
  zoom: { target: 'window', action: 'zoom' },
  quit: { target: 'app', action: 'quit' },
  front: { target: 'app', action: 'focus' },
};

/** The action for a role (any case: Electron's roles are case-insensitive), or null. */
export function roleAction(role: string | null | undefined): RoleAction | null {
  if (!role) return null;
  return Object.hasOwn(ROLE_ACTIONS, role.toLowerCase()) ? ROLE_ACTIONS[role.toLowerCase()]! : null;
}

/** What a role action acts on: the parts of Electron's `WebContents`, `BrowserWindow` and `app` it uses. */
export interface RoleTargets {
  contents: Record<Extract<RoleAction, { target: 'contents' }>['action'], () => void>;
  /** The contents' window; a window action without one does nothing. */
  window: {
    isFullScreen(): boolean;
    setFullScreen(flag: boolean): void;
    minimize(): void;
    isMaximized(): boolean;
    maximize(): void;
    unmaximize(): void;
  } | null;
  app: { quit(): void; focus(options?: { steal: boolean }): void };
}

/** Runs a role action on its target. */
export function applyRoleAction(action: RoleAction, { contents, window, app }: RoleTargets): void {
  switch (action.target) {
    case 'contents':
      contents[action.action]();
      return;
    case 'window':
      if (!window) return;
      if (action.action === 'toggleFullScreen') window.setFullScreen(!window.isFullScreen());
      else if (action.action === 'minimize') window.minimize();
      else if (window.isMaximized()) window.unmaximize();
      else window.maximize();
      return;
    case 'app':
      if (action.action === 'quit') app.quit();
      else app.focus({ steal: true });
      return;
  }
}
