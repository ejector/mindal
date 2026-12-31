// The app menu's ids, the page menu's description of the installed menu, resolving the item the
// page runs, and the role actions (`src/main/menu.ts`).
import type { MenuItem, MenuItemConstructorOptions } from 'electron';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { applyRoleAction, findMenuItem, menuTemplate, pageMenu, roleAction, type MenuLike } from '../../src/main/menu';
import type { UserCommand } from '../../src/core/types';
import type { AppCommand } from '../../src/preload/commands';
import type { PageMenu } from '../../src/preload/messages';

const template = (platform: string, commands: readonly UserCommand[] = []): MenuItemConstructorOptions[] => menuTemplate({ platform, commands, send: () => {}, openSettings: () => {} });

const submenuOf = (item: MenuItemConstructorOptions): MenuItemConstructorOptions[] =>
  Array.isArray(item.submenu) ? item.submenu : [];

const everyItem = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  items.flatMap((item) => [item, ...everyItem(submenuOf(item))]);

/** An item without its id and click: what the native menu shows. */
type Shape = { label?: string; role?: string; type?: string; accelerator?: string; submenu?: Shape[] };
function shape(items: MenuItemConstructorOptions[]): Shape[] {
  return items.map((item) => {
    const out: Shape = {};
    if (item.label !== undefined) out.label = item.label;
    if (item.role !== undefined) out.role = item.role;
    if (item.type !== undefined) out.type = item.type;
    if (item.accelerator !== undefined) out.accelerator = String(item.accelerator);
    if (item.submenu !== undefined) out.submenu = shape(submenuOf(item));
    return out;
  });
}

const sep = { type: 'separator' };
const go = (other: boolean): Shape[] => [
  { label: 'Next Session', accelerator: other ? 'Ctrl+Tab' : 'Cmd+Shift+]' },
  { label: 'Previous Session', accelerator: other ? 'Ctrl+Shift+Tab' : 'Cmd+Shift+[' },
  { label: 'Next Blocked or Done Session', accelerator: other ? 'Ctrl+Shift+J' : 'Cmd+J' },
  sep,
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ label: `Session ${n}`, accelerator: other ? `Alt+${n}` : `Cmd+${n}` })),
];

const NO_COMMANDS = { label: 'Commands', submenu: [{ label: 'Add Commands in settings.yaml…' }] };

/** The template before the ids: unchanged but for F11 on Toggle Full Screen off macOS. */
const EXPECTED_MAC: Shape[] = [
  {
    label: 'Mindal',
    submenu: [
      { role: 'about' },
      sep,
      { label: 'Settings…', accelerator: 'Cmd+,' },
      sep,
      { role: 'services' },
      sep,
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      sep,
      { role: 'quit' },
    ],
  },
  {
    label: 'File',
    submenu: [
      { label: 'New Session', accelerator: 'Cmd+T' },
      { label: 'New Workspace…', accelerator: 'Cmd+Shift+N' },
      sep,
      { label: 'Close Session', accelerator: 'Cmd+W' },
      { label: 'Reopen Closed Session', accelerator: 'Cmd+Shift+T' },
    ],
  },
  {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      sep,
      { role: 'cut' },
      { role: 'copy', accelerator: 'Cmd+C' },
      { role: 'paste', accelerator: 'Cmd+V' },
      { role: 'selectAll' },
    ],
  },
  {
    label: 'View',
    submenu: [
      { role: 'reload', accelerator: 'Cmd+R' },
      { role: 'toggleDevTools', accelerator: 'Alt+Cmd+I' },
      sep,
      { label: 'Actual Size', accelerator: 'Cmd+0' },
      { label: 'Zoom In', accelerator: 'Cmd+=' },
      { label: 'Zoom Out', accelerator: 'Cmd+-' },
      sep,
      { label: 'Split Session', accelerator: 'Cmd+\\' },
      { label: 'Focus Next Pane', accelerator: 'Alt+Cmd+Right' },
      { label: 'Focus Previous Pane', accelerator: 'Alt+Cmd+Left' },
      sep,
      { role: 'togglefullscreen' },
    ],
  },
  { label: 'Go', submenu: go(false) },
  NO_COMMANDS,
  { role: 'windowMenu' },
];

