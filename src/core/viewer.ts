// The viewer's content (`mindal view open <s> <file|url>`, `view.diff`): which local files a file
// page may load (its scope), and the response to each request of the viewer's scheme
// `mindal-view://<token>/<path>`, which main answers with `viewerResponse`. The kind of a target
// is `viewer-target.ts`'s, the text page `viewer-text.ts`'s, the diff page `src/diff-view/`'s.
// Plain Node (`fs`, `path`); never imports `electron`.
import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { diffAnswer } from '../diff-view/page';
import type { TextLook } from '../viewer-page/page-data';
import { escapeHtml, markdownColors, renderMarkdown } from './markdown';
import { DEFAULT_TERMINAL_FONT_FAMILY, TERMINAL_FONT_SIZE } from './settings-table';
import type { TerminalTheme } from './terminal-theme';
import type { ViewerKind } from './types';
import { fileExtension, isMarkdownExtension, VIEWER_SCHEME, viewerKind } from './viewer-target';
import { readBytes, textAnswer, textLook } from './viewer-text';

export { VIEWER_SCHEME };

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

/** Whether `dir` is the file system's root or a drive's root. */
function isRootFolder(p: path.PlatformPath, dir: string, platform: ViewerPlatform): boolean {
  const n = comparable(p, dir, platform);
  return p.parse(n).root === n;
}

/**
 * The folder whose files a file page may load: the file's own folder (`file` is absolute), or
 * null (only the file itself) when that folder is the file system's root, a drive's root or
 * `home`. On Windows paths compare case-insensitively. The paths are compared as given:
 * `scopedPath` applies the same rule again to the folder's resolved path at every request.
 */
export function viewerScope(file: string, home: string | null, platform: ViewerPlatform = process.platform): string | null {
  const p = pathOf(platform);
  const dir = p.dirname(p.normalize(file));
  if (isRootFolder(p, dir, platform)) return null;
  if (home && samePath(p, dir, home, platform)) return null;
  return dir;
}

/** A requested path: the file to serve, or why none is served (outside the scope, missing). */
export type ScopedPath = { path: string } | { outside: true } | { missing: true };

export interface ScopeOptions {
  platform?: ViewerPlatform;
  /** Resolves symbolic links (`fs.promises.realpath` by default; tests of Windows paths pass their own). */
  realpath?: (file: string) => Promise<string>;
  /** The home folder: a scope that resolves to it serves only the opened file (as a root does). */
  home?: string | null;
}

/**
 * Whether a scope's resolved folder is one a page may never load from as a whole: the file
 * system's root, a drive's root, or the home folder (as given or resolved).
 */
async function isWholeFolder(realScope: string, options: ScopeOptions, platform: ViewerPlatform, realpath: (file: string) => Promise<string>): Promise<boolean> {
  const p = pathOf(platform);
  if (isRootFolder(p, realScope, platform)) return true;
  const home = options.home;
  if (!home) return false;
  if (samePath(p, realScope, home, platform)) return true;
  const realHome = await realpath(home).catch(() => home);
  return samePath(p, realScope, realHome, platform);
}

/** Whether a URL path segment is a Windows drive (`C:`). */
function isDriveSegment(segment: string): boolean {
  return /^[A-Za-z]:$/.test(segment);
}

/**
 * The absolute file a request path names: the path of a viewer URL is the file's absolute path,
 * each part URL-encoded (`/home/u/a%20b.png`; on Windows `/C:/Users/u/a.png`, a UNC path
 * `\\server\share\a.png` as `/UNC/server/share/a.png`). `{missing}` for a path that does not
 * decode, `{outside}` for a Windows path with no drive or UNC root (it names no file).
 */
export function requestedFile(requestPath: string, platform: ViewerPlatform = process.platform): ScopedPath {
  const p = pathOf(platform);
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
  if (platform !== 'win32') return { path: p.join('/', ...segments) };
  const [first, ...rest] = segments;
  if (first !== undefined && isDriveSegment(first)) return { path: p.join(`${first}\\`, ...rest) };
  const [server, share, ...below] = rest;
  if (first === 'UNC' && server && share && !/[\\/]/.test(server + share)) return { path: p.join(`\\\\${server}\\${share}\\`, ...below) };
  return { outside: true };
}

