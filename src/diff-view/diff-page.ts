// The script of the viewer's diff page: it runs in the viewer's sandboxed frame, in an origin and a
// process of its own, and asks the page's own URL for the diff. `@pierre/diffs` draws it, only the
// rows in view.
import { CodeView, registerCustomCSSVariableTheme } from '@pierre/diffs';
import { diffFiles } from './diff-files';

const THEME = 'mindal';
registerCustomCSSVariableTheme(THEME, {});

async function show(): Promise<void> {
  const response = await fetch('?diff', { cache: 'no-store' });
  if (!response.ok) return;
  const files = diffFiles(await response.text());
  // Shiki's JavaScript engine and jsdiff: the page's policy runs no WebAssembly, and the bundle has none.
  const view = new CodeView({ theme: THEME, preferredHighlighter: 'shiki-js', parseDiffOptions: { preferredDiffLib: 'jsdiff' }, stickyHeaders: true });
  view.setup(document.getElementById('diff')!);
  view.setItems(files.map(({ id, diff }) => ({ id, type: 'diff', fileDiff: diff })));
  view.render(true);
}

void show();
