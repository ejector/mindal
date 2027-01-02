import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import { pageScriptVite } from './scripts/page-script.mjs';

// electron-vite defaults: main = src/main/index.ts, preload = src/preload/index.ts; output in
// out/main, out/preload, out/renderer. The renderer has two pages: the main window's
// (`index.html`) and the settings window's (`settings.html`).
// Dependencies (node-pty, @xterm/headless, ...) stay external in main and preload. Main serves the
// viewer's text page, whose script it holds as a string (`?page-script`).
export default defineConfig({
  main: { plugins: [pageScriptVite()] },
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
