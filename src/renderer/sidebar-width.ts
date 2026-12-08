// The workspaces sidebar's width: its limits, the saved preference and the width a drag of the
// sash gives. The width is `#sidebar`'s CSS `width`; its 1 px border comes on top of it. No DOM:
// unit-tested.

/** The sidebar's width at first launch and after a double-click on the sash. */
export const DEFAULT_SIDEBAR_WIDTH = 240;
/** The narrowest sidebar; it wins over the terminal's minimum in a window too narrow for both. */
export const MIN_SIDEBAR_WIDTH = 160;
/** The room `#terminal-area` keeps next to the sidebar. */
export const MIN_TERMINAL_WIDTH = 300;
/** The sidebar's right border, outside its CSS `width`. */
export const SIDEBAR_BORDER = 1;
/** The `localStorage` key of the chosen width. */
export const SIDEBAR_WIDTH_KEY = 'mindal.sidebarWidth';

/** The width shown for `width` in a window `windowWidth` wide, in whole pixels. */
export function clampSidebarWidth(width: number, windowWidth: number): number {
  const max = Math.floor(windowWidth) - MIN_TERMINAL_WIDTH - SIDEBAR_BORDER;
  return Math.max(Math.min(Math.round(width), max), MIN_SIDEBAR_WIDTH);
}

/**
 * The saved preference: the default when nothing (or no number) was saved, at least the minimum.
 * There is no upper bound here: the window's width clamps it when it is shown.
 */
export function parseSavedWidth(saved: string | null): number {
  if (saved === null || saved.trim() === '') return DEFAULT_SIDEBAR_WIDTH;
  const width = Number(saved);
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.round(Math.max(width, MIN_SIDEBAR_WIDTH));
}

/** The width while dragging: the width at the press plus the pointer's movement, clamped. */
export function dragWidth(startWidth: number, startX: number, x: number, windowWidth: number): number {
  return clampSidebarWidth(startWidth + x - startX, windowWidth);
}
