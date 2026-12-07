// The window frame for the page's title bar (no Electron values, unit-tested): the system title
// bar is hidden on every OS. Windows and Linux get Electron's window buttons drawn over the bar
// (`titleBarOverlay`, the bar's colours and height); macOS keeps its traffic lights, centred in
// the bar. The page draws the app menu in the bar off macOS (`pageDrawsMenu`).
import type { BrowserWindowConstructorOptions } from 'electron';
import { TITLE_BAR_HEIGHT } from '../preload/messages';

/** The bar's background (the sidebar's) and the window buttons' symbol colour. */
export const TITLE_BAR_COLOR = '#252526';
export const TITLE_BAR_SYMBOL_COLOR = '#cccccc';
/** The height of macOS's traffic lights, in pixels. */
const TRAFFIC_LIGHT_HEIGHT = 16;
/** The traffic lights' distance from the window's left edge. */
const TRAFFIC_LIGHT_X = 12;

export type TitleBarOptions = Pick<BrowserWindowConstructorOptions, 'titleBarStyle' | 'titleBarOverlay' | 'trafficLightPosition'>;

/** The window options for `platform` (a Node `process.platform` value). */
export function titleBarOptions(platform: string): TitleBarOptions {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: TRAFFIC_LIGHT_X, y: Math.round((TITLE_BAR_HEIGHT - TRAFFIC_LIGHT_HEIGHT) / 2) },
    };
  }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: TITLE_BAR_COLOR, symbolColor: TITLE_BAR_SYMBOL_COLOR, height: TITLE_BAR_HEIGHT },
  };
}

/** True when the page draws the app menu: off macOS, or on macOS with `MINDAL_TEST_PAGE_MENU=1` (tests). */
export function pageDrawsMenu(platform: string, env: Readonly<Record<string, string | undefined>>): boolean {
  return platform !== 'darwin' || env.MINDAL_TEST_PAGE_MENU === '1';
}
