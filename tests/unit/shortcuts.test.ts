// The keyboard shortcuts: the per-OS table, the key matcher, the commands the window runs, the
// keys let through xterm.js, the menu built from the table, Shift+Enter's bytes, and the lock
// line's flash rule.
import { describe, expect, it } from 'vitest';
import { menuTemplate } from '../../src/main/menu';
import type { MenuItemConstructorOptions } from 'electron';
import { appAccelerators, isAppCommand, SHORTCUTS, type AppCommand } from '../../src/preload/commands';
import {
  commandFor,
  flashesLockLine,
  isAppShortcut,
  isRenameKey,
  keyInput,
  matchesAccelerator,
  parseAccelerator,
  SHIFT_ENTER_INPUT,
  type KeyInputEvent,
  type KeyLike,
} from '../../src/renderer/shortcuts';

/** A key event: `code` and modifiers; `key` defaults to the code's character. */
function key(code: string, mods: Partial<Pick<KeyLike, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>> = {}, keyName?: string): KeyLike {
  const fallback = code.startsWith('Key') ? code.slice(3).toLowerCase() : code.startsWith('Digit') ? code.slice(5) : code;
  return { code, key: keyName ?? fallback, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

describe('parseAccelerator / matchesAccelerator', () => {
  it('parses modifiers and keys into physical key codes', () => {
    expect(parseAccelerator('Ctrl+Shift+T')).toEqual({ ctrl: true, shift: true, alt: false, meta: false, code: 'KeyT', char: 't' });
    expect(parseAccelerator('Cmd+Shift+]')).toEqual({ ctrl: false, shift: true, alt: false, meta: true, code: 'BracketRight' });
    expect(parseAccelerator('Alt+3')).toMatchObject({ alt: true, code: 'Digit3' });
    expect(parseAccelerator('Ctrl+Tab')).toMatchObject({ ctrl: true, code: 'Tab' });
    expect(parseAccelerator('F2')).toMatchObject({ ctrl: false, code: 'F2' });
    expect(parseAccelerator('Cmd+=')).toEqual({ ctrl: false, shift: false, alt: false, meta: true, code: 'Equal' });
    expect(parseAccelerator('Ctrl+-')).toEqual({ ctrl: true, shift: false, alt: false, meta: false, code: 'Minus' });
    expect(parseAccelerator('Cmd+numadd')).toEqual({ ctrl: false, shift: false, alt: false, meta: true, code: 'NumpadAdd' });
    expect(parseAccelerator('Ctrl+numsub')).toEqual({ ctrl: true, shift: false, alt: false, meta: false, code: 'NumpadSubtract' });
    expect(parseAccelerator('Ctrl+0')).toMatchObject({ ctrl: true, code: 'Digit0' });
    expect(parseAccelerator('Cmd+\\')).toEqual({ ctrl: false, shift: false, alt: false, meta: true, code: 'Backslash' });
    expect(parseAccelerator('Alt+Cmd+Right')).toEqual({ ctrl: false, shift: false, alt: true, meta: true, code: 'ArrowRight' });
    expect(parseAccelerator('Alt+Left')).toEqual({ ctrl: false, shift: false, alt: true, meta: false, code: 'ArrowLeft' });
    expect(parseAccelerator('Cmd+,')).toEqual({ ctrl: false, shift: false, alt: false, meta: true, code: 'Comma', char: ',' });
    expect(parseAccelerator('Ctrl+,')).toEqual({ ctrl: true, shift: false, alt: false, meta: false, code: 'Comma', char: ',' });
  });

  it('needs exactly the same modifiers', () => {
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+T')).toBe(true);
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true }), 'Ctrl+Shift+T')).toBe(false);
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true, shiftKey: true, altKey: true }), 'Ctrl+Shift+T')).toBe(false);
    // Shift+] types `}`: the physical key still matches.
    expect(matchesAccelerator(key('BracketRight', { metaKey: true, shiftKey: true }, '}'), 'Cmd+Shift+]')).toBe(true);
    // Shift makes the letter uppercase: still the same letter.
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true, shiftKey: true }, 'T'), 'Ctrl+Shift+T')).toBe(true);
  });

  it("matches letters and `,` by the layout's character, and by the physical key only for another script", () => {
    // AZERTY: the key at QWERTY's W types z, the one at QWERTY's Z types w.
    expect(commandFor(key('KeyW', { metaKey: true }, 'z'), 'darwin')).toBeNull();
    expect(commandFor(key('KeyZ', { metaKey: true }, 'w'), 'darwin')).toEqual({ command: 'session.close' });
    expect(commandFor(key('KeyZ', { ctrlKey: true, shiftKey: true }, 'W'), 'linux')).toEqual({ command: 'session.close' });
    // Dvorak: the key at QWERTY's W types a comma, the one at QWERTY's T types y.
    expect(commandFor(key('KeyW', { metaKey: true }, ','), 'darwin')).toEqual({ command: 'settings.open' });
    expect(commandFor(key('Comma', { metaKey: true }, 'w'), 'darwin')).toEqual({ command: 'session.close' });
    expect(commandFor(key('KeyT', { metaKey: true }, 'y'), 'darwin')).toBeNull();
    expect(commandFor(key('KeyK', { metaKey: true }, 't'), 'darwin')).toEqual({ command: 'session.new' });
    // Cyrillic layout: no Latin letter, so the physical key decides.
    expect(commandFor(key('KeyW', { metaKey: true }, '\u0446'), 'darwin')).toEqual({ command: 'session.close' });
    expect(commandFor(key('KeyT', { ctrlKey: true, shiftKey: true }, '\u0415'), 'linux')).toEqual({ command: 'session.new' });
    expect(isAppShortcut(key('KeyC', { ctrlKey: true, shiftKey: true }, '\u0421'), 'linux')).toBe(true);
    expect(isAppShortcut(key('KeyC', { ctrlKey: true, shiftKey: true }, ','), 'linux')).toBe(false);
    // AZERTY: `,` is on the key at QWERTY's M, and the `Comma` key types `;`.
    expect(commandFor(key('KeyM', { ctrlKey: true }, ','), 'linux')).toEqual({ command: 'settings.open' });
    expect(commandFor(key('Comma', { ctrlKey: true }, ';'), 'win32')).toBeNull();
    expect(isAppShortcut(key('Comma', { ctrlKey: true }, ';'), 'win32')).toBe(false);
    expect(commandFor(key('KeyM', { metaKey: true }, ','), 'darwin')).toEqual({ command: 'settings.open' });
    // Cyrillic layout: the `Comma` key types a letter, so the physical key decides.
    expect(commandFor(key('Comma', { metaKey: true }, '\u0431'), 'darwin')).toEqual({ command: 'settings.open' });
    expect(commandFor(key('Comma', { ctrlKey: true }, '\u0431'), 'linux')).toEqual({ command: 'settings.open' });
    // Digits, brackets and Tab stay physical keys (AZERTY's 1 key types &).
    expect(commandFor(key('Digit1', { metaKey: true }, '&'), 'darwin')).toEqual({ command: 'session.number', number: 1 });
  });
});

