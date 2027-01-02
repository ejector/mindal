// The app launches with an isolated data folder and shows its window, an invisible one on a
// developer's Mac (`background-windows.cjs`).
import { expect, test } from '@playwright/test';
import { hiddenWindows, launchApp, pressShortcut, screenshot } from './helpers';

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

test('hidden windows: transparent, with a recorded focus and minimized state, and the app never the active one', async () => {
  test.skip(!hiddenWindows, 'only where the windows are hidden: a Mac outside CI');
  const launched = await launchApp();
  try {
    const { app, window } = launched;
    /** What main sees of the main and the settings window; null for a window that is not there. */
    const state = () =>
      app.evaluate(({ app: electronApp, BrowserWindow }) => {
        const all = BrowserWindow.getAllWindows();
        const look = (w: Electron.BrowserWindow | undefined) =>
          w ? { visible: w.isVisible(), minimized: w.isMinimized(), opacity: w.getOpacity(), focused: w.isFocused() } : null;
        return {
          main: look(all.find((w) => w.getTitle() !== 'Settings')),
          settings: look(all.find((w) => w.getTitle() === 'Settings')),
          active: electronApp.isActive(),
        };
      });
    /** Runs a method of the main window, as the app does. */
    const main = (method: 'show' | 'showInactive' | 'focus' | 'hide' | 'minimize' | 'restore') =>
      app.evaluate(({ BrowserWindow }, name) => BrowserWindow.getAllWindows().find((w) => w.getTitle() !== 'Settings')![name](), method);
    const shown = { visible: true, minimized: false, opacity: 0, focused: true };
    const behind = { ...shown, focused: false };

    await expect.poll(state).toEqual({ main: shown, settings: null, active: false });
    await pressShortcut(window, 'Meta+Comma', 'Control+Comma');
    await expect.poll(state).toEqual({ main: behind, settings: shown, active: false });
    await main('focus');
    await expect.poll(state).toEqual({ main: shown, settings: behind, active: false });

    // Closing the focused window gives the focus to the other one.
    await pressShortcut(window, 'Meta+Comma', 'Control+Comma');
    await expect.poll(state).toEqual({ main: behind, settings: shown, active: false });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Settings')!.close());
    await expect.poll(state).toEqual({ main: shown, settings: null, active: false });

    // A hidden window takes no focus; shown, it has it again.
    await main('hide');
    await main('focus');
    await expect.poll(state).toMatchObject({ main: { visible: false, minimized: false, focused: false }, active: false });
    await main('show');
    await expect.poll(state).toMatchObject({ main: shown, active: false });

    // The app asks macOS for nothing; a late activation would show in the checks below.
    await app.evaluate(({ app: electronApp }) => electronApp.focus({ steal: true }));
    await expect.poll(state).toMatchObject({ main: shown, active: false });

    // Minimized until it is restored, or shown without the focus.
    for (const [back, after] of [['restore', shown], ['showInactive', behind]] as const) {
      await main('minimize');
      await expect.poll(state).toMatchObject({ main: { visible: false, minimized: true, focused: false }, active: false });
      await main(back);
      await expect.poll(state).toMatchObject({ main: after, active: false });
    }
  } finally {
    await launched.close();
  }
});