const EXPECTED_OTHER: Shape[] = [
  {
    label: 'File',
    submenu: [
      { label: 'New Session', accelerator: 'Ctrl+Shift+T' },
      { label: 'New Workspace…', accelerator: 'Ctrl+Shift+N' },
      sep,
      { label: 'Close Session', accelerator: 'Ctrl+Shift+W' },
      { label: 'Reopen Closed Session', accelerator: 'Ctrl+Alt+Shift+T' },
      sep,
      { label: 'Settings…', accelerator: 'Ctrl+,' },
      sep,
      { role: 'quit', accelerator: 'Ctrl+Shift+Q' },
    ],
  },
  { label: 'Edit', submenu: [{ role: 'copy', accelerator: 'Ctrl+Shift+C' }, { role: 'paste', accelerator: 'Ctrl+Shift+V' }] },
  {
    label: 'View',
    submenu: [
      { role: 'reload', accelerator: 'Ctrl+Shift+R' },
      { role: 'toggleDevTools', accelerator: 'Ctrl+Shift+I' },
      sep,
      { label: 'Actual Size', accelerator: 'Ctrl+0' },
      { label: 'Zoom In', accelerator: 'Ctrl+=' },
      { label: 'Zoom Out', accelerator: 'Ctrl+-' },
      sep,
      { label: 'Split Session', accelerator: 'Ctrl+Shift+5' },
      { label: 'Focus Next Pane', accelerator: 'Alt+Right' },
      { label: 'Focus Previous Pane', accelerator: 'Alt+Left' },
      sep,
      { role: 'togglefullscreen', accelerator: 'F11' },
    ],
  },
  { label: 'Go', submenu: go(true) },
  NO_COMMANDS,
  { label: 'Window', submenu: [{ label: 'Minimize' }] },
];

/** The labels Electron gives the roles the template uses off macOS (Quit is "Exit" on Windows). */
const roleLabel = (role: string, platform: string): string =>
  ({
    copy: 'Copy',
    paste: 'Paste',
    reload: 'Reload',
    toggledevtools: 'Toggle Developer Tools',
    togglefullscreen: 'Toggle Full Screen',
    quit: platform === 'win32' ? 'Exit' : 'Quit',
  })[role.toLowerCase()] ?? `?${role}`;

/** The template as Electron installs it: role labels filled in, submenus as `{ items }`. */
function installed(items: MenuItemConstructorOptions[], platform: string): MenuLike[] {
  return items.map((item) => ({
    label: item.label ?? (item.role ? roleLabel(item.role, platform) : ''),
    role: item.role ?? null,
    type: item.type ?? (item.submenu ? 'submenu' : 'normal'),
    id: item.id ?? null,
    ...(item.accelerator === undefined ? {} : { accelerator: String(item.accelerator) }),
    visible: item.visible ?? true,
    enabled: item.enabled ?? true,
    submenu: item.submenu ? { items: installed(submenuOf(item), platform) } : null,
  }));
}

