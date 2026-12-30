// The text page: what the viewer's scheme serves for a viewer of the kind `text`. The page is
// Mindal's own; its script (`src/viewer-page/`) reads the opened file from the page's own URL:
// `?info`, `?from=<byte>&to=<byte>`, `?lineAt=<byte>`, `?offsetOf=<line>`. `viewer.ts` decides
// which file a request may name and makes the response. Plain Node; never imports `electron`.
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { TextLook, TextPageStart } from '../viewer-page/page-data';
import type { FileInfo, TextEncodingName } from '../viewer-page/text-file';
import pageScript from '../viewer-page/text-page.ts?page-script';
import { escapeHtml, markdownColors } from './markdown';
import { ansiColor, isLightTheme, type AnsiColorKey, type TerminalTheme } from './terminal-theme';
import { VIEWER_SCHEME } from './viewer-target';

/** The most bytes one `?from&to` request may ask for: they are held in main's memory at once. */
export const MAX_RANGE_BYTES = 8 * 1024 * 1024;

/** How much of a file is read and counted at a time, so that main never stops for longer. */
const COUNT_PIECE_BYTES = 1024 * 1024;

/** The ANSI colours of highlighted text: the normal one on a light background, the bright one on a dark one. */
const HIGHLIGHT_ANSI = {
  red: ['red', 'brightRed'],
  green: ['green', 'brightGreen'],
  yellow: ['yellow', 'brightYellow'],
  blue: ['blue', 'brightBlue'],
  magenta: ['magenta', 'brightMagenta'],
  cyan: ['cyan', 'brightCyan'],
} as const satisfies Record<string, readonly [light: AnsiColorKey, dark: AnsiColorKey]>;

/**
 * The colour of each highlight.js class (without its `hljs-`); `title.class_` is text with both
 * classes, which wins over `title`. The rest keeps the text's colour.
 */
const HIGHLIGHT_CLASSES: ReadonlyArray<readonly [color: keyof typeof HIGHLIGHT_ANSI | 'muted', classes: readonly string[]]> = [
  ['muted', ['comment', 'quote']],
  ['magenta', ['keyword', 'doctag', 'selector-tag', 'template-tag', 'variable.language_']],
  ['green', ['string', 'addition', 'code', 'link', 'selector-attr', 'selector-pseudo']],
  ['yellow', ['number', 'literal', 'symbol', 'bullet', 'variable.constant_', 'char.escape_']],
  ['blue', ['title', 'section', 'name', 'selector-id', 'selector-class']],
  ['cyan', ['type', 'built_in', 'attr', 'attribute', 'meta', 'title.class_']],
  ['red', ['deletion', 'regexp', 'template-variable']],
];

/** The page's look in the terminal's theme and font. */
export function textLook(theme: TerminalTheme, font: { family: string; size: number }): TextLook {
  const light = isLightTheme(theme);
  const { background, foreground, muted, border } = markdownColors(theme);
  const ansi = Object.entries(HIGHLIGHT_ANSI).map(([name, [normal, bright]]) => [name, ansiColor(theme, light ? normal : bright)]);
  return {
    scheme: light ? 'light' : 'dark',
    colors: { background, foreground, muted, border, selection: theme.selectionBackground, ...Object.fromEntries(ansi) },
    fontFamily: font.family,
    fontSize: font.size,
  };
}

/**
 * The text page's CSP: Mindal's script and style by the page's nonce, requests to the page's own
 * viewer (its token) alone, nothing else; an origin of its own.
 */
export function textPageCsp(token: string, nonce: string): string {
  return [
    `default-src 'none'`,
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    `connect-src ${VIEWER_SCHEME}://${token}`,
    `base-uri 'none'`,
    `form-action 'none'`,
    'sandbox allow-scripts',
  ].join('; ');
}

