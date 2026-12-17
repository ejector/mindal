// Terminal themes (`src/core/terminal-theme.ts`): the built-in ones and theme files.
import { describe, expect, it } from 'vitest';
import { ANSI_COLOR_KEYS, builtInTheme, DARK_THEME, LIGHT_THEME, parseThemeFile, relativeLuminance, themeColor } from '../../src/core/terminal-theme';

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

describe('relativeLuminance', () => {
  it('is 0 for black, 1 for white, and weighs green most', () => {
    expect(relativeLuminance('#000000')).toBe(0);
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1);
    expect(relativeLuminance('#00ff00')).toBeGreaterThan(relativeLuminance('#ff0000'));
    expect(relativeLuminance('#1e1e1e')).toBeLessThan(0.5);
    expect(relativeLuminance('#fdf6e3')).toBeGreaterThan(0.5);
  });
});

describe('parseThemeFile', () => {
  it('reads xterm.js theme keys; a key left out comes from the base its background picks', () => {
    // A light background: the light theme fills in (its text, selection and palette).
    expect(parseThemeFile('{"background": "#fdf6e3", "foreground": "#657b83", "brightWhite": "#FDF6E3"}')).toEqual({
      theme: { ...LIGHT_THEME, background: '#fdf6e3', foreground: '#657b83', cursor: '#657b83', brightWhite: '#fdf6e3' },
      base: 'light',
      errors: [],
    });
    expect(parseThemeFile('{"background": "#ffffff"}')).toEqual({ theme: LIGHT_THEME, base: 'light', errors: [] });
    // A dark background, or none: the dark theme fills in.
    expect(parseThemeFile('{"background": "#002b36"}')).toEqual({ theme: { ...DARK_THEME, background: '#002b36' }, base: 'dark', errors: [] });
    expect(parseThemeFile('{}')).toEqual({ theme: DARK_THEME, base: 'dark', errors: [] });
    const full = parseThemeFile(JSON.stringify({ ...LIGHT_THEME, cursorAccent: '#fff', selectionForeground: '#000' }));
    expect(full).toEqual({ theme: { ...LIGHT_THEME, cursorAccent: '#ffffff', selectionForeground: '#000000' }, base: 'light', errors: [] });
  });

  it('takes the base the file names, whatever its background', () => {
    expect(parseThemeFile('{"base": "light", "background": "#202020"}')).toEqual({ theme: { ...LIGHT_THEME, background: '#202020' }, base: 'light', errors: [] });
    expect(parseThemeFile('{"base": "dark", "background": "#ffffff"}')).toEqual({ theme: { ...DARK_THEME, background: '#ffffff' }, base: 'dark', errors: [] });
    expect(parseThemeFile('{"base": "light"}')).toEqual({ theme: LIGHT_THEME, base: 'light', errors: [] });
    expect(parseThemeFile('{"base": "solarized", "background": "#ffffff"}')).toEqual({
      theme: LIGHT_THEME,
      base: 'light',
      errors: ['base must be "dark" or "light"; the light theme is the base'],
    });
  });

  it("names unknown keys and wrong colours, which take the base's colour, and keeps the rest", () => {
    expect(parseThemeFile('{"background": "#000", "name": "x", "red": "red", "cursor": 3}')).toEqual({
      theme: { background: '#000000', foreground: '#cccccc', cursor: '#cccccc', selectionBackground: '#264f78' },
      base: 'dark',
      errors: ['unknown key name', 'red must be a hex colour "#rgb" or "#rrggbb"; the dark theme\'s is used', 'cursor must be a hex colour "#rgb" or "#rrggbb"; the dark theme\'s is used'],
    });
    expect(parseThemeFile('{"background": "#fff", "foreground": "black"}')).toEqual({
      theme: LIGHT_THEME,
      base: 'light',
      errors: ['foreground must be a hex colour "#rgb" or "#rrggbb"; the light theme\'s is used'],
    });
  });

  it('gives no theme for a file that is no JSON object', () => {
    expect(parseThemeFile('{').theme).toBeNull();
    expect(parseThemeFile('{').errors).toEqual([expect.stringMatching(/^not valid JSON \(.+\)$/)]);
    for (const text of ['[]', '"dark"', 'null', '3']) {
      expect(parseThemeFile(text)).toEqual({ theme: null, base: 'dark', errors: ['the file must be a JSON object of colours (like {"background": "#ffffff"})'] });
    }
  });
});