describe('menuTemplate ids and accelerators', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    it(`gives every item but separators a unique id on ${platform}`, () => {
      const items = everyItem(template(platform));
      const ids = items.filter((item) => item.type !== 'separator').map((item) => item.id);
      expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      expect(items.filter((item) => item.type === 'separator').length).toBeGreaterThan(0);
    });

    it(`keeps the template's items, labels and accelerators on ${platform}`, () => {
      expect(shape(template(platform))).toEqual(platform === 'darwin' ? EXPECTED_MAC : EXPECTED_OTHER);
    });
  }

  it('names the role items', () => {
    const ids = (platform: string): Record<string, string | undefined> =>
      Object.fromEntries(everyItem(template(platform)).filter((i) => i.role).map((i) => [i.id, i.role]));
    expect(ids('linux')).toEqual({
      'edit.copy': 'copy',
      'edit.paste': 'paste',
      'view.reload': 'reload',
      'view.toggleDevTools': 'toggleDevTools',
      'view.toggleFullScreen': 'togglefullscreen',
      'file.quit': 'quit',
    });
    expect(ids('darwin')).toEqual({
      'app.about': 'about',
      'app.services': 'services',
      'app.hide': 'hide',
      'app.hideOthers': 'hideOthers',
      'app.unhide': 'unhide',
      'app.quit': 'quit',
      'edit.undo': 'undo',
      'edit.redo': 'redo',
      'edit.cut': 'cut',
      'edit.copy': 'copy',
      'edit.paste': 'paste',
      'edit.selectAll': 'selectAll',
      'view.reload': 'reload',
      'view.toggleDevTools': 'toggleDevTools',
      'view.toggleFullScreen': 'togglefullscreen',
      window: 'windowMenu',
    });
  });

  it("keeps Edit's items roles, which act on the focused window's contents, never commands", () => {
    // A paste meant for a settings field must never be sent to the main window's terminal.
    for (const platform of ['darwin', 'linux', 'win32']) {
      const edit = submenuOf(template(platform).find((top) => top.id === 'edit')!).filter((item) => item.type !== 'separator');
      for (const item of edit) {
        expect(item.role, item.id).toBeDefined();
        expect(item.click, item.id).toBeUndefined();
      }
      const roles = edit.map((item) => item.role);
      expect(roles).toEqual(platform === 'darwin' ? ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'] : ['copy', 'paste']);
    }
  });

  it('puts Settings… in the macOS app menu after About, and in File before Quit elsewhere', () => {
    const app = submenuOf(template('darwin')[0]!);
    expect(template('darwin')[0]!.id).toBe('app');
    expect(app.findIndex((item) => item.id === 'settings.open')).toBe(app.findIndex((item) => item.role === 'about') + 2);
    expect(everyItem(template('darwin').slice(1)).some((item) => item.id === 'settings.open')).toBe(false);
    for (const platform of ['linux', 'win32']) {
      const file = submenuOf(template(platform).find((top) => top.id === 'file')!);
      const at = file.findIndex((item) => item.id === 'settings.open');
      expect(file[at - 1]?.type).toBe('separator');
      expect(file[at + 1]?.type).toBe('separator');
      expect(file[at + 2]?.id).toBe('file.quit');
      expect(everyItem(template(platform)).filter((item) => item.id === 'settings.open')).toHaveLength(1);
    }
  });

  it("gives Settings… the shortcut table's key, and its click opens the settings window, not a command", () => {
    for (const [platform, accelerator] of [
      ['darwin', 'Cmd+,'],
      ['linux', 'Ctrl+,'],
      ['win32', 'Ctrl+,'],
    ] as const) {
      const sent: unknown[] = [];
      let opened = 0;
      const items = everyItem(menuTemplate({ platform, commands: [], send: (command) => sent.push(command), openSettings: () => opened++ }));
      const settings = items.find((item) => item.id === 'settings.open')!;
      expect(settings.label).toBe('Settings…');
      expect(settings.accelerator).toBe(accelerator);
      (settings.click as () => void)();
      expect(opened).toBe(1);
      expect(sent).toEqual([]);
    }
  });

  it('registers Copy and Paste accelerators off macOS (Electron does not for these roles)', () => {
    for (const platform of ['win32', 'linux']) {
      const edit = everyItem(template(platform)).filter((item) => item.role === 'copy' || item.role === 'paste');
      expect(edit.map((item) => [item.role, item.registerAccelerator])).toEqual([
        ['copy', true],
        ['paste', true],
      ]);
    }
    const mac = everyItem(template('darwin')).filter((item) => item.registerAccelerator !== undefined);
    expect(mac).toEqual([]);
  });

  it('puts F11 on Toggle Full Screen off macOS only', () => {
    const fullScreen = (platform: string) => everyItem(template(platform)).find((i) => i.id === 'view.toggleFullScreen');
    expect(fullScreen('linux')?.accelerator).toBe('F11');
    expect(fullScreen('win32')?.accelerator).toBe('F11');
    expect(fullScreen('darwin')?.accelerator).toBeUndefined();
  });
});

