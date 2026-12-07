// The tray icon (macOS menu bar, Windows notification area, Linux status icon where the desktop
// supports one) with its menu: Show Mindal / Quit Mindal. A click on the icon shows the window
// on Windows and Linux; on macOS a click opens the menu, like other menu bar icons.
import { Menu, nativeImage, Tray } from 'electron';
import { trayIconFile, trayMenuTemplate, type TrayActions } from './lifecycle';
import { resourcePath } from './resources';

/** Creates the tray icon; null where the platform cannot show one (the window stays reachable). */
export function createTray(actions: TrayActions): Tray | null {
  try {
    const file = resourcePath(trayIconFile(process.platform));
    const image = nativeImage.createFromPath(file);
    // A missing or unreadable file gives an empty image, and a tray with it is invisible.
    if (image.isEmpty()) {
      console.error(`Mindal: the tray icon could not be created: no image in ${file}`);
      return null;
    }
    if (process.platform === 'darwin') image.setTemplateImage(true);
    const tray = new Tray(image);
    tray.setToolTip('Mindal');
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(actions)));
    if (process.platform !== 'darwin') tray.on('click', () => actions.show());
    return tray;
  } catch (error) {
    console.error('Mindal: the tray icon could not be created:', error);
    return null;
  }
}
