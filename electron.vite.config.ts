import { defineConfig } from 'electron-vite';

// electron-vite defaults: main = src/main/index.ts, preload = src/preload/index.ts,
// renderer = src/renderer/index.html; output in out/main, out/preload, out/renderer.
// Dependencies (node-pty, @xterm/headless, ...) stay external in main and preload.
export default defineConfig({ main: {}, preload: {}, renderer: {} });
