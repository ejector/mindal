// What the viewer (`mindal view open <s> <file|url>`) shows: the kind of a target, by a file's
// extension or a URL's scheme. Kept apart from `viewer.ts` so that the CLI, which checks a target
// before it connects, does not bundle the markdown renderer. No Node APIs.
import type { ViewerKind } from './types';

/** The scheme of the viewer's file URLs: `mindal-view://<token>/<absolute path>` (`viewerFileUrl`). */
export const VIEWER_SCHEME = 'mindal-view';

/** What `mindal view open` shows, for messages. */
export const VIEWER_KINDS_TEXT = 'markdown files, HTML files, text files (code, logs) and http:// or https:// URLs';

/**
 * A target that starts with a scheme of two or more characters and `//`: a URL, never a path (a
 * drive path such as `C:\…`, `C:/…` or `C://…` has a one-letter "scheme").
 */
const URL_LIKE = /^[a-z][a-z0-9+.-]+:\/\//i;

/** Whether `target` is written as a URL (`<scheme>://…`), whatever its scheme. */
export function isUrlTarget(target: string): boolean {
  return URL_LIKE.test(target);
}

/** The extension of a path's last part, lower-case and without the dot (`''` when it has none). */
export function fileExtension(file: string): string {
  const name = file.split(/[/\\]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Whether a file's extension is a markdown file's (`md`, `markdown`). */
export function isMarkdownExtension(ext: string): boolean {
  return ext === 'md' || ext === 'markdown';
}

/**
 * What a target shows: `markdown` for `.md` / `.markdown` files, `html` for `.html` / `.htm` files
 * (extensions in any case), `url` for an absolute `http:` / `https:` URL; null for any other URL
 * (`viewerKindError`) and for any other file, whose content decides (`openedFileKind` of `viewer.ts`).
 */
export function viewerKind(target: string): ViewerKind | null {
  if (isUrlTarget(target)) {
    try {
      const url = new URL(target);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.host !== '' ? 'url' : null;
    } catch {
      return null;
    }
  }
  const ext = fileExtension(target);
  if (isMarkdownExtension(ext)) return 'markdown';
  if (ext === 'html' || ext === 'htm') return 'html';
  return null;
}

/** Why `target` cannot be shown, naming what can. */
export function viewerKindError(target: string, reason?: string): string {
  return `cannot show ${target}: ${reason ? `${reason}; ` : ''}the viewer shows ${VIEWER_KINDS_TEXT}`;
}
