import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { highlight, HighlightedText, knowsLanguage, markupRuns, PacedWork } from '../../src/viewer-page/text-highlight';

/** The runs of a line as `text class`. */
function runs(result: HighlightedText, line: number, from?: number, to?: number): string[] {
  const text = result.text.split('\n')[line]!;
  return result.runs(line, from, to).map((run) => `${text.slice(run.start, run.start + run.length)} ${run.className}`);
}

describe('highlight', () => {
  it('gives runs by line, also of a comment over several lines', () => {
    const result = highlight('const a = "x<y>&amp;";\n/* one\n\ntwo */ let b;', 'typescript')!;
    expect(runs(result, 0)).toEqual(['const hljs-keyword', '"x<y>&amp;" hljs-string']);
    expect(runs(result, 1)).toEqual(['/* one hljs-comment']);
    expect(runs(result, 2)).toEqual([]);
    expect(runs(result, 3)).toEqual(['two */ hljs-comment', 'let hljs-keyword']);
    expect(result.runs(4)).toEqual([]);
  });

  it('cuts the runs at the asked columns', () => {
    const result = highlight('const a = "abc";', 'javascript')!;
    expect(runs(result, 0, 3, 12)).toEqual(['st hljs-keyword', '"a hljs-string']);
  });

  it('gives back the text of every file it highlights', () => {
    const root = path.join(import.meta.dirname, '..', '..');
    const files = {
      'src/core/viewer.ts': 'typescript', 'README.md': 'markdown', 'package.json': 'json', 'src/renderer/index.html': 'xml', 'src/renderer/styles.css': 'css',
      'src/core/shell-integration/bash/mindal.bash': 'bash', 'src/core/shell-integration/pwsh/mindal.ps1': 'powershell', '.github/workflows/ci.yml': 'yaml',
    };
    for (const [file, language] of Object.entries(files)) {
      const text = readFileSync(path.join(root, file), 'utf8');
      const result = highlight(text, language);
      expect(result, file).not.toBeNull();
      const lines = text.split('\n');
      let count = 0;
      for (const [i, line] of lines.entries()) {
        let end = 0;
        for (const run of result!.runs(i)) {
          expect(run.start).toBeGreaterThanOrEqual(end);
          expect(run.length).toBeGreaterThan(0);
          end = run.start + run.length;
          count++;
        }
        expect(end).toBeLessThanOrEqual(line.length);
      }
      expect(count, file).toBeGreaterThan(5);
    }
  });

  it('leaves a text with very long words plain, which some grammars take minutes for', () => {
    for (const word of ['x'.repeat(65_536), '7'.repeat(65_536), 'a-b.c$_1'.repeat(8192), `${'x'.repeat(4096)}\n`.repeat(9)]) {
      const start = performance.now();
      for (const language of ['ini', 'java', 'typescript']) expect(highlight(word, language)).toBeNull();
      expect(performance.now() - start).toBeLessThan(1000);
    }
    expect(highlight(`const a = "${'x'.repeat(11_000)}";`, 'typescript')).not.toBeNull();
    expect(highlight(`const a = "${'ab+/'.repeat(50_000)}";`, 'typescript')).not.toBeNull();
  });

  it('is null for a language it does not know', () => {
    expect(knowsLanguage('nonsense')).toBe(false);
    expect(highlight('text', 'nonsense')).toBeNull();
  });
});

describe('markupRuns', () => {
  it('takes the innermost class, and none from a wrapper of another language', () => {
    const markup = '<span class="hljs-string">a<span class="hljs-subst">b<span class="language-xml">c</span></span>&lt;</span>d<span class="language-css">e</span>';
    const result = markupRuns(markup, 'abc<de')!;
    expect(runs(result, 0)).toEqual(['a hljs-string', 'bc hljs-subst', '< hljs-string']);
  });

  it('takes words that name properties of every object as text', () => {
    expect(runs(markupRuns('<span class="k">constructor</span>', 'constructor')!, 0)).toEqual(['constructor k']);
  });

  it('is null for markup that is not of the text', () => {
    for (const [markup, text] of [['ab', 'a'], ['a', 'ab'], ['x', 'a'], ['a</span>', 'a'], ['a<b>', 'a<b>'], ['a&nbsp;', 'a&nbsp;']] as const) {
      expect(markupRuns(markup, text), markup).toBeNull();
    }
  });
});

describe('HighlightedText.has', () => {
  it('tells whether a line still has a text at a column', () => {
    const text = highlight('const a = 1;\nconst b = 2;', 'typescript')!;
    expect(text.has(1, 0, 'const b = 2;')).toBe(true);
    expect(text.has(1, 6, 'b = ')).toBe(true);
    expect(text.has(1, 0, 'const c = 2;')).toBe(false);
    expect(text.has(2, 0, '')).toBe(false);
  });
});

describe('PacedWork', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('runs once for several requests, then no sooner than the work took', () => {
    let now = 0;
    let count = 0;
    const paced = new PacedWork(() => {
      count++;
      now += 300;
    }, () => now);
    paced.request();
    paced.request();
    expect(count).toBe(0);
    vi.advanceTimersByTime(1);
    expect(count).toBe(1);
    paced.request();
    vi.advanceTimersByTime(299);
    expect(count).toBe(1);
    vi.advanceTimersByTime(1);
    expect(count).toBe(2);
    paced.request();
    paced.cancel();
    vi.advanceTimersByTime(10_000);
    expect(count).toBe(2);
  });
});
