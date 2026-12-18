import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';

// electron-vite defaults: main = src/main/index.ts, preload = src/preload/index.ts; output in
// out/main, out/preload, out/renderer. The renderer has two pages: the main window's
// (`index.html`) and the settings window's (`settings.html`).
// Dependencies (node-pty, @xterm/headless, ...) stay external in main and preload.
export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          settings: resolve(__dirname, 'src/renderer/settings.html'),
        },
      },
    },
  },
});
