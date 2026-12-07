// The app menu: the window commands with their per-OS accelerators (`src/preload/commands.ts`),
// copy/paste and the standard roles. A click sends the command to the window, which acts on its
// selection. The window handles the commands' keys itself and cancels them (see
// `src/renderer/shortcuts.ts`), so an accelerator here runs only for a key the window left
// unhandled; copy and paste always come through the menu. The template is built without touching
// Electron (unit-tested); `index.ts` installs it.
// On Windows and Linux no item may take Ctrl+<letter> from the programs in the terminal, Electron's
// role defaults included: no `windowMenu` (Ctrl+M, Ctrl+W), no `selectAll` (Ctrl+A), and roles
// with such a default get an explicit accelerator.
// Quit (the `appMenu` role on macOS, File → Quit elsewhere) goes through `app.quit()`, which asks
// for a confirmation while sessions are running (`index.ts`).
import type { MenuItemConstructorOptions } from 'electron';
import {
  acceleratorFor,
  COPY_ACCELERATOR,
  DEVTOOLS_ACCELERATOR,
  PASTE_ACCELERATOR,
  QUIT_ACCELERATOR,
  RELOAD_ACCELERATOR,
  SHORTCUTS,
  type AppCommand,
  type CommandName,
} from '../preload/commands';

export interface MenuOptions {
  /** `process.platform`. */
  platform: string;
  /** Sends a command to the window. */
  send: (command: AppCommand) => void;
}

export function menuTemplate({ platform, send }: MenuOptions): MenuItemConstructorOptions[] {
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

  const edit: MenuItemConstructorOptions[] = mac
    ? [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy', accelerator: COPY_ACCELERATOR.mac },
        { role: 'paste', accelerator: PASTE_ACCELERATOR.mac },
        { role: 'selectAll' },
      ]
    : // Ctrl+C, Ctrl+V, Ctrl+A… belong to the programs in the terminal.
      [
        { role: 'copy', accelerator: COPY_ACCELERATOR.other },
        { role: 'paste', accelerator: PASTE_ACCELERATOR.other },
      ];

  // No `&` mnemonics on Windows/Linux: Alt+F, Alt+E… belong to readline and TUIs (VS Code's
  // terminal leaves them to the shell too).
  return [
    ...(mac ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    {
      label: 'File',
      submenu: [
        item('session.new'),
        item('workspace.new'),
        { type: 'separator' },
        item('session.close'),
        ...(mac
          ? []
          : [
              { type: 'separator' } as MenuItemConstructorOptions,
              { role: 'quit', accelerator: QUIT_ACCELERATOR.other } as MenuItemConstructorOptions,
            ]),
      ],
    },
    { label: 'Edit', submenu: edit },
    {
      label: 'View',
      submenu: [
        { role: 'reload', accelerator: acceleratorFor(RELOAD_ACCELERATOR, platform) },
        { role: 'toggleDevTools', accelerator: acceleratorFor(DEVTOOLS_ACCELERATOR, platform) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Go',
      submenu: [
        item('session.next'),
        item('session.previous'),
        item('session.nextAttention'),
        { type: 'separator' },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => item('session.number', n)),
      ],
    },
    mac
      ? { role: 'windowMenu' }
      : // Not the `windowMenu` role, whose Minimize and Close take Ctrl+M and Ctrl+W.
        { label: 'Window', submenu: [{ label: 'Minimize', click: (_item, window) => window?.minimize() }] },
  ];
}
