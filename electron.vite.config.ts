import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';

// electron-vite defaults: main = src/main/index.ts, preload = src/preload/index.ts,
// renderer = src/renderer/index.html; output in out/main, out/preload, out/renderer.
// Dependencies (node-pty, @xterm/headless, ...) stay external in main and preload.
export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/main/index.ts') },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/preload/index.ts') },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/renderer/index.html') },
      },
    },
  },
});
