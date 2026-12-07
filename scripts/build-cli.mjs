// Bundles the `mindal` CLI and the headless core runner into single files.
// Native and runtime dependencies stay external and load from node_modules.
import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  logLevel: 'warning',
  external: ['electron', 'node-pty', '@xterm/headless', '@xterm/addon-serialize'],
  loader: { '.md': 'text' },
};

await build({
  ...common,
  entryPoints: ['src/cli/main.ts'],
  outfile: 'out/cli/mindal.js',
});

await build({
  ...common,
  entryPoints: ['src/core/run-core.ts'],
  outfile: 'out/core/run-core.js',
});