function pageCss(look: TextLook): string {
  const colors = Object.entries(look.colors).map(([name, value]) => `--${name}: ${value};`);
  const highlights = HIGHLIGHT_CLASSES.map(([color, classes]) => `${classes.map((name) => `.hljs-${name}`).join(', ')} { color: var(--${color}); }`);
  return `
:root { color-scheme: ${look.scheme}; ${colors.join(' ')} }
html { height: 100%; background: var(--background); color: var(--foreground); overflow-anchor: none; }
body { display: flex; flex-direction: column; min-height: 100%; margin: 0; font-family: monospace; font-variant-ligatures: none; tab-size: 8; }
.wrapped { scrollbar-gutter: stable; }
.text { flex: 1 0 auto; position: relative; }
.cells { position: absolute; top: 0; width: 100ch; visibility: hidden; }
.rows { position: relative; width: max-content; min-width: 100%; }
.row { display: flex; box-sizing: border-box; height: 1lh; min-width: 100%; background: var(--row); --row: var(--background); }
.row.far { position: absolute; left: 0; }
.row.marked { --row: color-mix(in srgb, var(--background), var(--foreground) 10%); }
.number { flex: none; position: sticky; left: 0; box-sizing: content-box; width: calc(var(--digits, 3) * 1ch); padding: 0 1.5ch 0 2ch; text-align: right; background: var(--row); user-select: none; cursor: default; }
.number::before { content: attr(data-number); color: color-mix(in srgb, var(--background), var(--muted) 70%); }
.marked .number { box-shadow: inset 3px 0 var(--yellow); }
.marked .number::before { color: var(--foreground); }
.code { flex: 1 0 auto; padding-right: 2ch; white-space: pre; cursor: text; }
.tab { display: inline-block; width: 0; overflow: hidden; vertical-align: top; }
.find { position: fixed; inset: 0 0 auto auto; display: flex; align-items: center; gap: 0.5ch; box-sizing: border-box; max-width: 100%; height: 2.4em; padding: 0 1ch; border: 1px solid var(--border); border-width: 0 0 1px 1px; background: var(--background); color: var(--muted); font-size: 0.85em; line-height: normal; white-space: nowrap; user-select: none; cursor: default; }
.find input { flex: 0 1000 auto; box-sizing: border-box; width: 26ch; min-width: 6ch; padding: 0.15em 0.7ch; border: 1px solid var(--border); border-radius: 3px; outline: none; background: none; color: var(--foreground); font: inherit; }
.find input:focus { border-color: var(--blue); }
.find .count { flex: 0 1 auto; min-width: 0; padding: 0 0.5ch; overflow: hidden; text-overflow: ellipsis; }
.find button { flex: none; width: 2.2em; height: 1.7em; padding: 0; border: 0; border-radius: 3px; background: none; color: var(--foreground); font: inherit; }
footer { position: fixed; inset: auto 0 0; display: flex; align-items: center; gap: min(2ch, 3vw); box-sizing: border-box; height: 2em; padding: 0 min(2ch, 3vw); border-top: 1px solid var(--border); background: var(--background); color: var(--muted); font-size: 0.85em; line-height: normal; white-space: nowrap; user-select: none; cursor: default; }
footer .says { flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
footer .wrap { margin-left: auto; }
footer button { flex: 0 1 auto; min-width: 0; overflow: hidden; padding: 0 1ch; border: 1px solid var(--border); border-radius: 3px; background: none; color: var(--foreground); font: inherit; }
footer button[aria-pressed="true"] { background: var(--foreground); color: var(--background); }
footer button:not([aria-pressed="true"]):hover, .find button:hover { background: color-mix(in srgb, var(--background), var(--foreground) 10%); }
.find[hidden], footer button[hidden] { display: none; }
::selection { background: var(--selection); }
::highlight(column) { background: var(--foreground); color: var(--background); }
::highlight(match) { background: color-mix(in srgb, var(--background), var(--yellow) 35%); }
::highlight(current) { background: var(--yellow); color: var(--background); }
${highlights.join('\n')}
.hljs-emphasis { font-style: italic; }
.hljs-strong, .hljs-section { font-weight: bold; }
`;
}

/**
 * The text page: the script and the style inline under `nonce`, `start` as JSON that no text in it
 * can end. It never holds the file's text.
 */
