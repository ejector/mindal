// Bundles the `mindal` CLI and the headless core runner into single files.
// Native and runtime dependencies stay external and load from node_modules.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { pageScriptEsbuild } from './page-script.mjs';

/** `import text from './file?raw'` (as in Vite): the file's content as a string. */
const rawPlugin = {
  name: 'raw',
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: resolve(args.resolveDir, args.path.slice(0, -'?raw'.length)), namespace: 'raw' }));
    b.onLoad({ filter: /.*/, namespace: 'raw' }, async (args) => ({ contents: await readFile(args.path, 'utf8'), loader: 'text' }));
  },
};

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  logLevel: 'warning',
  external: ['electron', 'node-pty', '@xterm/headless', '@xterm/addon-serialize'],
  plugins: [rawPlugin, pageScriptEsbuild],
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
