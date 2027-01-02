// The diff page as the viewer's scheme serves it: the document with its script and policy, and what
// the script asks its own URL for: `?info` (the revision and the look) and `?diff` (the text).
// Plain Node; the rest of this folder runs in the page.
import { randomBytes } from 'node:crypto';
import { CONTROLS_CSS } from '../viewer-page/controls-css';
import type { TextLook } from '../viewer-page/page-data';
import pageScript from './diff-page.ts?page-script';
import type { DiffInfo } from './page-data';

/** One request of an open diff page. */
export interface DiffRequest {
  /** The page's own origin (`<scheme>://<host>`), the only one its script may ask. */
  origin: string;
  query: URLSearchParams;
  title: string;
  diff: string;
  info: DiffInfo;
}

/** An answer; the scheme's handler adds the headers that all its responses have. */
export interface DiffAnswer {
  status: number;
  type: string;
  csp: string;
  body: Buffer;
}

/**
 * The page's policy: its script by the nonce, requests to its own origin, nothing else. Styles are
 * open, as the library inserts `<style>` elements without a nonce.
 */
export function diffPageCsp(origin: string, nonce: string): string {
  return [
    `default-src 'none'`,
    `script-src 'nonce-${nonce}'`,
    `style-src 'unsafe-inline'`,
    `connect-src ${origin}`,
    `base-uri 'none'`,
    `form-action 'none'`,
    'sandbox allow-scripts',
  ].join('; ');
}

/**
 * The library's colours from the terminal's. Its variables are inherited into its shadow roots, so
 * a new theme is a new value of the colours alone. The code's words have the text page's colours.
 */
const LIBRARY_CSS = `
--diffs-foreground: var(--foreground); --diffs-background: var(--background);
--diffs-ansi-green: var(--green); --diffs-ansi-red: var(--red); --diffs-ansi-blue: var(--blue);
--diffs-token-comment: var(--muted); --diffs-token-keyword: var(--magenta); --diffs-token-constant: var(--yellow);
--diffs-token-string: var(--green); --diffs-token-string-expression: var(--green); --diffs-token-inserted: var(--green);
--diffs-token-deleted: var(--red); --diffs-token-function: var(--blue); --diffs-token-link: var(--cyan);
--diffs-token-parameter: var(--foreground); --diffs-token-punctuation: var(--foreground);
--diffs-bg-search-match-override: color-mix(in srgb, var(--background), var(--yellow) 35%); --diffs-fg-search-match-override: var(--foreground);
--diffs-bg-search-match-current-override: var(--yellow); --diffs-fg-search-match-current-override: var(--background);
--diffs-bg-separator-override: color-mix(in srgb, var(--background), var(--blue) 14%); --diffs-tab-size: 8;
`;