export function textPage(start: TextPageStart, nonce: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(start.name)}</title>
<style nonce="${nonce}">${pageCss(start.look)}</style>
</head>
<body>
<script type="application/json" id="start">${JSON.stringify(start).replaceAll('<', '\\u003c')}</script>
<script nonce="${nonce}">${pageScript}</script>
</body>
</html>
`;
}

/** One request to an open text viewer. */
export interface TextRequest {
  token: string;
  /**
   * The opened file, its links resolved; null when it is missing. Still being looked up, so that a
   * count takes its viewer's place when it is asked for, not once the file is found.
   */
  file: Promise<string | null>;
  query: URLSearchParams;
  start: TextPageStart;
}

/** An answer; `viewer.ts` adds the headers that every response of the scheme has. */
export interface TextAnswer {
  status: number;
  type: string;
  csp: string;
  body: Buffer;
}

function dataAnswer(status: number, type: string, body: Buffer): TextAnswer {
  return { status, type, csp: "default-src 'none'; sandbox", body };
}

function json(value: unknown): TextAnswer {
  return dataAnswer(200, 'application/json; charset=utf-8', Buffer.from(JSON.stringify(value)));
}

function refusal(status: number, text: string): TextAnswer {
  return dataAnswer(status, 'text/plain; charset=utf-8', Buffer.from(text));
}

/** A whole number from 0 in a query, or null. */
function wholeNumber(value: string | null): number | null {
  const number = value !== null && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * The answer to a request of an open text viewer: the page, or for the page's script `?info` (what
 * the file is now and the look; `null` when it is missing), `?from&to` (those bytes, fewer when the
 * file ends before `to`), `?lineAt` (the number of line breaks before a byte) and `?offsetOf` (where
 * a line starts). These three answer 404 for a missing file; the two that count, `null` when they
 * were stopped (`stopCounting`) or the file ends before the byte. The file is closed after each
 * request, so a program can rotate it on Windows.
 */
export async function textAnswer(request: TextRequest, countPieceBytes = COUNT_PIECE_BYTES): Promise<TextAnswer> {
  const { query, start, token } = request;
  if (query.has('info')) {
    const info = await withFile(request.file, fileInfo);
    return json(info && { ...info, look: start.look });
  }
  if (query.has('from') || query.has('to')) {
    const from = wholeNumber(query.get('from'));
    const to = wholeNumber(query.get('to'));
    if (from === null || to === null || to < from || to - from > MAX_RANGE_BYTES) return refusal(400, 'Not a range that is served.');
    const bytes = await withFile(request.file, async (handle, size) => readBytes(handle, from, Math.max(0, Math.min(to, size) - from)));
    return bytes ? dataAnswer(200, 'application/octet-stream', bytes) : fileMissing();
  }
  if (query.has('lineAt')) {
    const byte = wholeNumber(query.get('lineAt'));
    if (byte === null) return refusal(400, 'Not a byte.');
    return countAnswer(request, countPieceBytes, (scan, handle) => lineAt(scan, handle, byte));
  }
  if (query.has('offsetOf')) {
    const line = wholeNumber(query.get('offsetOf'));
    if (line === null || line === 0) return refusal(400, 'Not a line.');
    return countAnswer(request, countPieceBytes, (scan, handle, size) => offsetOf(scan, handle, line, size));
  }
  const nonce = randomBytes(16).toString('base64');
  return { status: 200, type: 'text/html; charset=utf-8', csp: textPageCsp(token, nonce), body: Buffer.from(textPage(start, nonce)) };
}

function fileMissing(): TextAnswer {
  return refusal(404, 'File not found.');
}

/** Works with the opened regular file and closes it; null when there is none or it cannot be opened. */
async function withFile<T>(found: Promise<string | null>, work: (handle: FileHandle, size: number) => Promise<T>): Promise<T | null> {
  const file = await found;
  if (file === null) return null;
  let handle: FileHandle;
  try {
    // Checked before it is opened: opening a FIFO waits for a writer.
    if (!(await fsp.stat(file)).isFile()) return null;
    handle = await fsp.open(file, 'r');
  } catch {
    return null;
  }
  try {
    return await work(handle, (await handle.stat()).size);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Up to `length` bytes of an open file from `start`, fewer when it ends before. */
export async function readBytes(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

async function fileInfo(handle: FileHandle): Promise<FileInfo> {
  // As bigints: an inode may be over 2^53 on Windows, and the time has its parts of a millisecond.
  const stat = await handle.stat({ bigint: true });
  return { size: Number(stat.size), mtimeMs: Number(stat.mtimeNs) / 1e6, ino: String(stat.ino), encoding: await encodingOf(handle) };
}

/** A file's encoding by its byte order mark. */
async function encodingOf(handle: FileHandle): Promise<TextEncodingName> {
  const [first, second] = await readBytes(handle, 0, 2);
  if (first === 0xff && second === 0xfe) return 'utf-16le';
  if (first === 0xfe && second === 0xff) return 'utf-16be';
  return 'utf-8';
}

/** The counting that goes on for each viewer, by its token: at most one, the last asked for. */
const counting = new Map<string, BreakScan>();

/** Stops the counting of lines for a viewer: it closed. */
export function stopCounting(token: string): void {
  counting.delete(token);
}

/** The answer that `count` finds with a scan of the file. The scan is made before anything is awaited. */
async function countAnswer(request: TextRequest, pieceBytes: number, count: (scan: BreakScan, handle: FileHandle, size: number) => Promise<unknown>): Promise<TextAnswer> {
  const scan = new BreakScan(request.token, pieceBytes);
  try {
    const counted = await withFile(request.file, async (handle, size) => ({ result: await count(scan, handle, size) }));
    return counted ? json(counted.result) : fileMissing();
  } finally {
    scan.end();
  }
}

/**
 * Looks for line breaks from a file's start, a piece at a time. It is its viewer's counting from
 * the moment it is made until `end`; a newer one of the same viewer, or `stopCounting`, stops it.
 */
class BreakScan {
  constructor(
    private readonly token: string,
    private readonly pieceBytes: number,
  ) {
    counting.set(token, this);
  }

  private get stopped(): boolean {
    return counting.get(this.token) !== this;
  }

  end(): void {
    if (!this.stopped) counting.delete(this.token);
  }

  /**
   * Calls `found` with the end of each line break before the byte `until`, until it returns true.
   * Tells whether that is done: false when it was stopped or the file ends before `until`.
   */
  async run(handle: FileHandle, until: number, found: (end: number) => boolean): Promise<boolean> {
    if (this.stopped) return false;
    const encoding = await encodingOf(handle);
    const unit = encoding === 'utf-8' ? 1 : 2;
    const low = encoding === 'utf-16be' ? 1 : 0;
    const piece = Math.max(unit, this.pieceBytes - (this.pieceBytes % unit));
    for (let from = 0; from < until; from += piece) {
      const length = Math.min(piece, until - from);
      const bytes = await readBytes(handle, from, length);
      if (this.stopped || bytes.length < length) return false;
      for (let at = 0; at + unit <= length; at += unit) {
        if (bytes[at + low] === 10 && (unit === 1 || bytes[at + 1 - low] === 0) && found(from + at + unit)) return true;
      }
    }
    return true;
  }
}

/** The number of line breaks before a byte; null when it is not known. */
async function lineAt(scan: BreakScan, handle: FileHandle, byte: number): Promise<number | null> {
  let lines = 0;
  const done = await scan.run(handle, byte, () => {
    lines++;
    return false;
  });
  return done ? lines : null;
}

/**
 * Where a line (from 1) starts; past the end of a file of `size` bytes, the last line and its
 * start: a line break at the file's end starts no line. Null when it is not known.
 */
async function offsetOf(scan: BreakScan, handle: FileHandle, line: number, size: number): Promise<{ line: number; offset: number } | null> {
  const place = { line: 1, offset: 0 };
  if (line === 1) return place;
  const done = await scan.run(handle, size, (end) => {
    if (end === size) return true;
    place.line++;
    place.offset = end;
    return place.line === line;
  });
  return done ? place : null;
}
