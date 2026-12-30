import path from 'node:path';
import { Script } from 'node:vm';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { pageScript, pageScriptEsbuild } from '../../scripts/page-script.mjs';
import diffScript from '../../src/diff-view/diff-page.ts?page-script';
import script from '../../src/viewer-page/text-page.ts?page-script';

describe('?page-script', () => {
  it('imports the text page as one JavaScript string with highlight.js and its licence', () => {
    expect(typeof script).toBe('string');
    expect(() => new Script(script)).not.toThrow();
    expect(script).toContain('hljs-');
    expect(script).toContain('Redistributions in binary form');
    expect(script).not.toMatch(/\brequire\(|^import /m);
  });

  it('is safe inside an inline script', () => {
    expect(script).not.toMatch(/<\/?script|<!--/i);
    expect(diffScript).not.toMatch(/<\/?script|<!--/i);
  });

  it('imports the diff page with the parts of its library that it uses, under 5 MB', () => {
    expect(() => new Script(diffScript)).not.toThrow();
    expect(Buffer.byteLength(diffScript)).toBeLessThan(5_000_000);
    // Some of the languages, and none of the rest: another language, a bundled theme, WebAssembly.
    expect(diffScript).toContain('source.ts');
    expect(diffScript).toContain('source.toml');
    expect(diffScript).not.toMatch(/source\.solidity|pierre-dark-soft|AGFzbQ/);
  });

  it('puts the licence of every package in the bundle at its top', () => {
    const packages = [...diffScript.matchAll(/^\/\*! (\S+)$/gm)].map((match) => match[1]);
    expect(packages).toEqual(expect.arrayContaining(['@pierre/diffs', '@shikijs/langs', '@shikijs/core', 'shiki', 'diff', 'oniguruma-to-es']));
    expect(packages).not.toContain('highlight.js');
    expect(diffScript).toContain('Apache License');
  });

  it('fails when the page no longer imports a module that is replaced', async () => {
    const entry = path.join(import.meta.dirname, '../../src/viewer-page/bottom-line.ts');
    await expect(pageScript(entry, { 'some/inner.js': { code: '' } })).rejects.toThrow('No import of "some/inner.js"');
  });

  it('is the same through the esbuild plugin', async () => {
    const result = await build({
      stdin: { contents: `import script from './text-page.ts?page-script'; module.exports = script;`, resolveDir: path.join(import.meta.dirname, '../../src/viewer-page') },
      bundle: true,
      write: false,
      format: 'cjs',
      plugins: [pageScriptEsbuild],
    });
    const module = { exports: '' };
    new Script(`(module) => {${result.outputFiles[0]!.text}}`).runInThisContext()(module);
    expect(module.exports).toBe(script);
  });
});
