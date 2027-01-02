// Loaded into Electron before the app (`-r`, see `APP_ARGS` in helpers.ts) when E2E or perf runs on a
// developer's Mac: the app's windows are fully transparent, let the mouse through and never take the
// focus, and the app stays out of the Dock and the app switcher, so a run does not disturb the user.
// The windows are still on screen for macOS and Chromium: they lay out, paint and take screenshots.
//
// The focus is only recorded: `show()` and `focus()` make a window the focused one for main
// (`isFocused()`, `getFocusedWindow()`, the `focus` and `blur` events), macOS is never asked for it.
// Minimizing is recorded too: a minimized window is a hidden one here, as macOS would put its tile
// into the Dock. Tests of the system's own focus or of full screen need real windows: they skip
// themselves (`hiddenWindows`). Plain CommonJS: Electron loads it as it is.
const { app, BrowserWindow } = require('electron');

app.setActivationPolicy('accessory');
app.focus = () => {};

/** @type {Electron.BrowserWindow | null} */
let focused = null;
/** @type {WeakSet<Electron.BrowserWindow>} */
const minimized = new WeakSet();

function setFocused(win) {
  if (focused === win) return;
  const last = focused;
  focused = win;
  if (last && !last.isDestroyed()) last.emit('blur', {});
  if (win) win.emit('focus', {});
}

const proto = BrowserWindow.prototype;
const { showInactive, hide } = proto;

proto.showInactive = function () {
  this.setOpacity(0);
  this.setIgnoreMouseEvents(true);
  minimized.delete(this);
  showInactive.call(this);
};
proto.show = function () {
  this.showInactive();
  setFocused(this);
};
// As Electron's own: a hidden window takes no focus.
proto.focus = function () {
  if (this.isVisible()) setFocused(this);
};
proto.blur = function () {
  if (focused === this) setFocused(null);
};
proto.hide = function () {
  hide.call(this);
  if (focused === this) setFocused(null);
};
// As on macOS, a minimized window is not visible (`isVisible()`).
proto.minimize = function () {
  this.hide();
  minimized.add(this);
};
proto.isMinimized = function () {
  return minimized.has(this);
};
// As macOS: a window that comes out of the Dock takes the focus.
proto.restore = function () {
  if (minimized.has(this)) this.show();
};
proto.isFocused = function () {
  return focused === this;
};
app.on('browser-window-created', (_event, win) => {
  // As on macOS: when the focused window closes, another one of the app gets the focus.
  win.on('closed', () => {
    if (focused !== win) return;
    setFocused(BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed() && w.isVisible()) ?? null);
  });
});