describe('commandFor', () => {
  it('maps the design doc table on macOS', () => {
    const mac = (k: KeyLike) => commandFor(k, 'darwin');
    expect(mac(key('KeyT', { metaKey: true }))).toEqual({ command: 'session.new' });
    expect(mac(key('KeyW', { metaKey: true }))).toEqual({ command: 'session.close' });
    // Reopen Closed Session: the browsers' ⌘⇧T (Shift makes the key a capital).
    expect(mac(key('KeyT', { metaKey: true, shiftKey: true }, 'T'))).toEqual({ command: 'session.reopen' });
    expect(mac(key('KeyT', { metaKey: true, shiftKey: true, altKey: true }, 'T'))).toBeNull();
    expect(mac(key('KeyN', { metaKey: true, shiftKey: true }))).toEqual({ command: 'workspace.new' });
    expect(mac(key('BracketRight', { metaKey: true, shiftKey: true }))).toEqual({ command: 'session.next' });
    expect(mac(key('BracketLeft', { metaKey: true, shiftKey: true }))).toEqual({ command: 'session.previous' });
    expect(mac(key('Digit4', { metaKey: true }))).toEqual({ command: 'session.number', number: 4 });
    expect(mac(key('KeyJ', { metaKey: true }))).toEqual({ command: 'session.nextAttention' });
    // The terminal's text size.
    expect(mac(key('Equal', { metaKey: true }, '='))).toEqual({ command: 'view.zoomIn' });
    expect(mac(key('Minus', { metaKey: true }, '-'))).toEqual({ command: 'view.zoomOut' });
    expect(mac(key('Digit0', { metaKey: true }))).toEqual({ command: 'view.zoomReset' });
    // "Cmd +" as users press it (Shift+=), and the keypad's + and -, as in VS Code.
    expect(mac(key('Equal', { metaKey: true, shiftKey: true }, '+'))).toEqual({ command: 'view.zoomIn' });
    expect(mac(key('NumpadAdd', { metaKey: true }, '+'))).toEqual({ command: 'view.zoomIn' });
    expect(mac(key('NumpadSubtract', { metaKey: true }, '-'))).toEqual({ command: 'view.zoomOut' });
    expect(mac(key('Minus', { metaKey: true, shiftKey: true }, '_'))).toBeNull();
    // The other platforms' keys are the program's on macOS.
    expect(mac(key('KeyT', { ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(mac(key('Equal', { ctrlKey: true }, '='))).toBeNull();
    expect(mac(key('Digit4', { altKey: true }))).toBeNull();
    // Copy and paste are menu roles, not window commands.
    expect(mac(key('KeyC', { metaKey: true }))).toBeNull();
    // Splits: Cmd+\ (a physical key: any layout), and the pane keys with or without a split.
    expect(mac(key('Backslash', { metaKey: true }, '\\'))).toEqual({ command: 'session.split' });
    for (const split of [false, true]) {
      expect(commandFor(key('ArrowRight', { metaKey: true, altKey: true }, 'ArrowRight'), 'darwin', split)).toEqual({ command: 'pane.next' });
      expect(commandFor(key('ArrowLeft', { metaKey: true, altKey: true }, 'ArrowLeft'), 'darwin', split)).toEqual({ command: 'pane.previous' });
      // Alt+Left/Right without ⌘ are the program's on macOS (word jumps).
      expect(commandFor(key('ArrowRight', { altKey: true }, 'ArrowRight'), 'darwin', split)).toBeNull();
    }
    expect(mac(key('ArrowRight', { metaKey: true }, 'ArrowRight'))).toBeNull();
    // Settings…: Cmd+, (VS Code's key); Ctrl+, is the program's on macOS.
    expect(mac(key('Comma', { metaKey: true }, ','))).toEqual({ command: 'settings.open' });
    expect(mac(key('Comma', { metaKey: true, shiftKey: true }, '<'))).toBeNull();
    expect(mac(key('Comma', { ctrlKey: true }, ','))).toBeNull();
    // Search Claude Conversations…: VS Code's Find in Files; Cmd+F and Ctrl+F stay free.
    expect(mac(key('KeyF', { metaKey: true, shiftKey: true }, 'F'))).toEqual({ command: 'claude.search' });
    expect(mac(key('KeyF', { metaKey: true }))).toBeNull();
    expect(mac(key('KeyF', { ctrlKey: true, shiftKey: true }, 'F'))).toBeNull();
  });

  it('maps the design doc table on Windows and Linux', () => {
    for (const platform of ['linux', 'win32']) {
      const other = (k: KeyLike) => commandFor(k, platform);
      expect(other(key('KeyT', { ctrlKey: true, shiftKey: true }))).toEqual({ command: 'session.new' });
      expect(other(key('KeyW', { ctrlKey: true, shiftKey: true }))).toEqual({ command: 'session.close' });
      // Ctrl+Shift+T stays New Session; Reopen Closed Session adds Alt.
      expect(other(key('KeyT', { ctrlKey: true, altKey: true, shiftKey: true }, 'T'))).toEqual({ command: 'session.reopen' });
      expect(other(key('KeyT', { ctrlKey: true, shiftKey: true }, 'T'))).toEqual({ command: 'session.new' });
      expect(other(key('KeyN', { ctrlKey: true, shiftKey: true }))).toEqual({ command: 'workspace.new' });
      expect(other(key('Tab', { ctrlKey: true }))).toEqual({ command: 'session.next' });
      expect(other(key('Tab', { ctrlKey: true, shiftKey: true }))).toEqual({ command: 'session.previous' });
      expect(other(key('Digit9', { altKey: true }))).toEqual({ command: 'session.number', number: 9 });
      expect(other(key('KeyJ', { ctrlKey: true, shiftKey: true }))).toEqual({ command: 'session.nextAttention' });
      expect(other(key('Equal', { ctrlKey: true }, '='))).toEqual({ command: 'view.zoomIn' });
      expect(other(key('Minus', { ctrlKey: true }, '-'))).toEqual({ command: 'view.zoomOut' });
      expect(other(key('Digit0', { ctrlKey: true }))).toEqual({ command: 'view.zoomReset' });
      expect(other(key('Equal', { ctrlKey: true, shiftKey: true }, '+'))).toEqual({ command: 'view.zoomIn' });
      expect(other(key('NumpadAdd', { ctrlKey: true }, '+'))).toEqual({ command: 'view.zoomIn' });
      expect(other(key('NumpadSubtract', { ctrlKey: true }, '-'))).toEqual({ command: 'view.zoomOut' });
      expect(other(key('NumpadAdd', {}, '+'))).toBeNull();
      expect(other(key('Equal', { metaKey: true }, '='))).toBeNull();
      expect(other(key('Digit0', { altKey: true }))).toBeNull();
      // Ctrl+<letter> belongs to the program.
      expect(other(key('KeyT', { ctrlKey: true }))).toBeNull();
      expect(other(key('KeyW', { ctrlKey: true }))).toBeNull();
      expect(other(key('KeyT', { metaKey: true }))).toBeNull();
      // Splits: Ctrl+Shift+5 (Shift gives `%`: the physical key matches).
      expect(other(key('Digit5', { ctrlKey: true, shiftKey: true }, '%'))).toEqual({ command: 'session.split' });
      expect(other(key('Backslash', { ctrlKey: true }, '\\'))).toBeNull();
      // Settings…: Ctrl+, (VS Code's key), taken from the programs; Ctrl+Shift+, and Alt+, stay theirs.
      expect(other(key('Comma', { ctrlKey: true }, ','))).toEqual({ command: 'settings.open' });
      expect(other(key('Comma', { ctrlKey: true, shiftKey: true }, '<'))).toBeNull();
      expect(other(key('Comma', { altKey: true }, ','))).toBeNull();
      expect(other(key('Comma', { metaKey: true }, ','))).toBeNull();
      // Search Claude Conversations…: readline's Ctrl+F stays the program's.
      expect(other(key('KeyF', { ctrlKey: true, shiftKey: true }, 'F'))).toEqual({ command: 'claude.search' });
      expect(other(key('KeyF', { ctrlKey: true }))).toBeNull();
    }
  });

  it('takes Alt+Left/Right on Windows and Linux only while a split is shown', () => {
    for (const platform of ['linux', 'win32']) {
      const right = key('ArrowRight', { altKey: true }, 'ArrowRight');
      const left = key('ArrowLeft', { altKey: true }, 'ArrowLeft');
      expect(commandFor(right, platform, true)).toEqual({ command: 'pane.next' });
      expect(commandFor(left, platform, true)).toEqual({ command: 'pane.previous' });
      expect(commandFor(right, platform, false)).toBeNull();
      expect(commandFor(left, platform)).toBeNull();
      // The other keys do not depend on the split.
      expect(commandFor(key('Digit5', { ctrlKey: true, shiftKey: true }, '%'), platform, false)).toEqual({ command: 'session.split' });
      expect(commandFor(key('Tab', { ctrlKey: true }), platform, true)).toEqual({ command: 'session.next' });
      // Plain arrows and Ctrl+Alt+arrows stay the program's.
      expect(commandFor(key('ArrowRight', {}, 'ArrowRight'), platform, true)).toBeNull();
      expect(commandFor(key('ArrowRight', { altKey: true, ctrlKey: true }, 'ArrowRight'), platform, true)).toBeNull();
    }
  });
});

describe('isAppShortcut', () => {
  it('lets every ⌘ key through on macOS, and nothing a program types', () => {
    expect(isAppShortcut(key('KeyQ', { metaKey: true }), 'darwin')).toBe(true);
    expect(isAppShortcut(key('KeyC', { metaKey: true }), 'darwin')).toBe(true);
    expect(isAppShortcut(key('KeyC', { ctrlKey: true }), 'darwin')).toBe(false);
    expect(isAppShortcut(key('KeyA'), 'darwin')).toBe(false);
    expect(isAppShortcut(key('Enter', {}, 'Enter'), 'darwin')).toBe(false);
  });

  it('lets exactly the app accelerators through on Windows and Linux', () => {
    expect(isAppShortcut(key('KeyC', { ctrlKey: true, shiftKey: true }), 'linux')).toBe(true);
    expect(isAppShortcut(key('KeyV', { ctrlKey: true, shiftKey: true }), 'linux')).toBe(true);
    expect(isAppShortcut(key('Tab', { ctrlKey: true }), 'linux')).toBe(true);
    expect(isAppShortcut(key('Digit1', { altKey: true }), 'win32')).toBe(true);
    expect(isAppShortcut(key('KeyR', { ctrlKey: true, shiftKey: true }), 'win32')).toBe(true);
    // The zoom keys: xterm.js does not send them (Ctrl+- is readline's undo otherwise).
    expect(isAppShortcut(key('Minus', { ctrlKey: true }, '-'), 'linux')).toBe(true);
    expect(isAppShortcut(key('Equal', { ctrlKey: true }, '='), 'win32')).toBe(true);
    expect(isAppShortcut(key('Digit0', { ctrlKey: true }), 'linux')).toBe(true);
    expect(isAppShortcut(key('Equal', { ctrlKey: true, shiftKey: true }, '+'), 'linux')).toBe(true);
    expect(isAppShortcut(key('NumpadAdd', { ctrlKey: true }, '+'), 'win32')).toBe(true);
    expect(isAppShortcut(key('NumpadSubtract', { ctrlKey: true }, '-'), 'linux')).toBe(true);
    expect(isAppShortcut(key('NumpadAdd', {}, '+'), 'linux')).toBe(false);
    expect(isAppShortcut(key('Minus', {}, '-'), 'linux')).toBe(false);
    expect(isAppShortcut(key('KeyC', { ctrlKey: true }), 'linux')).toBe(false);
    expect(isAppShortcut(key('KeyR', { ctrlKey: true }), 'linux')).toBe(false);
    expect(isAppShortcut(key('Tab'), 'linux')).toBe(false);
    expect(isAppShortcut(key('KeyB', { altKey: true }), 'linux')).toBe(false);
    expect(isAppShortcut(key('Digit5', { ctrlKey: true, shiftKey: true }, '%'), 'win32')).toBe(true);
    // Settings… (Ctrl+,): xterm.js lets it through to the window instead of sending it.
    expect(isAppShortcut(key('Comma', { ctrlKey: true }, ','), 'linux')).toBe(true);
    expect(isAppShortcut(key('Comma', { ctrlKey: true }, ','), 'win32')).toBe(true);
    expect(isAppShortcut(key('Comma', {}, ','), 'linux')).toBe(false);
    expect(isAppShortcut(key('KeyF', { ctrlKey: true, shiftKey: true }, 'F'), 'win32')).toBe(true);
    expect(isAppShortcut(key('KeyF', { ctrlKey: true }), 'win32')).toBe(false);
  });

  it('lets Alt+Left/Right through to the menu on Windows and Linux only while a split is shown', () => {
    for (const platform of ['linux', 'win32']) {
      for (const code of ['ArrowLeft', 'ArrowRight']) {
        const alt = key(code, { altKey: true }, code);
        expect(isAppShortcut(alt, platform, true)).toBe(true);
        // Without a split xterm.js sends them to the program (word jumps).
        expect(isAppShortcut(alt, platform, false)).toBe(false);
        expect(isAppShortcut(alt, platform)).toBe(false);
      }
    }
    // On macOS the pane keys carry ⌘, the app's always; Alt+arrows alone are the program's.
    expect(isAppShortcut(key('ArrowRight', { altKey: true, metaKey: true }, 'ArrowRight'), 'darwin', false)).toBe(true);
    expect(isAppShortcut(key('ArrowRight', { altKey: true }, 'ArrowRight'), 'darwin', true)).toBe(false);
  });

  it('covers every command and copy/paste on each platform', () => {
    expect(appAccelerators('darwin', true)).toEqual(expect.arrayContaining(['Cmd+C', 'Cmd+V', 'Cmd+J', 'Cmd+9', 'Cmd+=', 'Cmd+-', 'Cmd+0']));
    expect(appAccelerators('linux', true)).toEqual(expect.arrayContaining(['Ctrl+Shift+C', 'Ctrl+Shift+V', 'Ctrl+Shift+J', 'Alt+9', 'Ctrl+=', 'Ctrl+-', 'Ctrl+0']));
    expect(appAccelerators('darwin', true)).toEqual(expect.arrayContaining(['Cmd+\\', 'Alt+Cmd+Right', 'Alt+Cmd+Left']));
    expect(appAccelerators('darwin', false)).toEqual(expect.arrayContaining(['Alt+Cmd+Right', 'Alt+Cmd+Left']));
    expect(appAccelerators('linux', true)).toEqual(expect.arrayContaining(['Ctrl+Shift+5', 'Alt+Right', 'Alt+Left']));
    expect(appAccelerators('linux', false)).toContain('Ctrl+Shift+5');
    expect(appAccelerators('darwin', false)).toContain('Cmd+Shift+T');
    expect(appAccelerators('win32', false)).toContain('Ctrl+Alt+Shift+T');
    expect(appAccelerators('linux', false)).not.toContain('Alt+Right');
    expect(appAccelerators('win32', false)).not.toContain('Alt+Left');
    expect(appAccelerators('darwin', false)).toContain('Cmd+,');
    expect(appAccelerators('linux', false)).toContain('Ctrl+,');
    expect(appAccelerators('win32', false)).toContain('Ctrl+,');
  });
});

describe('isRenameKey', () => {
  it('is Enter on macOS and F2 elsewhere, without modifiers', () => {
    expect(isRenameKey(key('Enter', {}, 'Enter'), 'darwin')).toBe(true);
    expect(isRenameKey(key('F2', {}, 'F2'), 'darwin')).toBe(false);
    expect(isRenameKey(key('F2', {}, 'F2'), 'linux')).toBe(true);
    expect(isRenameKey(key('Enter', {}, 'Enter'), 'win32')).toBe(false);
    expect(isRenameKey(key('Enter', { metaKey: true }, 'Enter'), 'darwin')).toBe(false);
  });
});

describe('isAppCommand', () => {
  it('accepts the menu commands and rejects anything else', () => {
    expect(isAppCommand({ command: 'session.new' })).toBe(true);
    expect(isAppCommand({ command: 'session.number', number: 3 })).toBe(true);
    expect(isAppCommand({ command: 'session.number' })).toBe(false);
    expect(isAppCommand({ command: 'view.zoomIn' })).toBe(true);
    expect(isAppCommand({ command: 'session.reopen' })).toBe(true);
    expect(isAppCommand({ command: 'settings.open' })).toBe(true);
    expect(isAppCommand({ command: 'claude.search' })).toBe(true);
    expect(isAppCommand({ command: 'settings.open', number: 1 })).toBe(false);
    expect(isAppCommand({ command: 'view.zoomReset', number: 1 })).toBe(false);
    expect(isAppCommand({ command: 'session.number', number: 10 })).toBe(false);
    expect(isAppCommand({ command: 'session.new', number: 1 })).toBe(false);
    expect(isAppCommand({ command: 'app.quit' })).toBe(false);
    expect(isAppCommand('session.new')).toBe(false);
    expect(isAppCommand(null)).toBe(false);
  });
});

/** Every item of a menu template, depth first. */
function flatten(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])]);
}

