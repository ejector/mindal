// The keyboard shortcuts: the per-OS table, the key matcher, the commands the window runs, the
// keys let through xterm.js, the menu built from the table, Shift+Enter's bytes, and the lock
// line's flash rule.
import { describe, expect, it } from 'vitest';
import { menuTemplate } from '../../src/main/menu';
import type { MenuItemConstructorOptions } from 'electron';
import type { UserCommand } from '../../src/core/types';
import { appAccelerators, canonicalAccelerator, fittingAccelerator, isAppCommand, RENAME_KEY, SHORTCUTS, takenAccelerators, type AppCommand } from '../../src/preload/commands';
import {
  commandFor,
  flashesLockLine,
  isAppShortcut,
  isRenameKey,
  isTypingKey,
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
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+T', 'linux')).toBe(true);
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true }), 'Ctrl+Shift+T', 'linux')).toBe(false);
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true, shiftKey: true, altKey: true }), 'Ctrl+Shift+T', 'linux')).toBe(false);
    // Shift+] types `}`: the physical key still matches.
    expect(matchesAccelerator(key('BracketRight', { metaKey: true, shiftKey: true }, '}'), 'Cmd+Shift+]', 'linux')).toBe(true);
    // Shift makes the letter uppercase: still the same letter.
    expect(matchesAccelerator(key('KeyT', { ctrlKey: true, shiftKey: true }, 'T'), 'Ctrl+Shift+T', 'linux')).toBe(true);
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

  it('matches a letter with Alt by the physical key on macOS, where Alt types another character', () => {
    const alt = { metaKey: true, altKey: true };
    for (const [code, typed, accelerator] of [
      ['KeyG', '©', 'Cmd+Alt+G'],
      ['KeyS', 'ß', 'Cmd+Alt+S'],
      ['KeyE', 'Dead', 'Cmd+Alt+E'],
      ['KeyL', '@', 'Cmd+Alt+L'], // German
      ['KeyG', 'g', 'Cmd+Alt+G'],
    ] as const) {
      expect(matchesAccelerator(key(code, alt, typed), accelerator, 'darwin'), typed).toBe(true);
    }
    // A Latin letter is the layout's own: AZERTY's a is on the KeyQ key.
    expect(matchesAccelerator(key('KeyQ', alt, 'a'), 'Cmd+Alt+Q', 'darwin')).toBe(false);
    expect(matchesAccelerator(key('KeyQ', alt, 'a'), 'Cmd+Alt+A', 'darwin')).toBe(true);
    // Without Alt the character counts, and the modifiers count always.
    expect(matchesAccelerator(key('KeyG', { metaKey: true }, '©'), 'Cmd+G', 'darwin')).toBe(false);
    expect(matchesAccelerator(key('KeyG', { altKey: true }, '©'), 'Cmd+Alt+G', 'darwin')).toBe(false);
  });

  it("follows the layout's character off macOS, where Ctrl+Alt is AltGr", () => {
    const altGr = { ctrlKey: true, altKey: true };
    for (const platform of ['linux', 'win32']) {
      // German: AltGr+Q types @, AltGr+E the euro sign.
      expect(matchesAccelerator(key('KeyQ', altGr, '@'), 'Ctrl+Alt+Q', platform)).toBe(false);
      expect(matchesAccelerator(key('KeyE', altGr, '€'), 'Ctrl+Alt+E', platform)).toBe(false);
      expect(matchesAccelerator(key('KeyQ', altGr, 'q'), 'Ctrl+Alt+Q', platform)).toBe(true);
      // Reopen Closed Session: the key that types T, and no key that types something else there.
      const reopen = { ...altGr, shiftKey: true };
      expect(commandFor(key('KeyT', reopen, 'T'), platform)).toEqual({ command: 'session.reopen' });
      expect(commandFor(key('KeyK', reopen, 'T'), platform)).toEqual({ command: 'session.reopen' }); // Dvorak
      expect(commandFor(key('KeyT', reopen, 'Y'), platform)).toBeNull();
      expect(commandFor(key('KeyT', reopen, '™'), platform)).toBeNull();
      expect(isAppShortcut(key('KeyT', reopen, '™'), platform)).toBe(false);
    }
  });

  it('matches punctuation by its character, and by the physical key with Shift, Alt on macOS or a dead key', () => {
    for (const [code, typed] of [['Period', '.'], ['Slash', '/'], ['Semicolon', ';'], ['Quote', "'"], ['Backquote', '`']] as const) {
      expect(matchesAccelerator(key(code, { ctrlKey: true }, typed), `Ctrl+${typed}`, 'linux'), typed).toBe(true);
    }
    // AZERTY: `;` is on the Comma key, and the Semicolon key types m.
    expect(matchesAccelerator(key('Comma', { metaKey: true }, ';'), 'Cmd+;', 'darwin')).toBe(true);
    expect(matchesAccelerator(key('Semicolon', { metaKey: true }, 'm'), 'Cmd+;', 'darwin')).toBe(false);
    // German: the Semicolon key types a letter that is not Latin's own.
    expect(matchesAccelerator(key('Semicolon', { metaKey: true }, 'ö'), 'Cmd+;', 'darwin')).toBe(true);
    // Shift types another character.
    expect(matchesAccelerator(key('Comma', { metaKey: true, shiftKey: true }, '<'), 'Cmd+Shift+,', 'darwin')).toBe(true);
    expect(matchesAccelerator(key('Slash', { ctrlKey: true, shiftKey: true }, '?'), 'Ctrl+Shift+/', 'win32')).toBe(true);
    expect(matchesAccelerator(key('Comma', { metaKey: true, shiftKey: true }, 'W'), 'Cmd+Shift+,', 'darwin')).toBe(false); // Dvorak
    // Alt on macOS types another one too; one key never matches two accelerators.
    expect(matchesAccelerator(key('Period', { metaKey: true, altKey: true }, '≥'), 'Cmd+Alt+.', 'darwin')).toBe(true);
    expect(matchesAccelerator(key('Comma', { metaKey: true, altKey: true }, ';'), 'Cmd+Alt+,', 'darwin')).toBe(false);
    expect(matchesAccelerator(key('Period', { ctrlKey: true, altKey: true }, '…'), 'Ctrl+Alt+.', 'win32')).toBe(false);
    // US International: ' and ` wait for a second key.
    expect(matchesAccelerator(key('Quote', { ctrlKey: true }, 'Dead'), "Ctrl+'", 'win32')).toBe(true);
  });

  it('matches the arrows, Enter and Space', () => {
    expect(matchesAccelerator(key('ArrowUp', { ctrlKey: true, altKey: true }), 'Ctrl+Alt+Up', 'linux')).toBe(true);
    expect(matchesAccelerator(key('ArrowDown', { metaKey: true }), 'Cmd+Down', 'darwin')).toBe(true);
    expect(matchesAccelerator(key('Enter', { metaKey: true }), 'Cmd+Enter', 'darwin')).toBe(true);
    expect(matchesAccelerator(key('Space', { ctrlKey: true }, ' '), 'Ctrl+Space', 'linux')).toBe(true);
  });
});

