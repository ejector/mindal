// The rules of a viewer over a session's terminal (`mindal view open`): what its strip names,
// whether it offers Open in Browser, how its frame is sandboxed and what a change of the session's
// viewer does to the frame. No DOM here (unit-tested); `viewer-view.ts` draws it.
import type { Viewer } from '../core/types';

/**
 * The strip's name: a file's base name (POSIX or Windows separators), or the URL. Never the
 * frame's own URL, whose host is the viewer's secret token.
 */
export function viewerLabel(viewer: Viewer): string {
  if (viewer.kind === 'url') return viewer.target;
  const parts = viewer.target.split(/[\\/]/).filter((part) => part !== '');
  return parts[parts.length - 1] ?? viewer.target;
}

/** Whether the strip offers Open in Browser: HTML files and URLs (a browser shows markdown as text). */
export function opensInBrowser(viewer: Viewer): boolean {
  return viewer.kind === 'html' || viewer.kind === 'url';
}

/**
 * The frame's `sandbox` attribute. A file page gets an opaque origin of its own (no
 * `allow-same-origin`), popups only to hand them to main, and scripts only with `--js`. A URL page
 * keeps its server's origin and runs its scripts, as in a browser tab; that origin is never the
 * app page's (the core refuses it).
 */
export function frameSandbox(viewer: Viewer): string {
  if (viewer.kind === 'url') return 'allow-scripts allow-same-origin allow-forms allow-popups';
  return viewer.js ? 'allow-popups allow-scripts' : 'allow-popups';
}

/**
 * What a change of a session's viewer does to its frame: `open` (none before), `close` (none
 * after), `replace` (another target, kind or `--js`: a new frame, so its sandbox and the frame
 * rules in main start afresh), `reload` (the same page with a new revision: its file changed or it
 * was opened again), or `none`.
 */
export type ViewerChange = 'none' | 'open' | 'close' | 'replace' | 'reload';

export function viewerChange(before: Viewer | null, after: Viewer | null): ViewerChange {
  if (before === null) return after === null ? 'none' : 'open';
  if (after === null) return 'close';
  if (before.kind !== after.kind || before.target !== after.target || before.js !== after.js) return 'replace';
  return before.revision === after.revision ? 'none' : 'reload';
}

/**
 * The opened file's URL loaded again after a change while the frame shows another page (after a
 * link): `?r=<revision>` makes it a new URL (the scheme's handler ignores the query).
 */
export function revisionUrl(url: string, revision: number): string {
  const parsed = new URL(url);
  parsed.search = `?r=${revision}`;
  parsed.hash = '';
  return parsed.href;
}

/** What the error panel says when a viewer's page could not be loaded. */
export function failureText(failure: { url: string; error: string }): { title: string; detail: string } {
  return { title: `Could not show ${failure.url}`, detail: failure.error === '' ? 'The page did not load.' : failure.error };
}