describe('the Commands menu', () => {
  const commands: UserCommand[] = [
    { name: 'Log & Diff', key: 'Ctrl+Shift+G', run: 'git log', wait: false },
    { name: 'Tests', key: null, run: 'npm test', wait: true },
  ];

  it("has the user's commands in their order, with the key of those that have one, before Window", () => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      const sent: AppCommand[] = [];
      const tops = menuTemplate({ platform, commands, send: (command) => sent.push(command), openSettings: () => {} });
      expect(tops.slice(-3).map((top) => top.id)).toEqual(['go', 'commands', 'window']);
      const items = submenuOf(tops.at(-2)!);
      expect(items).toMatchObject([
        // `&&` is how Electron's labels write an `&`.
        { id: 'commands.run:Log & Diff', label: 'Log && Diff', accelerator: 'Ctrl+Shift+G' },
        { id: 'commands.run:Tests', label: 'Tests' },
      ]);
      expect(items[1]).not.toHaveProperty('accelerator');
      for (const item of items) (item.click as () => void)();
      expect(sent).toEqual([
        { command: 'command.run', name: 'Log & Diff' },
        { command: 'command.run', name: 'Tests' },
      ]);
    }
  });

  it('shows the names as they are on the page, which finds the items by their ids', () => {
    const menu = installed(template('linux', commands), 'linux');
    const { items } = pageMenu(menu).find((top) => top.label === 'Commands')!;
    expect(items).toEqual([
      { kind: 'item', id: 'commands.run:Log & Diff', label: 'Log & Diff', accelerator: 'Ctrl+Shift+G', enabled: true },
      { kind: 'item', id: 'commands.run:Tests', label: 'Tests', accelerator: null, enabled: true },
    ]);
    expect(findMenuItem(menu, 'commands.run:Log & Diff')?.label).toBe('Log && Diff');
  });

  it('without a command has the item that opens the settings file', () => {
    const sent: AppCommand[] = [];
    const items = everyItem(menuTemplate({ platform: 'linux', commands: [], send: (command) => sent.push(command), openSettings: () => {} }));
    (items.find((item) => item.id === 'commands.add')!.click as () => void)();
    expect(sent).toEqual([{ command: 'commands.add' }]);
  });
});