describe('fittingAccelerator', () => {
  const names = [',', '.', '/', ';', "'", '`', '7', 'G'];
  const all = names.flatMap((name) => [name, `Shift+${name}`]);
  const SYSTEMS = [
    ['win32', 'Ctrl', { ctrlKey: true, shiftKey: true }],
    ['darwin', 'Cmd', { metaKey: true, shiftKey: true }],
    ['linux', 'Ctrl+Alt', { ctrlKey: true, altKey: true, shiftKey: true }],
  ] as const;

  it('does not count a Shift that the layout needs for punctuation, unless a key fits with it', () => {
    for (const [platform, modifier, mods] of SYSTEMS) {
      const fit = (event: KeyLike, list: string[]): string | null => fittingAccelerator(event, list.map((name) => `${modifier}+${name}`), platform)?.slice(modifier.length + 1) ?? null;
      for (const [code, typed, exact] of [
        ['Digit7', '/', 'Shift+7'], // German
        ['Comma', ';', 'Shift+,'], // German
        ['Comma', '.', 'Shift+,'], // AZERTY
        ['Period', '/', 'Shift+.'], // AZERTY
      ] as const) {
        const event = key(code, mods, typed);
        expect(fit(event, names), `${platform} ${code} ${typed}`).toBe(typed);
        // In any order of the list.
        for (const list of [all, [...all].reverse()]) expect(fit(event, list), `${platform} ${code} ${typed}`).toBe(exact);
        expect(fit(event, all.filter((name) => name !== typed && name !== exact))).toBeNull();
      }
      // The layout types something else with Shift, or macOS leaves Shift out of the character: it counts.
      for (const typed of ['?', '/']) {
        expect(fit(key('Slash', mods, typed), all), platform).toBe('Shift+/');
        expect(fit(key('Slash', mods, typed), names), platform).toBeNull();
      }
      expect(fit(key('KeyG', mods, 'G'), all), platform).toBe('Shift+G');
      expect(fit(key('KeyG', mods, 'G'), names), platform).toBeNull();
      // The keypad needs no Shift.
      expect(fit(key('NumpadDivide', mods, '/'), names), platform).toBeNull();
    }
  });

  it('counts the other modifiers, takes a key without Shift as it is, and nothing from Alt on macOS', () => {
    const shiftSeven = key('Digit7', { ctrlKey: true, altKey: true, shiftKey: true }, '/');
    expect(fittingAccelerator(shiftSeven, ['Ctrl+/', 'Alt+/'], 'win32')).toBeNull();
    expect(fittingAccelerator(key('Slash', { ctrlKey: true }, '/'), ['Ctrl+G', 'Ctrl+/'], 'win32')).toBe('Ctrl+/');
    expect(fittingAccelerator(key('KeyG', { metaKey: true, altKey: true, shiftKey: true }, '/'), ['Cmd+Alt+/'], 'darwin')).toBeNull();
    expect(fittingAccelerator(key('KeyG', { ctrlKey: true }), [], 'linux')).toBeNull();
  });

  it("leaves what AltGr types to the program off macOS, whatever the key, but not to Mindal's own shortcuts", () => {
    const altGr = { ctrlKey: true, altKey: true };
    const fits = (code: string, typed: string, name: string, platform: string, mods = {}): boolean =>
      fittingAccelerator(key(code, { ...altGr, ...mods }, typed), [`Ctrl+Alt+${name}`], platform) !== null;
    for (const platform of ['linux', 'win32']) {
      for (const [code, typed, name] of [
        ['Digit7', '{', '7'], // German
        ['Digit0', '}', '0'], // German
        ['Digit3', '#', '3'], // AZERTY
        ['BracketLeft', '«', '['], // US International
        ['BracketRight', '~', ']'], // German
        ['Equal', '}', '='], // AZERTY
        ['Minus', '\\', '-'], // German
        ['Backslash', '¬', '\\'], // US International
        ['KeyA', 'ą', 'A'], // Polish
        ['Semicolon', 'ł', ';'],
        ['Space', '\u00a0', 'Space'],
      ] as const) {
        expect(fits(code, typed, name, platform), `${platform} ${code} ${typed}`).toBe(false);
        expect(fits(code, name === 'Space' ? ' ' : name.toLowerCase(), name, platform), `${platform} ${name}`).toBe(true);
      }
      expect(fits('KeyA', 'Ą', 'Shift+A', platform, { shiftKey: true })).toBe(false);
      expect(fits('KeyA', 'A', 'Shift+A', platform, { shiftKey: true })).toBe(true);
      // With Shift a key without a letter types another character on every layout.
      expect(fits('Digit7', '&', 'Shift+7', platform, { shiftKey: true })).toBe(true);
      expect(fits('BracketLeft', '{', 'Shift+[', platform, { shiftKey: true })).toBe(true);
      // Keys that type nothing, and a layout of another script.
      expect(fits('ArrowUp', 'ArrowUp', 'Up', platform)).toBe(true);
      expect(fits('F5', 'F5', 'F5', platform)).toBe(true);
      expect(fits('KeyG', '\u043f', 'G', platform)).toBe(true);
      expect(fits('BracketLeft', '\u0445', '[', platform)).toBe(true);
      // Only Ctrl and Alt together are AltGr.
      expect(fittingAccelerator(key('Digit7', { ctrlKey: true }, 'è'), ['Ctrl+7'], platform)).toBe('Ctrl+7');
      expect(fittingAccelerator(key('Digit7', { altKey: true }, 'è'), ['Alt+7'], platform)).toBe('Alt+7');
      // The matcher of Mindal's own shortcuts is as it was.
      expect(matchesAccelerator(key('Digit7', altGr, '{'), 'Ctrl+Alt+7', platform)).toBe(true);
    }
    expect(fits('Digit7', '¶', '7', 'darwin')).toBe(true);
  });

  it('reads an event whose fields are getters, as those of a KeyboardEvent are', () => {
    class Press {
      get key(): string { return '/'; }
      get code(): string { return 'Digit7'; }
      get ctrlKey(): boolean { return true; }
      get shiftKey(): boolean { return true; }
      get altKey(): boolean { return false; }
      get metaKey(): boolean { return false; }
    }
    expect(fittingAccelerator(new Press(), ['Ctrl+/'], 'win32')).toBe('Ctrl+/');
  });
});

