// The app launches with an isolated data folder and shows its window.
import { expect, test } from '@playwright/test';
import { launchApp, screenshot } from './helpers';

test('the app launches and shows the window', async () => {
  const launched = await launchApp();
  try {
    const { app, window, dataDir } = launched;
    // `Mindal`, or `<session> — <workspace> — Mindal` once a session is selected.
    await expect(window).toHaveTitle(/(^| — )Mindal$/);
    await expect(window.locator('#sidebar')).toBeVisible();
    await expect(window.locator('#terminal-area')).toBeVisible();

    const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'));
    expect(userData).toBe(dataDir);

    // The window is shown on `ready-to-show`, which can come after `domcontentloaded`.
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false))
      .toBe(true);

    await screenshot(window, 'smoke-launch');
  } finally {
    await launched.close();
  }
});