/**
 * The file a request path (the absolute path, URL-encoded: `requestedFile`) names, if the viewer
 * may serve it: the scope or below it, symbolic links resolved, and still the scope or below it
 * (the scope's own links resolved too). The opened `file` itself is always served (its resolved
 * path), even when it is a symbolic link to a file out of the scope. With a null scope only that
 * file; the same when the scope resolves to the file system's root, a drive's root or the home
 * folder (`options.home`), as a scope written through a symbolic link may. `{outside}` for
 * anything out of scope, `{missing}` for a file that does not exist.
 */
export async function scopedPath(scope: string | null, file: string, requestPath: string, options: ScopeOptions = {}): Promise<ScopedPath> {
  const platform = options.platform ?? process.platform;
  const realpath = options.realpath ?? ((f: string) => fsp.realpath(f));
  const p = pathOf(platform);
  const requested = requestedFile(requestPath, platform);
  if (!('path' in requested)) return requested;
  const joined = requested.path;
  // The opened file itself is always served, even as a symbolic link to a file out of its folder.
  if (samePath(p, joined, file, platform)) {
    try {
      return { path: await realpath(joined) };
    } catch {
      return { missing: true };
    }
  }
  if (scope === null || !isInside(p, scope, joined)) return { outside: true };
  let realScope: string | null;
  try {
    realScope = await realpath(scope);
  } catch {
    return { missing: true };
  }
  if (await isWholeFolder(realScope, options, platform, realpath)) realScope = null;
  if (realScope === null) return { outside: true };
  let real: string;
  try {
    real = await realpath(joined);
  } catch {
    return { missing: true };
  }
  return isInside(p, realScope, real) ? { path: real } : { outside: true };
}

/**
 * A viewer's file URL: `mindal-view://<token>/<the file's absolute path>`, each part URL-encoded
 * (`requestedFile` reads it back). The whole path, not one relative to the scope: a page's `../`
 * link then names the real file it points at, inside the scope or not.
 */
