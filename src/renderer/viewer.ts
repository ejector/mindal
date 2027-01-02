// The rules of a viewer over a session's terminal (`mindal view open`, `mindal view diff`): what its
// strip names, whether it offers Open in Browser, how its frame is sandboxed and what a change of
// the session's viewer does to the frame. No DOM here (unit-tested); `viewer-view.ts` draws it.
import type { Viewer } from '../core/types';

/**
 * The strip's name: a file's base name (POSIX or Windows separators) with the line it was opened
 * at (`main.ts:42`), a diff's title, or the URL. Never the frame's own URL, whose host is the
 * viewer's secret token.
 */
export function viewerLabel(viewer: Viewer): string {
  if (viewer.kind === 'url' || viewer.kind === 'diff') return viewer.target;
  const parts = viewer.target.split(/[\\/]/).filter((part) => part !== '');
  const name = parts[parts.length - 1] ?? viewer.target;
  return viewer.line === null ? name : `${name}:${viewer.line}`;
}

/** The tooltip of the strip's name: the whole target, and what a click on it does (`loadsAgain`). */
export function viewerTooltip(viewer: Viewer): string {
  if (viewer.kind === 'url' || viewer.kind === 'diff') return viewer.target;
  if (viewer.kind !== 'text') return `${viewer.target}\nShow this file again`;
  return viewer.line === null ? viewer.target : `${viewer.target}\nGo to line ${viewer.line} again`;
}

/** Whether the strip offers Open in Browser: HTML files and URLs (a browser shows markdown as text). */
export function opensInBrowser(viewer: Viewer): boolean {
  return viewer.kind === 'html' || viewer.kind === 'url';
}

/** Whether the page is Mindal's own: it follows what it shows by itself and has a search field. */
export function isOwnPage(viewer: Viewer): boolean {
  return viewer.kind === 'text' || viewer.kind === 'diff';
}

/**
 * The frame's `sandbox` attribute. A file page gets an opaque origin of its own (no
 * `allow-same-origin`), popups only to hand them to main, and scripts only with `--js`. The text
 * page (`text`) and the diff page (`diff`) are Mindal's own: their scripts run, and they open
 * nothing. A URL page
 * keeps its server's origin and runs its scripts, as in a browser tab; that origin is never the
 * app page's (the core refuses it).
 */
export function frameSandbox(viewer: Viewer): string {
  if (viewer.kind === 'url') return 'allow-scripts allow-same-origin allow-forms allow-popups';
  if (isOwnPage(viewer)) return 'allow-scripts';
  return viewer.js ? 'allow-popups allow-scripts' : 'allow-popups';
}

/**
 * What a change of a session's viewer does to its frame: `open` (none before), `close` (none
 * after), `replace` (another target, kind or `--js`: a new frame, so its sandbox and the frame
 * rules in main start afresh), `reload` (the same page with a new revision: its file changed or it
 * was opened again; a diff, whatever its title), or `none`.
 */
export type ViewerChange = 'none' | 'open' | 'close' | 'replace' | 'reload';

export function viewerChange(before: Viewer | null, after: Viewer | null): ViewerChange {
  if (before === null) return after === null ? 'none' : 'open';
  if (after === null) return 'close';
  const same = before.kind === after.kind && (after.kind === 'diff' || (before.target === after.target && before.js === after.js));
  if (!same) return 'replace';
  return before.revision === after.revision ? 'none' : 'reload';
}

/**
 * Whether a viewer's page is loaded again at a new revision, or by a click on the strip's name. A
 * text page follows its file itself, so it is loaded only to go to the viewer's line; without one
 * it stays where it is, unless its load failed. A diff page takes its new diffs itself.
 */
export function loadsAgain(viewer: Viewer, failed: boolean): boolean {
  return !isOwnPage(viewer) || viewer.line !== null || failed;
}

/**
 * The opened file's URL loaded again after a change while the frame shows another page (after a
 * link): `?r=<revision>` makes it a new URL. The scheme's handler ignores `r`; a text viewer, whose
 * page asks main by queries of its own (`textAnswer`), is never loaded by this URL.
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

/** A URL's origin and host, or null when it does not parse. */
function parts(url: string): { protocol: string; origin: string; host: string } | null {
  try {
    const parsed = new URL(url);
    return { protocol: parsed.protocol, origin: parsed.origin, host: parsed.host };
  } catch {
    return null;
  }
}

/**
 * Whether a failed load (main's `did-fail-load` message) belongs to the page the viewer loads now:
 * a URL viewer's when the failed URL has its target's origin; a file viewer's when the failed URL
 * has the token (the host) of the frame's `src`. A failure for an earlier target, still on its way
 * when the frame was replaced, is ignored.
 */
export function failureBelongs(viewer: Viewer, frameSrc: string | null, failedUrl: string): boolean {
  const failed = parts(failedUrl);
  if (failed === null) return false;
  if (viewer.kind === 'url') {
    const target = parts(viewer.target);
    return target !== null && target.origin === failed.origin;
  }
  const shown = frameSrc === null ? null : parts(frameSrc);
  return shown !== null && shown.host !== '' && shown.protocol === failed.protocol && shown.host === failed.host;
}