describe('canonicalAccelerator', () => {
  it('gives one form for every way to write a key, and takes its own output', () => {
    for (const [written, canonical] of [
      ['Cmd+G', 'Cmd+G'],
      [' shift + command + g ', 'Cmd+Shift+G'],
      ['SHIFT+OPTION+CONTROL+CMD+up', 'Cmd+Ctrl+Alt+Shift+Up'],
      ['opt+5', 'Alt+5'],
      ['f12', 'F12'],
      ['f', 'F'],
      ['Ctrl+\\', 'Ctrl+\\'],
      ['Ctrl+-', 'Ctrl+-'],
    ] as const) {
      expect(canonicalAccelerator(written), written).toBe(canonical);
      expect(canonicalAccelerator(canonical)).toBe(canonical);
    }
  });

  it('is null for what is no key', () => {
    for (const written of ['', '+', 'Cmd', 'Cmd+', '+G', 'Cmd++G', 'Cmd+Cmd+G', 'Super+G', 'CmdOrCtrl+G', 'Cmd+Esc', 'F0', 'F25', 'Cmd+numadd', 'Cmd+10', 'Cmd+!', 'constructor+G', 'Cmd+ArrowUp']) {
      expect(canonicalAccelerator(written), written).toBeNull();
    }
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

describe("the keys of the user's own commands", () => {
  const own = (name: string, accelerator: string | null): UserCommand => ({ name, key: accelerator, run: 'x', wait: false });

  it("run the command by its name, after Mindal's own keys, and are the app's, not the program's", () => {
    const commands = [own('No key', null), own('Git', 'Ctrl+Shift+G'), own('Top', 'F6'), own('Never', 'Ctrl+Shift+W')];
    const git = key('KeyG', { ctrlKey: true, shiftKey: true }, 'G');
    for (const platform of ['linux', 'win32']) {
      expect(commandFor(git, platform, false, commands)).toEqual({ command: 'command.run', name: 'Git' });
      expect(commandFor(key('F6'), platform, false, commands)).toEqual({ command: 'command.run', name: 'Top' });
      expect(commandFor(key('KeyW', { ctrlKey: true, shiftKey: true }, 'W'), platform, false, commands)).toEqual({ command: 'session.close' });
      expect(commandFor(key('KeyG', { ctrlKey: true }), platform, false, commands)).toBeNull();
      expect(commandFor(git, platform)).toBeNull();
      expect(isAppShortcut(git, platform, false, commands)).toBe(true);
      expect(isAppShortcut(git, platform)).toBe(false);
      expect(isAppShortcut(key('F7'), platform, false, commands)).toBe(false);
    }
    // Not only with Cmd on macOS.
    expect(commandFor(key('KeyG', { altKey: true }, '©'), 'darwin', false, [own('Git', 'Alt+G')])).toEqual({ command: 'command.run', name: 'Git' });
    expect(isAppShortcut(key('F6'), 'darwin', false, commands)).toBe(true);
    // German Shift+7 types the slash.
    expect(commandFor(key('Digit7', { ctrlKey: true, shiftKey: true }, '/'), 'linux', false, [own('Slash', 'Ctrl+/')])).toEqual({ command: 'command.run', name: 'Slash' });
  });

  it("stay an input method's while it composes", () => {
    const composing = { ...key('F7'), isComposing: true };
    expect(commandFor(composing, 'darwin', false, [own('Top', 'F7')])).toBeNull();
    expect(isAppShortcut(composing, 'darwin', false, [own('Top', 'F7')])).toBe(false);
  });
});

describe('isTypingKey', () => {
  it('is every key a program gets but F11 of Toggle Full Screen off macOS', () => {
    const f11 = key('F11');
    for (const platform of ['linux', 'win32']) {
      expect(isTypingKey(f11, platform)).toBe(false);
      // The programs still get it.
      expect(isAppShortcut(f11, platform)).toBe(false);
      expect(isTypingKey(key('F11', { shiftKey: true }), platform)).toBe(true);
      expect(isTypingKey(key('F10'), platform)).toBe(true);
      expect(isTypingKey(key('KeyX'), platform)).toBe(true);
    }
    expect(isTypingKey(f11, 'darwin')).toBe(true);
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
    expect(isAppCommand({ command: 'settings.open', number: 1 })).toBe(false);
    expect(isAppCommand({ command: 'view.zoomReset', number: 1 })).toBe(false);
    expect(isAppCommand({ command: 'session.number', number: 10 })).toBe(false);
    expect(isAppCommand({ command: 'session.new', number: 1 })).toBe(false);
    expect(isAppCommand({ command: 'command.run', name: 'Git' })).toBe(true);
    expect(isAppCommand({ command: 'command.run' })).toBe(false);
    expect(isAppCommand({ command: 'commands.add' })).toBe(true);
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

/** The keys that Electron 45 gives the roles on macOS (`getDefaultRoleAccelerator`), and those of a role's menu. */
const MAC_ROLE_KEYS: Record<string, string[]> = {
  about: [],
  services: [],
  hide: ['Command+H'],
  hideothers: ['Command+Alt+H'],
  unhide: [],
  quit: ['Command+Q'],
  undo: ['Command+Z'],
  redo: ['Shift+Command+Z'],
  cut: ['Command+X'],
  selectall: ['Command+A'],
  togglefullscreen: ['Control+Command+F'],
  // Minimize, Zoom, Bring All to Front.
  windowmenu: ['Command+M'],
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
      const items = flatten(menuTemplate({ platform, commands: [], send: (c) => sent.push(c), openSettings: () => opened.push('settings') }));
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
      const accelerators = effectiveAccelerators(flatten(menuTemplate({ platform, commands: [], send: () => {}, openSettings: () => {} })));
      expect(accelerators).toContain('Ctrl+Shift+Q');
      expect(accelerators.filter((a) => /^(Ctrl|Control|CommandOrControl|CmdOrCtrl)\+[A-Z]$/i.test(a))).toEqual([]);
      // Every accelerator is one the terminal lets through to the menu (or a function key).
      const appKeys = appAccelerators(platform, true);
      expect(accelerators.filter((a) => !appKeys.includes(a) && !/^F\d+$/.test(a))).toEqual([]);
    });
  }

  it('has no key on macOS that takenAccelerators does not list, and takenAccelerators none that is not there', () => {
    // Every item with a key, as Electron makes it: a role without a known key here fails the test.
    const keys = flatten(menuTemplate({ platform: 'darwin', commands: [], send: () => {}, openSettings: () => {} })).flatMap((item) => {
      if (item.accelerator) return [String(item.accelerator)];
      if (!item.role) return [];
      const role = item.role.toLowerCase();
      expect(MAC_ROLE_KEYS, role).toHaveProperty(role);
      return MAC_ROLE_KEYS[role]!;
    });
    expect(keys.length).toBeGreaterThan(30);
    const canonical = (list: string[]): string[] => [...new Set(list.map((k) => canonicalAccelerator(k) ?? k))].sort();
    // The keys the menu does not show: the zoom's alternates.
    const alternates = SHORTCUTS.flatMap((s) => [...(s.alternates?.mac ?? [])]);
    expect(canonical([...keys, ...alternates])).toEqual(canonical(takenAccelerators('darwin')));
  });

  it("has no key on Windows and Linux that takenAccelerators does not list, which adds the sidebar's Rename key", () => {
    for (const platform of ['linux', 'win32']) {
      const keys = effectiveAccelerators(flatten(menuTemplate({ platform, commands: [], send: () => {}, openSettings: () => {} })));
      const alternates = SHORTCUTS.flatMap((s) => [...(s.alternates?.other ?? [])]);
      expect([...new Set([...keys, ...alternates, RENAME_KEY.other])].sort()).toEqual([...new Set(takenAccelerators(platform))].sort());
    }
  });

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