export function viewerFileUrl(token: string, file: string, platform: ViewerPlatform = process.platform): string {
  const p = pathOf(platform);
  const normalized = p.normalize(file);
  let parts: string[];
  if (platform === 'win32') {
    const root = p.parse(normalized).root;
    const rootParts = root.split(/[\\/]/).filter((s) => s !== '');
    const below = normalized.slice(root.length).split(/[\\/]/).filter((s) => s !== '');
    const head = rootParts.length === 1 && isDriveSegment(rootParts[0]!) ? [rootParts[0]!] : ['UNC', ...rootParts.map((s) => encodeURIComponent(s))];
    parts = [...head, ...below.map((s) => encodeURIComponent(s))];
  } else {
    parts = normalized
      .split('/')
      .filter((s) => s !== '')
      .map((s) => encodeURIComponent(s));
  }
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

/** A viewer URL's path with each part decoded (a part that does not decode is kept as it is). */
function decodedPath(pathname: string): string {
  return pathname
    .split('/')
    .filter((s) => s !== '')
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join('/');
}

/**
 * Whether two viewer URLs name the same page: the same token and the same file, their paths
 * compared decoded (however each was percent-encoded), query and fragment ignored (the window's
 * `?r=<revision>`). False for anything that is not a viewer URL.
 */
export function sameViewerPage(a: string, b: string): boolean {
  let x: URL;
  let y: URL;
  try {
    x = new URL(a);
    y = new URL(b);
  } catch {
    return false;
  }
  if (x.protocol !== `${VIEWER_SCHEME}:` || y.protocol !== `${VIEWER_SCHEME}:`) return false;
  if (x.hostname === '' || x.hostname !== y.hostname) return false;
  return decodedPath(x.pathname) === decodedPath(y.pathname);
}

/** The kinds of viewers that show a file. */
type FileViewerKind = Exclude<ViewerKind, 'url' | 'diff'>;

/** An open file viewer as the scheme serves it: its token, kind, opened file, scope and whether scripts run. */
export interface FileViewerEntry {
  token: string;
  kind: FileViewerKind;
  /** The opened file's absolute path. */
  file: string;
  /** The folder it may load files from (`viewerScope`), or null for only the file itself (always for `text`). */
  scope: string | null;
  js: boolean;
}

/** An open diff viewer as the scheme serves it. The diff's text is held here alone. */
export interface DiffViewerEntry {
  token: string;
  kind: 'diff';
  title: string;
  diff: string;
  revision: number;
}

export type ViewerEntry = FileViewerEntry | DiffViewerEntry;

/** The path of a diff viewer's page, the only one served for it. */
const DIFF_PATH = '/diff';

/** The URL an open viewer's frame loads. */
export function viewerEntryUrl(entry: ViewerEntry): string {
  return entry.kind === 'diff' ? `${VIEWER_SCHEME}://${entry.token}${DIFF_PATH}` : viewerFileUrl(entry.token, entry.file);
}

export interface ViewerResponse {
  status: number;
  headers: Record<string, string>;
  /**
   * The bytes of what Mindal makes (a helper page, rendered markdown, an empty file, the text and
   * the diff page) and of what those two pages ask for (`textAnswer`, `diffAnswer`), or a
   * stream of the served file's bytes (main hands it on as the response's body).
   */
  body: Buffer | Readable;
}

/** A request's options: the scope's, its `Range` header, and what a `text` or `diff` viewer's page starts with. */
export interface ViewerRequestOptions extends ScopeOptions {
  range?: string | null;
  /** The position a `text` viewer is opened at; none by default. */
  position?: { line: number | null; column: number | null };
  /** The terminal's font; the default one without it. */
  font?: { family: string; size: number };
}

/** The largest markdown file the viewer renders (rendering reads it whole into main's memory). */
export const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;

/** How many bytes from a file's start decide its type when its extension does not. */
const SNIFF_BYTES = 4096;

/** How many bytes from an HTML file's start may declare its encoding (the HTML spec's prescan). */
const CHARSET_PRESCAN_BYTES = 1024;

/** Content types of the files a page loads or links, by extension (HTML and CSS: `withCharset`). */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html',
  htm: 'text/html',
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
  css: 'text/css',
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

/** Whether bytes start with UTF-16's byte order mark. */
function hasUtf16Bom(bytes: Uint8Array): boolean {
  return (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe);
}

/** Whether bytes start with a byte order mark (UTF-8, UTF-16), which decides their encoding. */
function hasBom(bytes: Uint8Array): boolean {
  return (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) || hasUtf16Bom(bytes);
}

/** Whether a file names its own encoding: a BOM, an HTML `<meta … charset…>`, a CSS `@charset`. */
function declaresCharset(ext: string, head: Uint8Array): boolean {
  if (hasBom(head)) return true;
  const text = Buffer.from(head.subarray(0, CHARSET_PRESCAN_BYTES)).toString('latin1');
  return ext === 'css' ? text.startsWith('@charset "') : /<meta\b[^>]*charset/i.test(text);
}

/**
 * HTML and CSS are served as UTF-8 unless the file names its own encoding (`head`: its first
 * bytes), which then decides, as when a browser opens the file.
 */
function withCharset(type: string, ext: string, head: Uint8Array): string {
  if (type !== 'text/html' && type !== 'text/css') return type;
  return declaresCharset(ext, head) ? type : `${type}; charset=utf-8`;
}

/**
 * The content type of a served file, by the extension of `file` (the name the page asked for) or
 * by its content (`head`: its first bytes; `complete`: whether they are all of it); null when it
 * cannot be shown.
 */
export function viewerContentType(file: string, head: Uint8Array, complete = true): string | null {
  const ext = fileExtension(file);
  const known = CONTENT_TYPES[ext];
  if (known) return withCharset(known, ext, head);
  if (TEXT_EXTENSIONS.has(ext) || looksLikeText(head, complete)) return 'text/plain; charset=utf-8';
  return null;
}

/**
 * Whether bytes are UTF-8 text: valid UTF-8 without NUL characters. With `complete` false they
 * are a file's first bytes, and a character cut at their end still counts.
 */
export function looksLikeText(bytes: Uint8Array, complete = true): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: !complete });
    return true;
  } catch {
    return false;
  }
}

