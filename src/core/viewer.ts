// The viewer's content (`mindal view open <s> <file|url>`): which targets it shows, which local
// files a file page may load (its scope), and the response to each request of the viewer's scheme
// `mindal-view://<token>/<path>`, which main answers with `viewerResponse`. Plain Node (`fs`,
// `path`); never imports `electron`.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { escapeHtml, markdownColors, renderMarkdown } from './markdown';
import type { TerminalTheme } from './terminal-theme';
import type { ViewerKind } from './types';

/** The scheme of the viewer's file URLs: `mindal-view://<token>/<path relative to the scope>`. */
export const VIEWER_SCHEME = 'mindal-view';

/** What the viewer shows, for messages. */
export const VIEWER_KINDS_TEXT = 'markdown files (.md, .markdown), HTML files (.html, .htm) and http:// or https:// URLs';

/** A target that starts with a scheme and `//`: a URL, never a path (`C:\…` has no `//`). */
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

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

/**
 * What a target shows: `markdown` for `.md` / `.markdown` files, `html` for `.html` / `.htm` files
 * (extensions in any case), `url` for an absolute `http:` / `https:` URL; null for anything else
 * (`viewerKindError` says why).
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
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'html' || ext === 'htm') return 'html';
  return null;
}

/** Why `target` cannot be shown, naming the kinds that can. */
export function viewerKindError(target: string): string {
  return `cannot show ${target}: the viewer shows ${VIEWER_KINDS_TEXT}`;
}

export type ViewerPlatform = NodeJS.Platform;