describe('pageMenu', () => {
  for (const platform of ['linux', 'win32']) {
    it(`describes the installed ${platform} menu: menus, items, separators, labels and accelerators in order`, () => {
      const quit = platform === 'win32' ? 'Exit' : 'Quit';
      const item = (id: string, label: string, accelerator: string | null) => ({ kind: 'item', id, label, accelerator, enabled: true });
      const separator = { kind: 'separator' };
      const expected: PageMenu = [
        {
          label: 'File',
          items: [
            item('session.new', 'New Session', 'Ctrl+Shift+T'),
            item('workspace.new', 'New Workspace…', 'Ctrl+Shift+N'),
            separator,
            item('session.close', 'Close Session', 'Ctrl+Shift+W'),
            item('session.reopen', 'Reopen Closed Session', 'Ctrl+Alt+Shift+T'),
            separator,
            item('settings.open', 'Settings…', 'Ctrl+,'),
            separator,
            item('file.quit', quit, 'Ctrl+Shift+Q'),
          ],
        },
        { label: 'Edit', items: [item('edit.copy', 'Copy', 'Ctrl+Shift+C'), item('edit.paste', 'Paste', 'Ctrl+Shift+V')] },
        {
          label: 'View',
          items: [
            item('view.reload', 'Reload', 'Ctrl+Shift+R'),
            item('view.toggleDevTools', 'Toggle Developer Tools', 'Ctrl+Shift+I'),
            separator,
            item('view.zoomReset', 'Actual Size', 'Ctrl+0'),
            item('view.zoomIn', 'Zoom In', 'Ctrl+='),
            item('view.zoomOut', 'Zoom Out', 'Ctrl+-'),
            separator,
            item('session.split', 'Split Session', 'Ctrl+Shift+5'),
            item('pane.next', 'Focus Next Pane', 'Alt+Right'),
            item('pane.previous', 'Focus Previous Pane', 'Alt+Left'),
            separator,
            item('view.toggleFullScreen', 'Toggle Full Screen', 'F11'),
          ],
        },
        {
          label: 'Go',
          items: [
            item('session.next', 'Next Session', 'Ctrl+Tab'),
            item('session.previous', 'Previous Session', 'Ctrl+Shift+Tab'),
            item('session.nextAttention', 'Next Blocked or Done Session', 'Ctrl+Shift+J'),
            separator,
            ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => item(`session.number.${n}`, `Session ${n}`, `Alt+${n}`)),
          ],
        },
        { label: 'Commands', items: [item('commands.add', 'Add Commands in settings.yaml…', null)] },
        { label: 'Window', items: [item('window.minimize', 'Minimize', null)] },
      ] as PageMenu;
      expect(pageMenu(installed(template(platform), platform))).toEqual(expected);
    });
  }

  it('skips the macOS app menu with Settings… (the page menu under MINDAL_TEST_PAGE_MENU)', () => {
    const menu = installed(template('darwin'), 'darwin');
    const described = pageMenu(menu);
    // The Window menu's items come from Electron's `windowMenu` role once installed (E2E checks it).
    expect(described.map((top) => top.label)).toEqual(['File', 'Edit', 'View', 'Go', 'Commands']);
    const ids = described.flatMap((top) => top.items.flatMap((item) => (item.kind === 'item' ? [item.id] : [])));
    expect(ids).not.toContain('settings.open');
    expect(ids.some((id) => id.startsWith('app.'))).toBe(false);
    expect(findMenuItem(menu, 'settings.open')).toBeNull();
    expect(findMenuItem(menu, 'app.quit')).toBeNull();
  });

  it('drops the appMenu menu and invisible items, marks disabled ones, and gives items without an id a path id', () => {
    const menu: MenuLike[] = [
      { label: 'Mindal', role: 'appmenu', submenu: { items: [{ label: 'About', id: 'about' }] } },
      {
        label: 'File',
        submenu: {
          items: [
            { label: 'Hidden', id: 'hidden', visible: false },
            { label: 'New', id: 'new', accelerator: 'Cmd+T' },
            { label: 'Off', id: 'off', enabled: false },
            { label: '', type: 'separator' },
          ],
        },
      },
      { label: 'Window', role: 'windowMenu', submenu: { items: [{ label: 'Minimize', id: '' }, { label: 'Zoom', id: null, accelerator: null }] } },
      { label: 'Gone', visible: false, submenu: { items: [{ label: 'X', id: 'x' }] } },
    ];
    expect(pageMenu(menu)).toEqual([
      {
        label: 'File',
        items: [
          { kind: 'item', id: 'new', label: 'New', accelerator: 'Cmd+T', enabled: true },
          { kind: 'item', id: 'off', label: 'Off', accelerator: null, enabled: false },
          { kind: 'separator' },
        ],
      },
      {
        label: 'Window',
        items: [
          { kind: 'item', id: '2/0', label: 'Minimize', accelerator: null, enabled: true },
          { kind: 'item', id: '2/1', label: 'Zoom', accelerator: null, enabled: true },
        ],
      },
    ]);
  });

  it("accepts Electron's MenuItem", () => {
    // Checked by the type check: the installed menu's items go straight in.
    expectTypeOf<MenuItem[]>().toExtend<readonly MenuLike[]>();
  });
});

