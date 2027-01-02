// `import script from './text-page.ts?page-script'`: a page's TypeScript entry bundled with
// everything it imports (highlight.js) into one JavaScript string, ready to stand inside an inline
// `<script>`. The same plugin for esbuild (`build-cli.mjs`: run-core) and for Vite (electron-vite's
// main, vitest), so nothing is read from disk at run time.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { Script } from 'node:vm';
import { build } from 'esbuild';

const SUFFIX = '?page-script';
const ROOT = dirname(import.meta.dirname);

/** highlight.js's licence, which must go with its code. */
async function licences() {
  const file = createRequire(import.meta.url).resolve('highlight.js/package.json');
  const text = await readFile(resolve(dirname(file), 'LICENSE'), 'utf8');
  return `/*! highlight.js\n${text.trim()}\n*/`;
}

/** Bundles the entry: the script as a string and the files it is made of. */
export async function pageScript(entry) {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    target: 'es2023',
    format: 'iife',
    minify: true,
    write: false,
    metafile: true,
    logLevel: 'silent',
    banner: { js: await licences() },
  });
  // Inside `<script>` an HTML parser would stop at `</script`, and `<!--` with `<script` after it
  // would hide the real end. In a string and in a regular expression `\x3C` is `<`.
  const text = result.outputFiles[0].text.replace(/<(?=!--|\/?script)/gi, '\\x3C');
  // Throws when an escape landed in code.
  new Script(text);
  return { text, files: Object.keys(result.metafile.inputs).map((file) => resolve(ROOT, file)) };
}

export const pageScriptEsbuild = {
  name: 'page-script',
  setup(b) {
    b.onResolve({ filter: /\?page-script$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.slice(0, -SUFFIX.length)),
      namespace: 'page-script',
    }));
    b.onLoad({ filter: /.*/, namespace: 'page-script' }, async (args) => {
      const { text, files } = await pageScript(args.path);
      return { contents: text, loader: 'text', watchFiles: files };
    });
  },
};

export function pageScriptVite() {
  // The leading NUL keeps other plugins off the id.
  const prefix = '\0page-script:';
  return {
    name: 'page-script',
    enforce: 'pre',
    resolveId(source, importer) {
      // An id made here may be resolved again (vitest does).
      if (source.startsWith(prefix)) return source;
      if (!source.endsWith(SUFFIX) || importer === undefined) return null;
      return prefix + resolve(dirname(importer), source.slice(0, -SUFFIX.length)) + SUFFIX;
    },
    async load(id) {
      if (!id.startsWith(prefix)) return null;
      const { text, files } = await pageScript(id.slice(prefix.length, -SUFFIX.length));
      for (const file of files) this.addWatchFile(file);
      return { code: `export default ${JSON.stringify(text)};`, moduleType: 'js' };
    },
  };
}
