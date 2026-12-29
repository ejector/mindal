import path from 'node:path';
import { Script } from 'node:vm';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { pageScriptEsbuild } from '../../scripts/page-script.mjs';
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