describe('findMenuItem', () => {
  const menu = installed(template('linux'), 'linux');
  const generated: MenuLike[] = [
    { label: 'Mindal', role: 'appMenu', submenu: { items: [{ label: 'About' }, { label: 'Hide', id: 'hide' }] } },
    {
      label: 'File',
      id: 'file',
      submenu: { items: [{ label: 'New', id: 'new' }, { label: 'Hidden', visible: false }, { label: 'Off', id: 'off', enabled: false }] },
    },
    { label: 'Window', submenu: { items: [{ label: 'Minimize' }, { label: '', type: 'separator' }, { label: 'Zoom', id: '' }] } },
    { label: 'Gone', visible: false, submenu: { items: [{ label: 'X', id: 'x' }, { label: 'Y' }] } },
  ];

  it('resolves the own id of an item in a menu', () => {
    expect(findMenuItem(menu, 'edit.copy')?.role).toBe('copy');
    expect(findMenuItem(menu, 'session.number.3')?.label).toBe('Session 3');
    expect(findMenuItem(menu, 'window.minimize')?.label).toBe('Minimize');
  });

  it('resolves a path id', () => {
    expect(findMenuItem(generated, '2/0')?.label).toBe('Minimize');
    expect(findMenuItem(generated, '2/2')?.label).toBe('Zoom');
  });

  it('resolves exactly the ids of the enabled items pageMenu gives', () => {
    const ids = pageMenu(generated).flatMap((top) =>
      top.items.flatMap((item) => (item.kind === 'item' && item.enabled ? [item.id] : [])),
    );
    expect(ids).toEqual(['new', '2/0', '2/2']);
    for (const id of ids) expect(findMenuItem(generated, id)).not.toBeNull();
  });

  it('returns null for an id the page menu does not show', () => {
    expect(findMenuItem(menu, 'nope')).toBeNull();
    // A top-level menu.
    expect(findMenuItem(menu, 'go')).toBeNull();
    expect(findMenuItem(generated, 'file')).toBeNull();
    // The appMenu menu's items.
    expect(findMenuItem(generated, '0/0')).toBeNull();
    expect(findMenuItem(generated, 'hide')).toBeNull();
    // An item with its own id, by path.
    expect(findMenuItem(generated, '1/0')).toBeNull();
    // Invisible items and the items of an invisible menu.
    expect(findMenuItem(generated, '1/1')).toBeNull();
    expect(findMenuItem(generated, 'x')).toBeNull();
    expect(findMenuItem(generated, '3/1')).toBeNull();
    // A disabled item, by its id and by its path: the native menu does not run it either.
    expect(findMenuItem(generated, 'off')).toBeNull();
    expect(findMenuItem(generated, '1/2')).toBeNull();
    // A separator, a path past the end, no id.
    expect(findMenuItem(generated, '2/1')).toBeNull();
    expect(findMenuItem(generated, '2/9')).toBeNull();
    expect(findMenuItem(generated, '9/0')).toBeNull();
    expect(findMenuItem(generated, '')).toBeNull();
  });
});

