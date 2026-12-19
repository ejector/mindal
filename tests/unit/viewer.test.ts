// The viewer's content: target kinds, the scope a file page may load from (POSIX and Windows
// paths, symbolic links, the root/home rule), and the scheme's responses (types, text vs binary,
// helper pages, headers and CSP).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import {
  looksLikeText,
  scopedPath,
  viewerCsp,
  viewerFileUrl,
  viewerKind,
  viewerKindError,
  viewerResponse,
  viewerScope,
  viewerUrlToken,
  type ViewerEntry,
} from '../../src/core/viewer';

const windows = process.platform === 'win32';

describe('viewerKind', () => {
  it('knows markdown and HTML files by extension, in any case', () => {
    expect(viewerKind('/a/plan.md')).toBe('markdown');
    expect(viewerKind('/a/PLAN.Markdown')).toBe('markdown');
    expect(viewerKind('/a/report.html')).toBe('html');
    expect(viewerKind('C:\\a\\Report.HTM')).toBe('html');
    expect(viewerKind('report.html')).toBe('html');
  });

  it('knows http and https URLs', () => {
    expect(viewerKind('http://127.0.0.1:5173/')).toBe('url');
    expect(viewerKind('https://example.com/page.md')).toBe('url');
    expect(viewerKind('HTTP://localhost:3000')).toBe('url');
  });

  it('refuses other files and schemes', () => {
    expect(viewerKind('/a/notes.txt')).toBeNull();
    expect(viewerKind('/a/md')).toBeNull();
    expect(viewerKind('/a/.md')).toBeNull();
    expect(viewerKind('/a.md/file')).toBeNull();
    expect(viewerKind('ftp://example.com/x.md')).toBeNull();
    expect(viewerKind('file:///tmp/x.html')).toBeNull();
    expect(viewerKind('http://')).toBeNull();
  });

  it('names the accepted kinds in its error', () => {
    const error = viewerKindError('/a/notes.txt');
    expect(error).toContain('/a/notes.txt');
    expect(error).toContain('.md');
    expect(error).toContain('.html');
    expect(error).toContain('http://');
  });
});

describe('viewerScope', () => {
  it('is the file folder', () => {
    expect(viewerScope('/home/u/proj/plan.md', '/home/u', 'linux')).toBe('/home/u/proj');
    expect(viewerScope('C:\\Users\\u\\proj\\plan.md', 'C:\\Users\\u', 'win32')).toBe('C:\\Users\\u\\proj');
  });

  it('is null (the file alone) in the root, a drive root or the home folder', () => {
    expect(viewerScope('/plan.md', '/home/u', 'linux')).toBeNull();
    expect(viewerScope('/home/u/plan.md', '/home/u', 'darwin')).toBeNull();
    expect(viewerScope('/home/u/plan.md', '/home/u/', 'darwin')).toBeNull();
    expect(viewerScope('C:\\plan.md', 'C:\\Users\\u', 'win32')).toBeNull();
    expect(viewerScope('D:\\plan.md', null, 'win32')).toBeNull();
    // Windows compares case-insensitively.
    expect(viewerScope('c:\\users\\U\\plan.md', 'C:\\Users\\u', 'win32')).toBeNull();
    // POSIX does not.
    expect(viewerScope('/home/U/plan.md', '/home/u', 'linux')).toBe('/home/U');
  });
});

describe('scopedPath on Windows paths', () => {
  const realpath = (f: string): Promise<string> => Promise.resolve(f);
  const opts = { platform: 'win32' as const, realpath };

  it('serves files in the scope and below', async () => {
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/img/a%20b.png', opts)).toEqual({ path: 'C:\\p\\img\\a b.png' });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/r.html', opts)).toEqual({ path: 'C:\\p\\r.html' });
  });

  it('refuses paths out of the scope', async () => {
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/..%5C..%5Cx.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/D:%5Cx.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/..%5Cp2%5Cx.png', opts)).toEqual({ outside: true });
  });

  it('refuses a link that resolves out of the scope', async () => {
    const linked = (f: string): Promise<string> => Promise.resolve(f === 'C:\\p\\link.png' ? 'C:\\other\\x.png' : f);
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/link.png', { platform: 'win32', realpath: linked })).toEqual({ outside: true });
  });

  it('with a null scope serves only the file, in any case', async () => {
    expect(await scopedPath(null, 'C:\\Users\\u\\r.html', '/R.HTML', opts)).toEqual({ path: 'C:\\Users\\u\\R.HTML' });
    expect(await scopedPath(null, 'C:\\Users\\u\\r.html', '/x.png', opts)).toEqual({ outside: true });
  });
});

