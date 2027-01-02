// `import script from './text-page.ts?page-script'`: a page's TypeScript entry bundled with
// everything it imports (highlight.js, or `@pierre/diffs`) into one JavaScript string, ready to
// stand inside an inline `<script>`. The same plugin for esbuild (`build-cli.mjs`: run-core) and for
// Vite (electron-vite's main, vitest), so nothing is read from disk at run time.
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { build } from 'esbuild';

const SUFFIX = '?page-script';

/**
 * What stands in for modules that an entry's libraries import and the page never uses, by the
 * entry's name. `{ file }` is a module beside the entry, `{ code }` the module's text.
 */
const REPLACED = {
  'diff-page.ts': {
    // Shiki's list of all languages: ours has those the page highlights.
    'shiki/langs': { file: 'languages.ts' },
    // The bundled themes: the page has one of its own.
    '@pierre/theming/themes': { code: 'export const themes = { getTheme: () => undefined };' },
    // WebAssembly, which the page's policy forbids: the highlighters and the diff code.
    '@pierre/highlights': { code: 'module.exports = {};' },
    '@pierre/highlights/themes/loader': { code: 'module.exports = {};' },
    '@pierre/patches': { code: 'module.exports = {};' },
    'shiki/engine/oniguruma': { code: 'module.exports = {};' },
    'shiki/wasm': { code: 'module.exports = {};' },
  },
};

/** Replaces the modules; the build fails when one is no longer imported (the library has changed). */
function replacing(modules, folder) {
  return {
    name: 'replaced-modules',
    setup(b) {
      const found = new Set();
      b.onResolve({ filter: /^[^./]/ }, ({ path }) => {
        if (!Object.hasOwn(modules, path)) return null;
        found.add(path);
        const { file } = modules[path];
        return file ? { path: resolve(folder, file) } : { path, namespace: 'replaced' };
      });
      b.onLoad({ filter: /.*/, namespace: 'replaced' }, ({ path }) => ({ contents: modules[path].code, loader: 'js' }));
      b.onEnd(() => ({
        errors: Object.keys(modules)
          .filter((path) => !found.has(path))
          .map((path) => ({ text: `No import of "${path}", which this page's bundle replaces` })),
      }));
    },
  };
}

/** The licences of the packages whose code is in the bundle, which must go with it; `files` as paths from `root`. */
async function licences(files, root) {
  const folders = new Set(files.map((file) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file)?.[0]).filter(Boolean));
  const texts = await Promise.all(
    [...folders].sort().map(async (folder) => {
      const name = folder.slice(folder.lastIndexOf('node_modules/') + 'node_modules/'.length);
      const names = (await readdir(join(root, folder))).filter((file) => /^(?:licen[cs]e|notice)/i.test(file)).sort();
      if (names.length === 0) throw new Error(`${name} has no licence file`);
      const parts = await Promise.all(names.map((file) => readFile(join(root, folder, file), 'utf8')));
      return `/*! ${name}\n${parts.map((part) => part.trim()).join('\n\n').replaceAll('*/', '* /')}\n*/\n`;
    }),
  );
  return texts.join('');
}

/** Bundles the entry: the script as a string and the files it is made of. */
export async function pageScript(entry, replaced = REPLACED[basename(entry)]) {
  // Not this file's own folder: electron-vite bundles it into its config, where that is another one.
  const root = dirname(resolve(entry));
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    target: 'es2023',
    format: 'iife',
    minify: true,
    write: false,
    outdir: 'out',
    metafile: true,
    logLevel: 'silent',
    plugins: replaced ? [replacing(replaced, root)] : [],
  });
  const [output] = Object.values(result.metafile.outputs);
  const used = Object.keys(output.inputs).filter((file) => output.inputs[file].bytesInOutput > 0);
  // Inside `<script>` an HTML parser would stop at `</script`, and `<!--` with `<script` after it
  // would hide the real end. In a string and in a regular expression `\x3C` is `<`.
  const text = ((await licences(used, root)) + result.outputFiles[0].text).replace(/<(?=!--|\/?script)/gi, '\\x3C');
  // Throws when an escape landed in code.
  new Script(text);
  const files = Object.keys(result.metafile.inputs).filter((file) => !file.startsWith('replaced:'));
  return { text, files: files.map((file) => resolve(root, file)) };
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
