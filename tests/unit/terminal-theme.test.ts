// Terminal themes (`src/core/terminal-theme.ts`): the built-in ones and theme files.
import { describe, expect, it } from 'vitest';
import { ANSI_COLOR_KEYS, builtInTheme, DARK_THEME, LIGHT_THEME, parseThemeFile, themeColor } from '../../src/core/terminal-theme';

describe('built-in themes', () => {
  it('has dark (the colours Mindal always had) and light with a full palette', () => {
    expect(DARK_THEME).toEqual({ background: '#1e1e1e', foreground: '#cccccc', cursor: '#cccccc', selectionBackground: '#264f78' });
    expect(LIGHT_THEME.background).toBe('#ffffff');
    for (const key of ANSI_COLOR_KEYS) expect(themeColor(LIGHT_THEME[key])).toBe(LIGHT_THEME[key]);
    expect(builtInTheme('dark')).toBe(DARK_THEME);
    expect(builtInTheme('light')).toBe(LIGHT_THEME);
    expect(builtInTheme('solarized')).toBeUndefined();
    expect(builtInTheme('toString')).toBeUndefined();
  });
});

describe('themeColor', () => {
  it('takes #rgb and #rrggbb in any case, as #rrggbb lower-case', () => {
    expect(themeColor('#ABC')).toBe('#aabbcc');
    expect(themeColor('#1E1E1E')).toBe('#1e1e1e');
    for (const bad of ['red', '#abcd', '#1e1e1e80', 'rgb(0,0,0)', 12, null]) expect(themeColor(bad)).toBeUndefined();
  });
});

describe('parseThemeFile', () => {
  it('reads xterm.js theme keys; a key left out has its default', () => {
    expect(parseThemeFile('{"background": "#fdf6e3", "foreground": "#657b83", "brightWhite": "#FDF6E3"}')).toEqual({
      theme: { background: '#fdf6e3', foreground: '#657b83', cursor: '#657b83', selectionBackground: '#264f78', brightWhite: '#fdf6e3' },
      errors: [],
    });
    expect(parseThemeFile('{}')).toEqual({ theme: DARK_THEME, errors: [] });
    const full = parseThemeFile(JSON.stringify({ ...LIGHT_THEME, cursorAccent: '#fff', selectionForeground: '#000' }));
    expect(full).toEqual({ theme: { ...LIGHT_THEME, cursorAccent: '#ffffff', selectionForeground: '#000000' }, errors: [] });
  });

  it('names unknown keys and wrong colours and keeps the rest', () => {
    expect(parseThemeFile('{"background": "#000", "name": "x", "red": "red", "cursor": 3}')).toEqual({
      theme: { background: '#000000', foreground: '#cccccc', cursor: '#cccccc', selectionBackground: '#264f78' },
      errors: ['unknown key name', 'red must be a hex colour "#rgb" or "#rrggbb"; its default is used', 'cursor must be a hex colour "#rgb" or "#rrggbb"; its default is used'],
    });
  });

  it('gives no theme for a file that is no JSON object', () => {
    expect(parseThemeFile('{').theme).toBeNull();
    expect(parseThemeFile('{').errors).toEqual([expect.stringMatching(/^not valid JSON \(.+\)$/)]);
    for (const text of ['[]', '"dark"', 'null', '3']) {
      expect(parseThemeFile(text)).toEqual({ theme: null, errors: ['the file must be a JSON object of colours (like {"background": "#ffffff"})'] });
    }
  });
});
