// Markdown rendering for the viewer: CommonMark with tables and strikethrough, raw HTML as text,
// `diff` fences coloured, the page in the terminal theme's colours.
import { describe, expect, it } from 'vitest';
import { diffLineClass, diffLineClasses, markdownColors, renderMarkdown } from '../../src/core/markdown';
import { DARK_THEME, LIGHT_THEME, type TerminalTheme } from '../../src/core/terminal-theme';

describe('renderMarkdown', () => {
  it('makes a full document titled by the file name, the title escaped', () => {
    const html = renderMarkdown('# Plan\n\nText.\n', DARK_THEME, 'a<b>.md');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<title>a&lt;b&gt;.md</title>');
    expect(html).toContain('<h1>Plan</h1>');
    expect(html).toContain('<p>Text.</p>');
  });

  it('shows raw HTML as text', () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\nInline <img src=x onerror=alert(1)> here.\n', DARK_THEME, 'x.md');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('renders tables, strikethrough, code blocks and pictures', () => {
    const text = ['| a | b |', '| - | - |', '| 1 | 2 |', '', '~~old~~ new', '', '```ts', 'const x = 1 < 2;', '```', '', '![chart](chart.png)', ''].join('\n');
    const html = renderMarkdown(text, DARK_THEME, 'x.md');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>a</th>');
    expect(html).toContain('<td>2</td>');
    expect(html).toContain('<s>old</s>');
    expect(html).toContain('<pre><code class="language-ts">const x = 1 &lt; 2;\n</code></pre>');
    expect(html).toContain('<img src="chart.png" alt="chart" />');
  });

  it('does not turn bare URLs into links', () => {
    expect(renderMarkdown('see https://example.com\n', DARK_THEME, 'x.md')).not.toContain('<a ');
  });

  it('drops javascript: links', () => {
    expect(renderMarkdown('[x](javascript:alert(1))\n', DARK_THEME, 'x.md')).not.toContain('href="javascript:');
  });

  it('colours the lines of a diff fence by class', () => {
    const text = ['```diff', 'diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', ' same', '-old <b>', '+new', '```', ''].join('\n');
    const html = renderMarkdown(text, DARK_THEME, 'x.md');
    expect(html).toContain('<pre><code class="language-diff">');
    expect(html).toContain('<span class="diff-file">--- a/x</span>');
    expect(html).toContain('<span class="diff-file">+++ b/x</span>');
    expect(html).toContain('<span class="diff-hunk">@@ -1,2 +1,2 @@</span>');
    expect(html).toContain(' same\n');
    expect(html).toContain('<span class="diff-del">-old &lt;b&gt;</span>');
    expect(html).toContain('<span class="diff-add">+new</span>\n</code></pre>');
  });

  it('drops a byte order mark at the start', () => {
    expect(renderMarkdown('\uFEFF# Title\n', DARK_THEME, 'x.md')).toContain('<h1>Title</h1>');
  });

  it('leaves fences of other languages uncoloured', () => {
    expect(renderMarkdown('```\n+x\n```\n', DARK_THEME, 'x.md')).not.toContain('diff-add"');
  });

  it('draws the page in the theme colours with its colour scheme', () => {
    const dark = renderMarkdown('x', DARK_THEME, 'x.md');
    expect(dark).toContain('color-scheme: dark');
    expect(dark).toContain(`background: ${DARK_THEME.background}`);
    expect(dark).toContain(`color: ${DARK_THEME.foreground}`);
    const light = renderMarkdown('x', LIGHT_THEME, 'x.md');
    expect(light).toContain('color-scheme: light');
    expect(light).toContain(`background: ${LIGHT_THEME.background}`);
    // The diff colours come from the theme's palette.
    expect(light).toContain(`.diff-add { color: ${LIGHT_THEME.green}; }`);
    expect(light).toContain(`.diff-del { color: ${LIGHT_THEME.red}; }`);
  });

  it('takes a theme file colours and xterm.js defaults for the ones it leaves out', () => {
    const theme: TerminalTheme = { ...DARK_THEME, background: '#101010', brightGreen: '#00ff88' };
    const colors = markdownColors(theme);
    expect(colors.scheme).toBe('dark');
    expect(colors.added).toBe('#00ff88');
    expect(colors.removed).toBe('#ef2929'); // xterm.js's bright red
    expect(colors.link).toBe('#729fcf'); // xterm.js's bright blue
  });
});

describe('diffLineClass', () => {
  it('names file headers, hunks, added and removed lines', () => {
    expect(diffLineClass('--- a/f')).toBe('diff-file');
    expect(diffLineClass('+++ b/f')).toBe('diff-file');
    expect(diffLineClass('diff --git a/f b/f')).toBe('diff-file');
    expect(diffLineClass('@@ -1 +1 @@')).toBe('diff-hunk');
    expect(diffLineClass('+x')).toBe('diff-add');
    expect(diffLineClass('-x')).toBe('diff-del');
    expect(diffLineClass('---')).toBe('diff-del');
    expect(diffLineClass(' x')).toBeNull();
    expect(diffLineClass('')).toBeNull();
  });
});

describe('diffLineClasses', () => {
  it('classes the lines inside a hunk by their first character only', () => {
    const lines = ['diff --git a/q.sql b/q.sql', '--- a/q.sql', '+++ b/q.sql', '@@ -1,3 +1,3 @@', ' select 1;', '--- old comment', '+++ new counter', ' end;'];
    expect(diffLineClasses(lines)).toEqual(['diff-file', 'diff-file', 'diff-file', 'diff-hunk', null, 'diff-del', 'diff-add', null]);
  });

  it('ends a hunk when its counts are used up, so the next file has headers again', () => {
    const lines = ['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-old', '+new', '--- a/y', '+++ b/y', '@@ -1,2 +1 @@', ' same', '', '\\ No newline at end of file', '--- a/z'];
    expect(diffLineClasses(lines)).toEqual(['diff-file', 'diff-file', 'diff-hunk', 'diff-del', 'diff-add', 'diff-file', 'diff-file', 'diff-hunk', null, null, null, 'diff-file']);
  });

  it('keeps a hunk without counts open until the next diff line', () => {
    const lines = ['@@ … @@', '--- x', '+y', 'diff --git a/z b/z', '--- a/z'];
    expect(diffLineClasses(lines)).toEqual(['diff-hunk', 'diff-del', 'diff-add', 'diff-file', 'diff-file']);
  });
});