/** Electron's default accelerators of the roles on Windows and Linux (used when an item gives none). */
const ROLE_DEFAULTS: Record<string, string> = {
  undo: 'CommandOrControl+Z',
  redo: 'Shift+CommandOrControl+Z',
  cut: 'CommandOrControl+X',
  copy: 'CommandOrControl+C',
  paste: 'CommandOrControl+V',
  pasteandmatchstyle: 'Shift+CommandOrControl+V',
  selectall: 'CommandOrControl+A',
  minimize: 'CommandOrControl+M',
  close: 'CommandOrControl+W',
  quit: 'CommandOrControl+Q',
  reload: 'CommandOrControl+R',
  forcereload: 'Shift+CommandOrControl+R',
  toggledevtools: 'Ctrl+Shift+I',
  togglefullscreen: 'F11',
  resetzoom: 'CommandOrControl+0',
  zoomin: 'CommandOrControl+Plus',
  zoomout: 'CommandOrControl+-',
};

/** The items Electron puts into the menu roles on Windows and Linux. */
const ROLE_MENUS: Record<string, string[]> = {
  filemenu: ['quit'],
  editmenu: ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectall'],
  viewmenu: ['reload', 'forcereload', 'toggledevtools', 'resetzoom', 'zoomin', 'zoomout', 'togglefullscreen'],
  windowmenu: ['minimize', 'zoom', 'close'],
};