function pathOf(platform: ViewerPlatform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** A path normalized for comparing: no trailing separator (but a root's), lower-case on Windows. */
function comparable(p: path.PlatformPath, file: string, platform: ViewerPlatform): string {
  let n = p.normalize(file);
  const root = p.parse(n).root;
  while (n.length > root.length && (n.endsWith(p.sep) || n.endsWith('/'))) n = n.slice(0, -1);
  return platform === 'win32' ? n.toLowerCase() : n;
}

function samePath(p: path.PlatformPath, a: string, b: string, platform: ViewerPlatform): boolean {
  return comparable(p, a, platform) === comparable(p, b, platform);
}

/** Whether `target` is `base` or inside it (both absolute, of the same platform). */
function isInside(p: path.PlatformPath, base: string, target: string): boolean {
  const rel = p.relative(base, target);
  if (rel === '') return true;
  return rel.split(p.sep)[0] !== '..' && !p.isAbsolute(rel);
}

/**
 * The folder whose files a file page may load: the file's own folder (`file` is absolute), or
 * null (only the file itself) when that folder is the file system's root, a drive's root or
 * `home`. On Windows paths compare case-insensitively.
 */
export function viewerScope(file: string, home: string | null, platform: ViewerPlatform = process.platform): string | null {
  const p = pathOf(platform);
  const dir = p.dirname(p.normalize(file));
  if (p.parse(dir).root === dir) return null;
  if (home && samePath(p, dir, home, platform)) return null;
  return dir;
}

export type ScopedPath = { path: string } | { outside: true } | { missing: true };

export interface ScopeOptions {
  platform?: ViewerPlatform;
  /** Resolves symbolic links (`fs.promises.realpath` by default; tests of Windows paths pass their own). */
  realpath?: (file: string) => Promise<string>;
}

/**
 * The file a request path (`/sub/a%20b.png`, URL-encoded, relative to the scope) names, if the
 * viewer may serve it: joined under the scope, symbolic links resolved, and still the scope or
 * below it (the scope's own links resolved too). With a null scope only the opened `file` itself.
 * `{outside}` for anything out of scope, `{missing}` for a file that does not exist.
 */
export async function scopedPath(scope: string | null, file: string, requestPath: string, options: ScopeOptions = {}): Promise<ScopedPath> {
  const platform = options.platform ?? process.platform;
  const realpath = options.realpath ?? ((f: string) => fsp.realpath(f));
  const p = pathOf(platform);
  const base = scope ?? p.dirname(p.normalize(file));
  let segments: string[];
  try {
    segments = requestPath
      .split('/')
      .filter((s) => s !== '')
      .map((s) => decodeURIComponent(s));
  } catch {
    return { missing: true };
  }
  if (segments.some((s) => s.includes('\0'))) return { missing: true };
  const joined = p.join(base, ...segments);
  if (!isInside(p, base, joined)) return { outside: true };
  if (scope === null && !samePath(p, joined, file, platform)) return { outside: true };
  let real: string;
  try {
    real = await realpath(joined);
  } catch {
    return { missing: true };
  }
  if (scope === null) return { path: real };
  let realScope: string;
  try {
    realScope = await realpath(scope);
  } catch {
    return { missing: true };
  }
  return isInside(p, realScope, real) ? { path: real } : { outside: true };
}

/** A viewer's file URL: `mindal-view://<token>/<file relative to the scope>` (each part URL-encoded). */
export function viewerFileUrl(token: string, scope: string | null, file: string, platform: ViewerPlatform = process.platform): string {
  const p = pathOf(platform);
  const rel = scope === null ? p.basename(file) : p.relative(scope, file);
  const parts = rel.split(platform === 'win32' ? /[\\/]/ : '/').map((s) => encodeURIComponent(s));
  return `${VIEWER_SCHEME}://${token}/${parts.join('/')}`;
}

/** The token of a viewer URL (its host), or null for anything else. */
export function viewerUrlToken(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === `${VIEWER_SCHEME}:` && parsed.hostname !== '' ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/** An open viewer as the scheme serves it: its token, opened file, scope and whether scripts run. */
export interface ViewerEntry {
  token: string;
  /** The opened file's absolute path. */
  file: string;
  /** The folder it may load files from (`viewerScope`), or null for only the file itself. */
  scope: string | null;
  js: boolean;
}

export interface ViewerResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** Content types of the files a page loads or links, by extension. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
};

/** Extensions of text files shown as plain text even when their bytes are not valid UTF-8. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt', 'text', 'log', 'diff', 'patch', 'csv', 'tsv', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
  'jsonl', 'ndjson', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'py', 'rb', 'pl', 'php', 'ts', 'tsx',
  'jsx', 'mts', 'cts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'java', 'kt', 'go', 'rs', 'swift', 'm', 'sql',
  'lua', 'r', 'scala', 'vue', 'svelte', 'rst', 'adoc', 'tex',
]);

/** The content type of a served file, by extension or content; null when it cannot be shown. */
export function viewerContentType(file: string, bytes: Uint8Array): string | null {
  const ext = fileExtension(file);
  const known = CONTENT_TYPES[ext];
  if (known) return known;
  if (TEXT_EXTENSIONS.has(ext) || looksLikeText(bytes)) return 'text/plain; charset=utf-8';
  return null;
}

/** Whether bytes are UTF-8 text: valid UTF-8 without NUL characters. */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The Content-Security-Policy of a served file. Without `js` no script runs (an HTML page, an SVG
 * or a page reached by a link alike); with `js` scripts load from the viewer's scheme, inline,
 * `blob:` and the web. Everything else may load from the viewer's scheme, `data:`, `blob:` and the
 * web. `sandbox` keeps each page in an origin of its own even outside the viewer's frame.
 */
export function viewerCsp(js: boolean): string {
  const sources = `${VIEWER_SCHEME}: data: blob: http: https:`;
  return [
    `default-src ${sources}`,
    `style-src ${sources} 'unsafe-inline'`,
    js ? `script-src ${VIEWER_SCHEME}: blob: http: https: 'unsafe-inline' 'unsafe-eval'` : `script-src 'none'`,
    `object-src 'none'`,
    js ? 'sandbox allow-popups allow-scripts' : 'sandbox allow-popups',
  ].join('; ');
}

/** The CSP of Mindal's own helper pages: their inline style only. */
const HELPER_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function response(status: number, contentType: string, csp: string, body: Buffer): ViewerResponse {
  return {
    status,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
    },
    body,
  };
}

/** A short page of Mindal's own in the theme's colours: a heading and a line. */
export function helperPage(theme: TerminalTheme, title: string, message: string): string {
  const c = markdownColors(theme);
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: ${c.scheme}; }
html { background: ${c.background}; color: ${c.foreground}; }
body { margin: 0; padding: 32px; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
h1 { font-size: 18px; margin: 0 0 8px; }
p { margin: 0; color: ${c.muted}; overflow-wrap: anywhere; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
</body>
</html>
`;
}

function helper(status: number, theme: TerminalTheme, title: string, message: string): ViewerResponse {
  return response(status, 'text/html; charset=utf-8', HELPER_CSP, Buffer.from(helperPage(theme, title, message)));
}

/** The request's path for messages: decoded where it can be. */
function shownPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/**
 * The response to one request of the viewer's scheme. `entry` is the open viewer whose token is
 * the URL's host, or undefined (an unknown or closed viewer: 404). A path outside the viewer's
 * scope answers 403 with an "outside the viewer's folder" page, a missing file 404 with a "file
 * not found" page; a markdown file is rendered in the theme's colours, other files are served by
 * their type (text without a known type as plain text), anything else answers 415 with a "cannot
 * be shown here" page. Every response has `Cache-Control: no-store`, `Access-Control-Allow-Origin:
 * *`, `Referrer-Policy: no-referrer` and a CSP (`viewerCsp`).
 */
export async function viewerResponse(entry: ViewerEntry | undefined, url: string, theme: TerminalTheme, options: ScopeOptions = {}): Promise<ViewerResponse> {
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!entry || !parsed || parsed.protocol !== `${VIEWER_SCHEME}:` || parsed.hostname !== entry.token) {
    return helper(404, theme, 'Not shown', 'This page is no longer shown in the viewer.');
  }
  const where = shownPath(parsed.pathname);
  const found = await scopedPath(entry.scope, entry.file, parsed.pathname, options);
  if ('outside' in found) {
    return helper(403, theme, "Outside the viewer's folder", `${where} is outside the folder of the shown file: the viewer shows only that folder and the folders inside it.`);
  }
  if ('missing' in found) return helper(404, theme, 'File not found', `${where} does not exist.`);
  let bytes: Buffer;
  try {
    const stat = await fsp.stat(found.path);
    if (!stat.isFile()) return helper(415, theme, 'Cannot be shown here', `${where} is not a file.`);
    bytes = await fsp.readFile(found.path);
  } catch {
    return helper(404, theme, 'File not found', `${where} does not exist.`);
  }
  const csp = viewerCsp(entry.js);
  const ext = fileExtension(found.path);
  if (ext === 'md' || ext === 'markdown') {
    const title = pathOf(options.platform ?? process.platform).basename(found.path);
    return response(200, 'text/html; charset=utf-8', csp, Buffer.from(renderMarkdown(bytes.toString('utf8'), theme, title)));
  }
  const type = viewerContentType(found.path, bytes);
  if (type === null) return helper(415, theme, 'Cannot be shown here', `${where} is neither a page, a picture nor text.`);
  return response(200, type, csp, bytes);
}