describe('viewerFileUrl and viewerUrlToken', () => {
  it('makes the file URL relative to the scope, each part encoded', () => {
    expect(viewerFileUrl('t0k', '/p', '/p/sub/a b#.md', 'linux')).toBe('mindal-view://t0k/sub/a%20b%23.md');
    expect(viewerFileUrl('t0k', null, '/home/u/r.html', 'linux')).toBe('mindal-view://t0k/r.html');
    expect(viewerFileUrl('t0k', 'C:\\p', 'C:\\p\\sub\\r.html', 'win32')).toBe('mindal-view://t0k/sub/r.html');
  });

  it('reads the token back', () => {
    expect(viewerUrlToken('mindal-view://abc123/x/y.png')).toBe('abc123');
    expect(viewerUrlToken('https://abc123/x')).toBeNull();
    expect(viewerUrlToken('not a url')).toBeNull();
  });
});

describe('on the file system', () => {
  let root: string;
  let scope: string;
  let file: string;
  let entry: ViewerEntry;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-viewer-')));
    scope = join(root, 'proj');
    mkdirSync(join(scope, 'img'), { recursive: true });
    file = join(scope, 'report.html');
    writeFileSync(file, '<!DOCTYPE html><h1>Report</h1>');
    writeFileSync(join(root, 'secret.png'), 'outside');
    entry = { token: 'tok123', file, scope, js: false };
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const url = (p: string, token = 'tok123'): string => `mindal-view://${token}${p}`;
  const text = async (p: string, e: ViewerEntry | null = entry): Promise<{ status: number; type: string | undefined; body: string }> => {
    const r = await viewerResponse(e ?? undefined, url(p), DARK_THEME);
    return { status: r.status, type: r.headers['Content-Type'], body: r.body.toString('utf8') };
  };

  describe('scopedPath', () => {
    it('finds a file in the scope and says missing for one that is not there', async () => {
      writeFileSync(join(scope, 'img', 'a.png'), 'png');
      expect(await scopedPath(scope, file, '/img/a.png')).toEqual({ path: join(scope, 'img', 'a.png') });
      expect(await scopedPath(scope, file, '/img/none.png')).toEqual({ missing: true });
      expect(await scopedPath(scope, file, '/%E0%A4%A')).toEqual({ missing: true });
    });

    it('refuses a path that leaves the scope', async () => {
      expect(await scopedPath(scope, file, '/../secret.png')).toEqual({ outside: true });
      expect(await scopedPath(scope, file, '/%2E%2E/secret.png')).toEqual({ outside: true });
      expect(await scopedPath(scope, file, '/..%2Fsecret.png')).toEqual({ outside: true });
    });

    it.skipIf(windows)('refuses a symbolic link that points out of the scope, follows one inside it', async () => {
      symlinkSync(join(root, 'secret.png'), join(scope, 'out.png'));
      writeFileSync(join(scope, 'img', 'in.png'), 'png');
      symlinkSync(join(scope, 'img', 'in.png'), join(scope, 'in.png'));
      expect(await scopedPath(scope, file, '/out.png')).toEqual({ outside: true });
      expect(await scopedPath(scope, file, '/in.png')).toEqual({ path: join(scope, 'img', 'in.png') });
    });

    it.skipIf(windows)('resolves the scope own links', async () => {
      symlinkSync(scope, join(root, 'alias'));
      const aliased = join(root, 'alias');
      expect(await scopedPath(aliased, join(aliased, 'report.html'), '/report.html')).toEqual({ path: file });
      expect(await scopedPath(aliased, join(aliased, 'report.html'), '/../secret.png')).toEqual({ outside: true });
    });

    it('with a null scope serves only the opened file', async () => {
      expect(await scopedPath(null, file, '/report.html')).toEqual({ path: file });
      writeFileSync(join(scope, 'other.png'), 'png');
      expect(await scopedPath(null, file, '/other.png')).toEqual({ outside: true });
    });
  });

  describe('viewerResponse', () => {
    it('serves the opened HTML file with its type and the headers', async () => {
      const r = await viewerResponse(entry, url('/report.html'), DARK_THEME);
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<h1>Report</h1>');
      expect(r.headers).toMatchObject({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      expect(r.headers['Content-Security-Policy']).toBe(viewerCsp(false));
    });

    it('answers 404 for an unknown or closed token', async () => {
      expect((await text('/report.html', null)).status).toBe(404);
      const r = await viewerResponse(entry, url('/report.html', 'other'), DARK_THEME);
      expect(r.status).toBe(404);
      expect(r.body.toString()).not.toContain('Report');
      expect((await viewerResponse(entry, 'https://tok123/report.html', DARK_THEME)).status).toBe(404);
    });

    it('answers a path out of scope with the outside page', async () => {
      // The URL parser drops `..` segments (`/../secret.png` is `/secret.png`, missing here); an
      // encoded separator is not a segment.
      expect((await text('/../secret.png')).status).toBe(404);
      const r = await text('/..%2Fsecret.png');
      expect(r.status).toBe(403);
      expect(r.type).toBe('text/html; charset=utf-8');
      expect(r.body).toContain("Outside the viewer's folder");
      expect(r.body).not.toContain('outside</'); // never the file's content
    });

    it('answers a missing file with the not found page', async () => {
      const r = await text('/gone.html');
      expect(r.status).toBe(404);
      expect(r.body).toContain('File not found');
      expect(r.body).toContain('/gone.html');
    });

    it('renders markdown in the theme colours', async () => {
      writeFileSync(join(scope, 'plan.md'), '# Plan\n\n<b>raw</b>\n');
      const r = await viewerResponse(entry, url('/plan.md'), LIGHT_THEME);
      const body = r.body.toString();
      expect(r.headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(body).toContain('<h1>Plan</h1>');
      expect(body).toContain('&lt;b&gt;raw&lt;/b&gt;');
      expect(body).toContain('<title>plan.md</title>');
      expect(body).toContain('color-scheme: light');
      expect(r.headers['Content-Security-Policy']).toContain("script-src 'none'");
    });

    it('serves files by their type', async () => {
      const cases: [string, string | Buffer, string][] = [
        ['img/a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]), 'image/png'],
        ['pic.SVG', '<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml'],
        ['style.css', 'h1{}', 'text/css; charset=utf-8'],
        ['app.mjs', 'export {}', 'text/javascript; charset=utf-8'],
        ['data.json', '{}', 'application/json; charset=utf-8'],
        ['font.woff2', Buffer.from([0x77, 0x4f, 0x46, 0x32, 0]), 'font/woff2'],
        ['details.htm', '<p>d</p>', 'text/html; charset=utf-8'],
      ];
      for (const [name, content, type] of cases) {
        writeFileSync(join(scope, name), content);
        const r = await viewerResponse(entry, url(`/${name}`), DARK_THEME);
        expect([name, r.status, r.headers['Content-Type']]).toEqual([name, 200, type]);
        expect(Buffer.compare(r.body, Buffer.from(content))).toBe(0);
      }
    });

    it('serves text files as plain text, by extension or by content', async () => {
      writeFileSync(join(scope, 'notes.txt'), 'hello');
      writeFileSync(join(scope, 'change.diff'), '+a\n');
      writeFileSync(join(scope, 'latin1.log'), Buffer.from([0x63, 0x61, 0x66, 0xe9])); // not UTF-8, but a .log
      writeFileSync(join(scope, 'Makefile'), 'all:\n\techo ✓\n');
      for (const name of ['notes.txt', 'change.diff', 'latin1.log', 'Makefile']) {
        const r = await text(`/${name}`);
        expect([name, r.status, r.type]).toEqual([name, 200, 'text/plain; charset=utf-8']);
      }
    });

    it('shows the cannot be shown page for other files and folders', async () => {
      writeFileSync(join(scope, 'blob.bin'), Buffer.from([0, 1, 2, 0xff]));
      const r = await text('/blob.bin');
      expect(r.status).toBe(415);
      expect(r.body).toContain('Cannot be shown here');
      const dir = await text('/img');
      expect(dir.status).toBe(415);
      expect(dir.body).toContain('Cannot be shown here');
    });

    it('draws the helper pages in the theme colours, with a strict CSP', async () => {
      const r = await viewerResponse(entry, url('/gone.html'), LIGHT_THEME);
      expect(r.body.toString()).toContain(`background: ${LIGHT_THEME.background}`);
      expect(r.headers['Content-Security-Policy']).toContain("default-src 'none'");
      expect(r.headers['Cache-Control']).toBe('no-store');
    });

    it('lets scripts run only with js', async () => {
      const off = (await viewerResponse(entry, url('/report.html'), DARK_THEME)).headers['Content-Security-Policy']!;
      expect(off).toContain("script-src 'none'");
      expect(off).toMatch(/sandbox allow-popups$/);
      const on = (await viewerResponse({ ...entry, js: true }, url('/report.html'), DARK_THEME)).headers['Content-Security-Policy']!;
      expect(on).toContain("script-src mindal-view: blob: http: https: 'unsafe-inline'");
      expect(on).toContain('sandbox allow-popups allow-scripts');
      // Without js also a linked SVG gets no scripts.
      writeFileSync(join(scope, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      expect((await viewerResponse(entry, url('/pic.svg'), DARK_THEME)).headers['Content-Security-Policy']).toContain("script-src 'none'");
    });
  });
});

describe('viewerCsp', () => {
  it('lets pages load from the viewer scheme, data, blob and the web', () => {
    const csp = viewerCsp(false);
    expect(csp).toContain('default-src mindal-view: data: blob: http: https:');
    expect(csp).toContain("style-src mindal-view: data: blob: http: https: 'unsafe-inline'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('frame-ancestors');
  });
});

describe('looksLikeText', () => {
  it('takes UTF-8 without NUL bytes', () => {
    expect(looksLikeText(Buffer.from('plain ✓ text'))).toBe(true);
    expect(looksLikeText(Buffer.from([]))).toBe(true);
    expect(looksLikeText(Buffer.from([0x61, 0]))).toBe(false);
    expect(looksLikeText(Buffer.from([0xff, 0xfe, 0x61]))).toBe(false);
  });
});