/** Every accelerator the menu ends up with: the items' own, else their role's default. */
function effectiveAccelerators(items: MenuItemConstructorOptions[]): string[] {
  return items.flatMap((item) => {
    const role = item.role?.toLowerCase();
    if (item.accelerator) return [String(item.accelerator)];
    if (!role) return [];
    const menu = ROLE_MENUS[role];
    if (menu) return menu.flatMap((r) => (ROLE_DEFAULTS[r] ? [ROLE_DEFAULTS[r]] : []));
    return ROLE_DEFAULTS[role] ? [ROLE_DEFAULTS[role]] : [];
  });
}

describe('menuTemplate', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    it(`has an item per shortcut with the ${platform} accelerator, which sends its command`, () => {
      const sent: AppCommand[] = [];
      const opened: string[] = [];
      const items = flatten(menuTemplate({ platform, send: (c) => sent.push(c), openSettings: () => opened.push('settings') }));
      for (const shortcut of SHORTCUTS) {
        const id = shortcut.number === undefined ? shortcut.command : `${shortcut.command}.${shortcut.number}`;
        const item = items.find((i) => i.id === id);
        expect(item, id).toBeDefined();
        expect(item!.accelerator).toBe(platform === 'darwin' ? shortcut.mac : shortcut.other);
        expect(item!.label).toBe(shortcut.label);
        const before = sent.length;
        (item!.click as () => void)();
        if (shortcut.command === 'settings.open') {
          // Settings… opens the settings window in main: no command for the main window's page.
          expect(sent.length).toBe(before);
          expect(opened).toEqual(['settings']);
        } else {
          expect(sent.at(-1)).toEqual(shortcut.number === undefined ? { command: shortcut.command } : { command: shortcut.command, number: shortcut.number });
        }
      }
      const copy = items.find((i) => i.role === 'copy');
      const paste = items.find((i) => i.role === 'paste');
      expect(copy?.accelerator).toBe(platform === 'darwin' ? 'Cmd+C' : 'Ctrl+Shift+C');
      expect(paste?.accelerator).toBe(platform === 'darwin' ? 'Cmd+V' : 'Ctrl+Shift+V');
      // Nothing takes Ctrl+A or Ctrl+R from the programs on Windows and Linux.
      if (platform !== 'darwin') {
        expect(items.find((i) => i.role === 'selectAll')).toBeUndefined();
        expect(items.find((i) => i.role === 'reload')?.accelerator).toBe('Ctrl+Shift+R');
        expect(items.find((i) => i.role === 'quit')?.accelerator).toBe('Ctrl+Shift+Q');
      }
    });
  }

  for (const platform of ['linux', 'win32']) {
    it(`takes no Ctrl+<letter> from the programs on ${platform}, role defaults included`, () => {
      const accelerators = effectiveAccelerators(flatten(menuTemplate({ platform, send: () => {}, openSettings: () => {} })));
      expect(accelerators).toContain('Ctrl+Shift+Q');
      expect(accelerators.filter((a) => /^(Ctrl|Control|CommandOrControl|CmdOrCtrl)\+[A-Z]$/i.test(a))).toEqual([]);
      // Every accelerator is one the terminal lets through to the menu (or a function key).
      const appKeys = appAccelerators(platform, true);
      expect(accelerators.filter((a) => !appKeys.includes(a) && !/^F\d+$/.test(a))).toEqual([]);
    });
  }

  it('catches a role default that takes Ctrl+<letter>', () => {
    expect(effectiveAccelerators([{ role: 'windowMenu' }, { role: 'quit' }])).toEqual(
      expect.arrayContaining(['CommandOrControl+M', 'CommandOrControl+W', 'CommandOrControl+Q']),
    );
  });
});

