// The diff page as the viewer's scheme serves it: the document with its script and policy, and what
// the script asks its own URL for: `?info` (the revision and the look) and `?diff` (the text).
// Plain Node; the rest of this folder runs in the page.
import { randomBytes } from 'node:crypto';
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

function pageCss(look: TextLook): string {
  const colors = Object.entries(look.colors).map(([name, value]) => `--${name}: ${value};`);
  return `
:root { color-scheme: ${look.scheme}; ${colors.join(' ')} }
html, body { height: 100%; margin: 0; background: var(--background); color: var(--foreground); }
#diff { height: 100%; overflow: auto; }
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
