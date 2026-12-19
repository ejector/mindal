// Markdown files rendered for the viewer (`mindal view open <s> plan.md`): CommonMark with tables
// and strikethrough (markdown-it), raw HTML shown as text, `diff` fences coloured, the page drawn
// in the terminal theme's colours. The result is a full HTML document that the viewer's scheme
// serves (`viewer.ts`); its CSP runs no scripts. No Node APIs.
import MarkdownIt from 'markdown-it';
import { ansiColor, relativeLuminance, type TerminalTheme } from './terminal-theme';

const md = new MarkdownIt('commonmark', {
  html: false,
  linkify: false,
  highlight: (code, lang) => (isDiffLanguage(lang) ? highlightDiff(code) : ''),
}).enable(['table', 'strikethrough']);

function isDiffLanguage(lang: string): boolean {
  const name = lang.trim().toLowerCase();
  return name === 'diff' || name === 'patch';
}

/**
 * The class of a diff line outside a hunk: a file header (`diff …`, `--- …`, `+++ …`), a hunk
 * header, an added or a removed line, or none.
 */
export function diffLineClass(line: string): string | null {
  if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('diff ')) return 'diff-file';
  if (line.startsWith('@@')) return 'diff-hunk';
  if (line.startsWith('+')) return 'diff-add';
  if (line.startsWith('-')) return 'diff-del';
  return null;
}

/** A hunk header's line counts (`@@ -1,3 +1,4 @@`; a count left out is 1), or null when it has none. */
function hunkCounts(line: string): { old: number; new: number } | null {
  const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
  return m ? { old: m[1] === undefined ? 1 : Number(m[1]), new: m[2] === undefined ? 1 : Number(m[2]) } : null;
}

/**
 * The classes of a diff's lines. Inside a hunk a line is classed by its first character only, so
 * a removed `-- comment` (`--- comment`) or an added `++ x` is no file header; a hunk ends when
 * its header's line counts are used up, or at a `diff …` line when the header has no counts.
 */
export function diffLineClasses(lines: readonly string[]): (string | null)[] {
  let inHunk = false;
  let oldLeft = 0;
  let newLeft = 0;
  let counted = false;
  return lines.map((line) => {
    if (line.startsWith('@@')) {
      const counts = hunkCounts(line);
      counted = counts !== null;
      oldLeft = counts?.old ?? 0;
      newLeft = counts?.new ?? 0;
      inHunk = !counted || oldLeft + newLeft > 0;
      return 'diff-hunk';
    }
    if (!inHunk || line.startsWith('diff ')) {
      inHunk = false;
      return diffLineClass(line);
    }
    let cls: string | null = null;
    if (line.startsWith('+')) {
      cls = 'diff-add';
      newLeft--;
    } else if (line.startsWith('-')) {
      cls = 'diff-del';
      oldLeft--;
    } else if (!line.startsWith('\\')) {
      // Context (a blank line too: some tools drop its leading space); `\ No newline …` counts nothing.
      oldLeft--;
      newLeft--;
    }
    if (counted && oldLeft <= 0 && newLeft <= 0) inHunk = false;
    return cls;
  });
}

/** A `diff` fence's lines, escaped, each coloured line in a span of its class. */
function highlightDiff(code: string): string {
  const lines = code.split('\n');
  // The fence's text ends with a newline: keep it, without an empty span after it.
  const last = lines.pop();
  if (last !== undefined && last !== '') lines.push(last);
  const classes = diffLineClasses(lines);
  const out = lines.map((line, i) => {
    const text = md.utils.escapeHtml(line);
    const cls = classes[i];
    return cls ? `<span class="${cls}">${text}</span>` : text;
  });
  return out.join('\n') + (last === '' ? '\n' : '');
}

/** `#rrggbb` between `a` (part 0) and `b` (part 1). */
function mix(a: string, b: string, part: number): string {
  const ca = parseInt(a.slice(1), 16);
  const cb = parseInt(b.slice(1), 16);
  const channel = (shift: number): string => {
    const x = (ca >> shift) & 0xff;
    const y = (cb >> shift) & 0xff;
    return Math.round(x + (y - x) * part)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

/** Whether the theme's background is light (WCAG relative luminance above 0.5). */
export function isLightTheme(theme: TerminalTheme): boolean {
  return relativeLuminance(theme.background) > 0.5;
}

/** The page's colours from the terminal theme: the bright ANSI colours on a dark background. */
export function markdownColors(theme: TerminalTheme): {
  scheme: 'light' | 'dark';
  background: string;
  foreground: string;
  muted: string;
  border: string;
  codeBackground: string;
  link: string;
  added: string;
  removed: string;
  hunk: string;
} {
  const light = isLightTheme(theme);
  const { background, foreground } = theme;
  return {
    scheme: light ? 'light' : 'dark',
    background,
    foreground,
    muted: mix(foreground, background, 0.35),
    border: mix(background, foreground, 0.2),
    codeBackground: mix(background, foreground, 0.08),
    link: ansiColor(theme, light ? 'blue' : 'brightBlue'),
    added: ansiColor(theme, light ? 'green' : 'brightGreen'),
    removed: ansiColor(theme, light ? 'red' : 'brightRed'),
    hunk: ansiColor(theme, light ? 'cyan' : 'brightCyan'),
  };
}

/** `text` escaped for HTML text and attribute values. */
export function escapeHtml(text: string): string {
  return md.utils.escapeHtml(text);
}

function markdownCss(theme: TerminalTheme): string {
  const c = markdownColors(theme);
  return `
:root { color-scheme: ${c.scheme}; }
html { background: ${c.background}; color: ${c.foreground}; }
body { margin: 0; font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 24px 32px 48px; overflow-wrap: break-word; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.4em 0 0.6em; }
h1 { font-size: 1.9em; padding-bottom: 0.25em; border-bottom: 1px solid ${c.border}; }
h2 { font-size: 1.45em; padding-bottom: 0.2em; border-bottom: 1px solid ${c.border}; }
h3 { font-size: 1.2em; }
main > :first-child { margin-top: 0; }
a { color: ${c.link}; }
img { max-width: 100%; }
hr { border: 0; border-top: 1px solid ${c.border}; margin: 1.5em 0; }
blockquote { margin: 1em 0; padding: 0 1em; color: ${c.muted}; border-left: 3px solid ${c.border}; }
code, pre { font-family: ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace; font-size: 0.9em; }
code { background: ${c.codeBackground}; padding: 0.15em 0.35em; border-radius: 4px; }
pre { background: ${c.codeBackground}; padding: 12px 14px; border-radius: 6px; overflow: auto; line-height: 1.45; }
pre code { background: none; padding: 0; font-size: 1em; }
table { border-collapse: collapse; margin: 1em 0; display: block; overflow: auto; }
th, td { border: 1px solid ${c.border}; padding: 6px 12px; }
th { background: ${c.codeBackground}; }
.diff-add { color: ${c.added}; }
.diff-del { color: ${c.removed}; }
.diff-hunk { color: ${c.hunk}; }
.diff-file { font-weight: bold; }
`;
}

/**
 * A markdown file as a full HTML document in the theme's colours (`color-scheme` dark or light by
 * the background's luminance), with `title` (the file's name) as its title. Raw HTML in `text`
 * is shown as text; a byte order mark at its start is dropped.
 */
export function renderMarkdown(text: string, theme: TerminalTheme, title: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${markdownCss(theme)}</style>
</head>
<body>
<main>
${md.render(text.startsWith('\uFEFF') ? text.slice(1) : text)}</main>
</body>
</html>
`;
}