describe('keyInput', () => {
  /** A key event of `type` for `code`/`key` with modifiers. */
  function ev(type: string, code: string, keyName: string, mods: Partial<KeyInputEvent> = {}): KeyInputEvent {
    return { ...key(code, {}, keyName), type, ...mods };
  }

  it('turns Shift+Enter into ESC CR on keydown and keypress, not on keyup', () => {
    expect(SHIFT_ENTER_INPUT).toBe('\x1b\r');
    expect(keyInput(ev('keydown', 'Enter', 'Enter', { shiftKey: true }))).toBe('\x1b\r');
    expect(keyInput(ev('keypress', 'Enter', 'Enter', { shiftKey: true }))).toBe('\x1b\r');
    expect(keyInput(ev('keyup', 'Enter', 'Enter', { shiftKey: true }))).toBeNull();
  });

  it('counts Shift+NumpadEnter (its key is Enter too)', () => {
    expect(keyInput(ev('keydown', 'NumpadEnter', 'Enter', { shiftKey: true }))).toBe('\x1b\r');
  });

  it('leaves Enter, Enter with other modifiers and other keys to xterm.js', () => {
    const cases: Partial<KeyInputEvent>[] = [
      {},
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
      { shiftKey: true, ctrlKey: true },
      { shiftKey: true, altKey: true },
      { shiftKey: true, metaKey: true },
    ];
    for (const mods of cases) {
      expect(keyInput(ev('keydown', 'Enter', 'Enter', mods)), JSON.stringify(mods)).toBeNull();
      expect(keyInput(ev('keypress', 'Enter', 'Enter', mods)), JSON.stringify(mods)).toBeNull();
    }
    expect(keyInput(ev('keydown', 'KeyA', 'A', { shiftKey: true }))).toBeNull();
  });

  it('leaves Shift+Enter to xterm.js while an IME composes', () => {
    expect(keyInput(ev('keydown', 'Enter', 'Enter', { shiftKey: true, isComposing: true }))).toBeNull();
    expect(keyInput(ev('keydown', 'Enter', 'Enter', { shiftKey: true, keyCode: 229 }))).toBeNull();
    expect(keyInput(ev('keydown', 'Enter', 'Enter', { shiftKey: true, isComposing: false, keyCode: 13 }))).toBe('\x1b\r');
  });
});

describe('flashesLockLine', () => {
  it('flashes on typed input, not on Enter (which unlocks) or focus reports', () => {
    expect(flashesLockLine('x')).toBe(true);
    expect(flashesLockLine(SHIFT_ENTER_INPUT)).toBe(true);
    expect(flashesLockLine('\x1b[A')).toBe(true);
    expect(flashesLockLine('pasted text')).toBe(true);
    expect(flashesLockLine('\r')).toBe(false);
    expect(flashesLockLine('\x1b[I')).toBe(false);
    expect(flashesLockLine('\x1b[O')).toBe(false);
  });

  it('does not flash on mouse reports (SGR and X10)', () => {
    expect(flashesLockLine('\x1b[<35;10;5M')).toBe(false);
    expect(flashesLockLine('\x1b[<0;1;1m')).toBe(false);
    expect(flashesLockLine('\x1b[<35;10;5M\x1b[<35;11;5M')).toBe(false);
    expect(flashesLockLine('\x1b[M #!')).toBe(false);
    expect(flashesLockLine('\x1b[M \xa1\xff')).toBe(false);
    expect(flashesLockLine('\x1b[<35;10M')).toBe(true);
    expect(flashesLockLine('\x1b[Mx')).toBe(true);
  });
});