describe('roleAction', () => {
  it('maps the roles the page menu runs itself', () => {
    for (const role of ['copy', 'paste', 'cut', 'undo', 'redo', 'selectAll', 'reload', 'toggleDevTools'] as const) {
      expect(roleAction(role)).toEqual({ target: 'contents', action: role });
    }
    expect(roleAction('togglefullscreen')).toEqual({ target: 'window', action: 'toggleFullScreen' });
    expect(roleAction('minimize')).toEqual({ target: 'window', action: 'minimize' });
    expect(roleAction('zoom')).toEqual({ target: 'window', action: 'zoom' });
    expect(roleAction('quit')).toEqual({ target: 'app', action: 'quit' });
    expect(roleAction('front')).toEqual({ target: 'app', action: 'focus' });
  });

  it("ignores the role's case and returns null for other roles", () => {
    expect(roleAction('selectall')).toEqual({ target: 'contents', action: 'selectAll' });
    expect(roleAction('TOGGLEDEVTOOLS')).toEqual({ target: 'contents', action: 'toggleDevTools' });
    expect(roleAction('appMenu')).toBeNull();
    expect(roleAction('toString')).toBeNull();
    expect(roleAction(undefined)).toBeNull();
    expect(roleAction(null)).toBeNull();
  });

  it("covers every role in the template but the menu roles and the macOS app menu's (never on the page)", () => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      for (const item of everyItem(template(platform).filter((top) => top.id !== 'app'))) {
        if (item.role && item.role !== 'appMenu' && item.role !== 'windowMenu') expect(roleAction(item.role), item.role).not.toBeNull();
      }
    }
  });

  it("covers the roles of the items Electron generates for macOS's windowMenu", () => {
    // The macOS `windowMenu` role expands to Minimize, Zoom, a separator and Bring All to Front.
    for (const role of ['minimize', 'zoom', 'front']) expect(roleAction(role), role).not.toBeNull();
  });
});

describe('applyRoleAction', () => {
  /** Targets that record the calls made on them. */
  function targets(window: { fullScreen?: boolean; maximized?: boolean } | null = {}) {
    const calls: string[] = [];
    const record = (name: string) => () => void calls.push(name);
    const contents = {
      copy: record('copy'),
      paste: record('paste'),
      cut: record('cut'),
      undo: record('undo'),
      redo: record('redo'),
      selectAll: record('selectAll'),
      reload: record('reload'),
      toggleDevTools: record('toggleDevTools'),
    };
    const win =
      window === null
        ? null
        : {
            isFullScreen: () => window.fullScreen ?? false,
            setFullScreen: (flag: boolean) => void calls.push(`setFullScreen(${flag})`),
            minimize: record('minimize'),
            isMaximized: () => window.maximized ?? false,
            maximize: record('maximize'),
            unmaximize: record('unmaximize'),
          };
    const app = {
      quit: record('quit'),
      focus: (options?: { steal: boolean }) => void calls.push(`focus(${JSON.stringify(options)})`),
    };
    return { calls, targets: { contents, window: win, app } };
  }

  it("calls the web contents' method of the role", () => {
    for (const role of ['copy', 'paste', 'cut', 'undo', 'redo', 'selectAll', 'reload', 'toggleDevTools']) {
      const t = targets();
      applyRoleAction(roleAction(role)!, t.targets);
      expect(t.calls, role).toEqual([role]);
    }
  });

  it('toggles full screen, minimizes, and zooms by maximizing or restoring the window', () => {
    let t = targets({ fullScreen: false });
    applyRoleAction(roleAction('togglefullscreen')!, t.targets);
    expect(t.calls).toEqual(['setFullScreen(true)']);
    t = targets({ fullScreen: true });
    applyRoleAction(roleAction('togglefullscreen')!, t.targets);
    expect(t.calls).toEqual(['setFullScreen(false)']);
    t = targets();
    applyRoleAction(roleAction('minimize')!, t.targets);
    expect(t.calls).toEqual(['minimize']);
    t = targets({ maximized: false });
    applyRoleAction(roleAction('zoom')!, t.targets);
    expect(t.calls).toEqual(['maximize']);
    t = targets({ maximized: true });
    applyRoleAction(roleAction('zoom')!, t.targets);
    expect(t.calls).toEqual(['unmaximize']);
  });

  it('does nothing for a window action without a window', () => {
    for (const role of ['togglefullscreen', 'minimize', 'zoom']) {
      const t = targets(null);
      applyRoleAction(roleAction(role)!, t.targets);
      expect(t.calls, role).toEqual([]);
    }
  });

  it('quits the app and brings it to the front', () => {
    let t = targets();
    applyRoleAction(roleAction('quit')!, t.targets);
    expect(t.calls).toEqual(['quit']);
    t = targets();
    applyRoleAction(roleAction('front')!, t.targets);
    expect(t.calls).toEqual(['focus({"steal":true})']);
  });
});