function pageCss(look: TextLook): string {
  const colors = Object.entries(look.colors).map(([name, value]) => `--${name}: ${value};`);
  return `
:root { color-scheme: ${look.scheme}; ${colors.join(' ')} ${LIBRARY_CSS} }
html, body { height: 100%; margin: 0; background: var(--background); color: var(--foreground); }
body { display: flex; flex-direction: column; font-family: monospace; font-variant-ligatures: none; }
${CONTROLS_CSS}
header { flex: none; border-bottom: 1px solid var(--border); container-type: inline-size; }
.show-files, .counts, .options, .steps { display: flex; align-items: center; gap: 1ch; }
.added { color: var(--green); }
.removed { color: var(--red); }
.steps { gap: 0.5ch; }
.options { margin-left: auto; }
.short { display: none; }
.controls button:disabled { opacity: 0.4; }
header .find { min-width: 0; }
.finding .open-find { display: none; }
@container (max-width: 58em) { .options .long { display: none; } .options .short { display: inline; } }
@container (max-width: 52em) { .show-files .counts { display: none; } }
@container (max-width: 40em) { .show-files .long { display: none; } }
@container (max-width: 36em) { .steps .at { display: none; } }
@container (max-width: 23em) { .options :is(.columns, .wrap) { display: none; } }
@container (max-width: 80em) { .finding :is(.options .long, .show-files .counts) { display: none; } .finding .options .short { display: inline; } }
@container (max-width: 64em) { .finding .options { display: none; } .finding .find { margin-left: auto; } }
@container (max-width: 54em) { .finding :is(.show-files, .steps) { display: none; } .finding .find { flex: 1; } .finding input { flex-grow: 1; } }
@container (max-width: 15em) { .show-files, .find .count, .find button:not(:last-child) { display: none; } }
/* The diff keeps its size: without one the library could not draw the next. */
.failed > :not(#failure) { visibility: hidden; }
#failure { position: fixed; inset: 0; overflow: auto; margin: 0; padding: 1em 2ch; white-space: pre-wrap; overflow-wrap: anywhere; }
body:not(.failed) > #failure { display: none; }
#diff { flex: 1; min-height: 0; margin-top: -1px; overflow: auto; outline: none; container-type: inline-size; }
.file { display: flex; align-items: center; gap: 1ch; box-sizing: border-box; height: var(--header-height); padding: 0 1.5ch; border-block: 1px solid var(--border); background: color-mix(in srgb, var(--background), var(--foreground) 6%); white-space: nowrap; user-select: none; cursor: default; }
.fold { flex: none; width: 1ch; color: var(--muted); }
/* One line is seen, the last: a folder with room for fewer than 6 letters is on a line above it. */
.path { display: flex; flex-wrap: wrap-reverse; align-content: flex-end; min-width: 0; height: 1.5em; line-height: 1.5; overflow: hidden; }
.folder { flex: 1 1 6ch; max-width: max-content; overflow: hidden; text-overflow: ellipsis; white-space: pre; color: var(--muted); }
.new { display: flex; min-width: 0; }
.arrow { flex: none; white-space: pre; color: var(--muted); }
.name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: pre; font-weight: bold; }
.mark { flex: none; box-sizing: border-box; max-width: 60%; overflow: hidden; text-overflow: ellipsis; padding: 0 0.7ch; border: 1px solid var(--border); border-radius: 3px; color: var(--muted); font-size: 0.85em; line-height: 1.4; }
.path ~ .counts { margin-left: auto; }
.files { position: fixed; z-index: 1; inset: 1.7em auto auto 0; box-sizing: border-box; min-width: min(40ch, 100%); max-width: 100%; max-height: 70%; overflow: auto; border: 1px solid var(--border); border-width: 0 1px 1px 0; outline: none; background: var(--background); user-select: none; }
.files[hidden] { display: none; }
.files .row { display: flex; align-items: center; gap: 1ch; height: 1.7em; padding: 0 min(2ch, 3vw); white-space: nowrap; cursor: default; }
.files .row:hover { background: color-mix(in srgb, var(--background), var(--foreground) 6%); }
.files .row[aria-selected="true"] { background: var(--selection); }
.files .name { font-weight: normal; }
::selection { background: var(--selection); }
`;
}

/** The document. `info` stands in it as JSON that no text in it can end; the diff never does. */
function diffPage(title: string, info: DiffInfo, nonce: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${title.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</title>
<style>${pageCss(info.look)}</style>
</head>
<body>
<div id="diff"></div>
<p id="failure" role="alert"></p>
<script type="application/json" id="start">${JSON.stringify(info).replaceAll('<', '\\u003c')}</script>
<script nonce="${nonce}">${pageScript}</script>
</body>
</html>
`;
}

function dataAnswer(type: string, text: string): DiffAnswer {
  return { status: 200, type: `${type}; charset=utf-8`, csp: "default-src 'none'; sandbox", body: Buffer.from(text) };
}

/** The answer to a request of the page's URL: what its script asks for, else the page. */
export function diffAnswer({ origin, query, title, diff, info }: DiffRequest): DiffAnswer {
  if (query.has('info')) return dataAnswer('application/json', JSON.stringify(info));
  if (query.has('diff')) return dataAnswer('text/plain', diff);
  const nonce = randomBytes(16).toString('base64');
  return { status: 200, type: 'text/html; charset=utf-8', csp: diffPageCsp(origin, nonce), body: Buffer.from(diffPage(title, info, nonce)) };
}