/**
 * The bytes a `Range` header asks for (`bytes=<start>-<end>`, `bytes=<start>-`, `bytes=-<suffix>`)
 * of a file of `size` bytes; `'unsatisfiable'` when they lie past its end; null for no header, a
 * malformed one, another unit or several ranges (the whole file is served).
 */
export function byteRange(header: string | null | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1) };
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

function response(status: number, contentType: string, csp: string, body: Buffer | Readable, extra: Record<string, string> = {}): ViewerResponse {
  return {
    status,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
      ...extra,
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

/** The request's file for messages: its absolute path (`requestedFile`), else its decoded URL path. */
function shownPath(pathname: string, platform: ViewerPlatform): string {
  const requested = requestedFile(pathname, platform);
  if ('path' in requested) return requested.path;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** The last part of a path: the name of the file a page asked for. */
function requestedName(where: string, platform: ViewerPlatform): string {
  return (
    where
      .split(platform === 'win32' ? /[\\/]/ : '/')
      .filter((s) => s !== '')
      .pop() ?? ''
  );
}

/** A size in MB for messages, one decimal. */
function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Content types a frame draws as a picture or plays. */
const MEDIA_TYPE = /^(?:image|audio|video)\//;
/** Content types of text. */
const TEXT_TYPE = /^(?:text\/|application\/json\b)/;

/**
 * What the viewer opens a file as, for a click on its path and for `view.open`: `markdown` (up to
 * `MAX_MARKDOWN_BYTES`; larger, it is text), `html`, `file` (a picture, sound or video by its
 * name), `text` (a text file's name, UTF-8 without NUL characters at its start, or UTF-16's byte
 * order mark), any size. Null for what it cannot show: not a regular file, not readable, or
 * neither (a font, an unknown binary).
 */
export async function openedFileKind(file: string): Promise<FileViewerKind | null> {
  let handle: FileHandle | null = null;
  try {
    // Checked before it is opened: opening a FIFO waits for a writer.
    if (!(await fsp.stat(file)).isFile()) return null;
    handle = await fsp.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const known = viewerKind(file);
    if (known === 'html' || (known === 'markdown' && stat.size <= MAX_MARKDOWN_BYTES)) return known;
    const head = await readBytes(handle, 0, Math.min(stat.size, SNIFF_BYTES));
    const type = viewerContentType(file, head, head.length >= stat.size);
    if (type === null) return hasUtf16Bom(head) ? 'text' : null;
    if (MEDIA_TYPE.test(type)) return 'file';
    return TEXT_TYPE.test(type) ? 'text' : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The response to one request of the viewer's scheme. `entry` is the open viewer whose token is
 * the URL's host, or undefined (an unknown or closed viewer: 404). A path outside the viewer's
 * scope answers 403 with an "outside the viewer's folder" page, a missing file 404 with a "file
 * not found" page. The type comes from the name the page asked for (not from where a symbolic
 * link leads): a markdown file is rendered in the theme's colours (up to `MAX_MARKDOWN_BYTES`),
 * other files are streamed by their type (text without a known type as plain text, sniffed from
 * the first bytes), with `Accept-Ranges` and a 206 for a `Range` request (`options.range`); a file
 * that cannot be shown or a markdown file too large to render answers 415 with a "cannot be shown
 * here" page. Every response has `Cache-Control: no-store`, `Access-Control-Allow-Origin: *`,
 * `Referrer-Policy: no-referrer` and a CSP (`viewerCsp`). A `text` viewer serves its page and what
 * the page asks about the opened file (`textAnswer`), whatever its name, and nothing else; a `diff`
 * viewer its page and what that asks for (`diffAnswer`), 404 for any other path.
 */
export async function viewerResponse(entry: ViewerEntry | undefined, url: string, theme: TerminalTheme, options: ViewerRequestOptions = {}): Promise<ViewerResponse> {
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!entry || !parsed || parsed.protocol !== `${VIEWER_SCHEME}:` || parsed.hostname !== entry.token) {
    return helper(404, theme, 'Not shown', 'This page is no longer shown in the viewer.');
  }
  const look = (): TextLook => textLook(theme, options.font ?? { family: DEFAULT_TERMINAL_FONT_FAMILY, size: TERMINAL_FONT_SIZE.default });
  if (entry.kind === 'diff') {
    if (parsed.pathname !== DIFF_PATH) return helper(404, theme, 'Not shown', 'This viewer shows a diff, no files.');
    const { title, diff, revision } = entry;
    const origin = `${VIEWER_SCHEME}://${entry.token}`;
    const answer = diffAnswer({ origin, query: parsed.searchParams, title, diff, info: { revision, look: look() } });
    return response(answer.status, answer.type, answer.csp, answer.body);
  }
  const where = shownPath(parsed.pathname, options.platform ?? process.platform);
  const isText = entry.kind === 'text';
  const finding = scopedPath(isText ? null : entry.scope, entry.file, parsed.pathname, options);
  const outside = (): ViewerResponse =>
    helper(403, theme, "Outside the viewer's folder", `${where} is outside the folder of the shown file: the viewer shows only that folder and the folders inside it.`);
  if (isText) {
    const start = {
      name: requestedName(entry.file, options.platform ?? process.platform),
      line: options.position?.line ?? null,
      column: options.position?.column ?? null,
      look: look(),
    };
    // Asked before the path is resolved: a close or a newer request from now on stops a count.
    const file = finding.then((found) => ('path' in found ? found.path : null));
    const [found, answer] = await Promise.all([finding, textAnswer({ token: entry.token, file, query: parsed.searchParams, start })]);
    return 'outside' in found ? outside() : response(answer.status, answer.type, answer.csp, answer.body);
  }
  const found = await finding;
  if ('outside' in found) return outside();
  if ('missing' in found) return helper(404, theme, 'File not found', `${where} does not exist.`);
  const notAFile = (): ViewerResponse => helper(415, theme, 'Cannot be shown here', `${where} is not a file.`);
  let handle: FileHandle;
  try {
    // A folder or a pipe is never opened (opening a FIFO waits for a writer).
    if (!(await fsp.stat(found.path)).isFile()) return notAFile();
    handle = await fsp.open(found.path, 'r');
  } catch {
    return helper(404, theme, 'File not found', `${where} does not exist.`);
  }
  let streaming = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return notAFile();
    const csp = viewerCsp(entry.js);
    const name = requestedName(where, options.platform ?? process.platform);
    if (isMarkdownExtension(fileExtension(name))) {
      if (stat.size > MAX_MARKDOWN_BYTES) {
        return helper(415, theme, 'Cannot be shown here', `${where} is too large to render: ${megabytes(stat.size)}, the viewer renders markdown files up to ${megabytes(MAX_MARKDOWN_BYTES)}.`);
      }
      const text = (await readBytes(handle, 0, stat.size)).toString('utf8');
      return response(200, 'text/html; charset=utf-8', csp, Buffer.from(renderMarkdown(text, theme, name)));
    }
    const head = await readBytes(handle, 0, Math.min(stat.size, SNIFF_BYTES));
    const type = viewerContentType(name, head, head.length >= stat.size);
    if (type === null) return helper(415, theme, 'Cannot be shown here', `${where} is neither a page, a picture nor text.`);
    const range = byteRange(options.range, stat.size);
    if (range === 'unsatisfiable') {
      return response(416, type, csp, Buffer.alloc(0), { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${stat.size}`, 'Content-Length': '0' });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? stat.size - 1;
    const length = end - start + 1;
    const extra: Record<string, string> = { 'Accept-Ranges': 'bytes', 'Content-Length': String(length) };
    if (range) extra['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    if (length === 0) return response(200, type, csp, Buffer.alloc(0), extra);
    // The stream closes the file when it ends, fails or is destroyed.
    const body = handle.createReadStream({ start, end });
    streaming = true;
    return response(range ? 206 : 200, type, csp, body, extra);
  } finally {
    if (!streaming) await handle.close().catch(() => undefined);
  }
}
