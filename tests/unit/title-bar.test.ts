// The window frame for the page's title bar per OS, and when the page draws the menu
// (`src/main/title-bar.ts`).
import { describe, expect, it } from 'vitest';
import { pageDrawsMenu, titleBarOptions } from '../../src/main/title-bar';
import { TITLE_BAR_HEIGHT } from '../../src/preload/messages';

describe('titleBarOptions', () => {
  for (const platform of ['win32', 'linux']) {
    it(`hides the title bar and draws the window buttons over the bar on ${platform}`, () => {
      expect(titleBarOptions(platform)).toEqual({
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#252526', symbolColor: '#cccccc', height: TITLE_BAR_HEIGHT },
      });
    });
  }

  it('hides the title bar and centres the traffic lights in the bar on macOS', () => {
    const options = titleBarOptions('darwin');
    expect(options.titleBarStyle).toBe('hidden');
    expect(options.titleBarOverlay).toBeUndefined();
    expect(options.trafficLightPosition).toEqual({ x: 12, y: 10 });
    // 16 px lights, centred in the 35 px bar to the nearest pixel.
    const y = options.trafficLightPosition!.y;
    expect(Math.abs(y + 16 / 2 - TITLE_BAR_HEIGHT / 2)).toBeLessThanOrEqual(0.5);
  });

  it('has the bar 35 px high', () => {
    expect(TITLE_BAR_HEIGHT).toBe(35);
  });
});

describe('pageDrawsMenu', () => {
  it('draws the menu off macOS', () => {
    expect(pageDrawsMenu('win32', {})).toBe(true);
    expect(pageDrawsMenu('linux', {})).toBe(true);
  });

  it('leaves it to the macOS menu bar unless MINDAL_TEST_PAGE_MENU=1', () => {
    expect(pageDrawsMenu('darwin', {})).toBe(false);
    expect(pageDrawsMenu('darwin', { MINDAL_TEST_PAGE_MENU: '0' })).toBe(false);
    expect(pageDrawsMenu('darwin', { MINDAL_TEST_PAGE_MENU: '1' })).toBe(true);
  });
});
