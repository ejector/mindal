// The app settings (`settings.yaml`) as the window applies them: the CSS variables they set on
// `:root`, the terminal's look (font, size with the zoom, theme) and the message their problems
// show. No DOM.
import { TERMINAL_FONT_SIZE } from '../core/settings-table';
import { isLightTheme, type TerminalTheme } from '../core/terminal-theme';
import type { SettingsState } from '../core/types';

/** The terminal's text size limits (`terminal.font-size` and the zoom), in CSS pixels. */
export const MIN_TERMINAL_FONT_SIZE = TERMINAL_FONT_SIZE.min;
export const MAX_TERMINAL_FONT_SIZE = TERMINAL_FONT_SIZE.max;

/** The CSS variables (`--name`, value) the settings set on `:root`. */
export function settingsProperties(state: SettingsState): [string, string][] {
  const values = state.values;
  return [
    ['--session-bar-height', `${values.bar.height}px`],
    ['--session-bar-font-size', `${values.bar['font-size']}px`],
    ['--session-bar-color', values.bar.color],
    // The session bar draws its meters in the terminal's font; the terminal area's inset shows
    // the theme's background around the terminal.
    ['--terminal-font', values.terminal['font-family']],
    ['--terminal-bg', state.terminalTheme.background],
    // The colour scheme of the frame of a text page or a clicked picture: with another one Chromium
    // would lay white under it (`styles.css`).
    ['--terminal-color-scheme', isLightTheme(state.terminalTheme) ? 'light' : 'dark'],
  ];
}

/** The message the window shows for the settings file's problems, one per line; null when there are none. */
export function settingsMessage(state: SettingsState): string | null {
  return state.errors.length === 0 ? null : state.errors.join('\n');
}

/** What every session's xterm.js gets: the font, its size (zoom included) and the theme's colours. */
export interface TerminalLook {
  fontFamily: string;
  fontSize: number;
  theme: TerminalTheme;
}

/**
 * The terminal's zoom (View → Zoom In / Zoom Out / Actual Size): a step in CSS pixels added to
 * `terminal.font-size`, the sum kept within 6–48. Not saved; a new `terminal.font-size` ends it.
 */
export class TerminalZoom {
  private base: number;
  private offset = 0;

  constructor(base: number) {
    this.base = base;
  }

  /** The text size in use. */
  get size(): number {
    return this.base + this.offset;
  }

  /** `terminal.font-size` from the settings; a change of it ends the zoom. Returns whether the size changed. */
  setBase(base: number): boolean {
    if (base === this.base) return false;
    const before = this.size;
    this.base = base;
    this.offset = 0;
    return this.size !== before;
  }

  /** One pixel larger (`+1`) or smaller (`-1`), within the limits. Returns whether the size changed. */
  step(delta: 1 | -1): boolean {
    const size = Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, this.size + delta));
    if (size === this.size) return false;
    this.offset = size - this.base;
    return true;
  }

  /** Back to `terminal.font-size`. Returns whether the size changed. */
  reset(): boolean {
    if (this.offset === 0) return false;
    this.offset = 0;
    return true;
  }
}
