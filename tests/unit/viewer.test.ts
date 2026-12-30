// The viewer's content: target kinds, the scope a file page may load from (POSIX and Windows
// paths, symbolic links, the root/home rule), and the scheme's responses (types, text vs binary,
// helper pages, headers and CSP).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import {
  byteRange,
  looksLikeText,
  MAX_MARKDOWN_BYTES,
  openedFileKind,
  requestedFile,
  sameViewerPage,
  scopedPath,
  viewerCsp,
  viewerFileUrl,
  viewerResponse as serve,
  viewerScope,
  viewerUrlToken,
  type FileViewerEntry,
  type ViewerResponse,
} from '../../src/core/viewer';
import { viewerKind, viewerKindError } from '../../src/core/viewer-target';

const windows = process.platform === 'win32';

/** The streams of the responses a test took: each holds its file open until it is read or closed. */
const streams: Readable[] = [];
const viewerResponse: typeof serve = async (...args) => {
  const r = await serve(...args);
  if (r.body instanceof Readable) streams.push(r.body);
  return r;
};
afterEach(() => {
  for (const stream of streams.splice(0)) stream.destroy();
});

/** A response's body, read whole (a served file comes as a stream). */
async function bytesOf(r: ViewerResponse): Promise<Buffer> {
  if (!(r.body instanceof Readable)) return r.body;
  const chunks: Buffer[] = [];
  for await (const chunk of r.body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function textOf(r: ViewerResponse): Promise<string> {
  return (await bytesOf(r)).toString('utf8');
}

describe('viewerKind', () => {
  it('knows markdown and HTML files by extension, in any case', () => {
    expect(viewerKind('/a/plan.md')).toBe('markdown');
    expect(viewerKind('/a/PLAN.Markdown')).toBe('markdown');
    expect(viewerKind('/a/report.html')).toBe('html');
    expect(viewerKind('C:\\a\\Report.HTM')).toBe('html');
    expect(viewerKind('report.html')).toBe('html');
    // A drive path with forward slashes is a path, also with two of them (Windows takes `C://`).
    expect(viewerKind('C:/Users/me/plan.md')).toBe('markdown');
    expect(viewerKind('C://Users/me/plan.md')).toBe('markdown');
  });

  it('knows http and https URLs', () => {
    expect(viewerKind('http://127.0.0.1:5173/')).toBe('url');
    expect(viewerKind('https://example.com/page.md')).toBe('url');
    expect(viewerKind('HTTP://localhost:3000')).toBe('url');
  });

  it('knows no kind for other files, whose content decides, and for other schemes', () => {
    expect(viewerKind('/a/notes.txt')).toBeNull();
    expect(viewerKind('/a/md')).toBeNull();
    expect(viewerKind('/a/.md')).toBeNull();
    expect(viewerKind('/a.md/file')).toBeNull();
    expect(viewerKind('ftp://example.com/x.md')).toBeNull();
    expect(viewerKind('file:///tmp/x.html')).toBeNull();
    expect(viewerKind('http://')).toBeNull();
  });

  it('names the accepted kinds in its error', () => {
    const kinds = 'the viewer shows markdown files, HTML files, text files (code, logs) and http:// or https:// URLs';
    expect(viewerKindError('ftp://a/x.txt')).toBe(`cannot show ftp://a/x.txt: ${kinds}`);
    expect(viewerKindError('/a/tool', 'it is not a text file')).toBe(`cannot show /a/tool: it is not a text file; ${kinds}`);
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

  it('serves files in the scope and below, named by their absolute path', async () => {
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/img/a%20b.png', opts)).toEqual({ path: 'C:\\p\\img\\a b.png' });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/r.html', opts)).toEqual({ path: 'C:\\p\\r.html' });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/c:/P/img/x.png', opts)).toEqual({ path: 'c:\\P\\img\\x.png' });
    expect(await scopedPath('\\\\srv\\share\\p', '\\\\srv\\share\\p\\r.html', '/UNC/srv/share/p/x.png', opts)).toEqual({
      path: '\\\\srv\\share\\p\\x.png',
    });
  });

  it('refuses paths out of the scope', async () => {
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/..%5C..%5Cx.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/D:%5Cx.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/..%5Cp2%5Cx.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/x.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/D:/p/x.png', opts)).toEqual({ outside: true });
    // A path with no drive (a `../` link that climbed past it) names no file.
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/p/x.png', opts)).toEqual({ outside: true });
    expect(await scopedPath('\\\\srv\\share\\p', '\\\\srv\\share\\p\\r.html', '/UNC/srv/other/p/x.png', opts)).toEqual({ outside: true });
  });

  it('refuses a link that resolves out of the scope', async () => {
    const linked = (f: string): Promise<string> => Promise.resolve(f === 'C:\\p\\link.png' ? 'C:\\other\\x.png' : f);
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/link.png', { platform: 'win32', realpath: linked })).toEqual({ outside: true });
  });

  it('serves only the file when the scope resolves to the home folder or a drive root', async () => {
    const toHome = (f: string): Promise<string> => Promise.resolve(f.replace(/^C:\\Users\\u\\link/, 'C:\\Users\\u'));
    const home = { platform: 'win32' as const, realpath: toHome, home: 'c:\\users\\U' };
    expect(await scopedPath('C:\\Users\\u\\link', 'C:\\Users\\u\\link\\r.html', '/C:/Users/u/link/r.html', home)).toEqual({ path: 'C:\\Users\\u\\r.html' });
    expect(await scopedPath('C:\\Users\\u\\link', 'C:\\Users\\u\\link\\r.html', '/C:/Users/u/link/x.png', home)).toEqual({ outside: true });
    const toRoot = (f: string): Promise<string> => Promise.resolve(f.replace(/^C:\\p/, 'D:\\'));
    expect(await scopedPath('C:\\p', 'C:\\p\\r.html', '/C:/p/x.png', { platform: 'win32', realpath: toRoot })).toEqual({ outside: true });
  });

  it('with a null scope serves only the file, in any case', async () => {
    expect(await scopedPath(null, 'C:\\Users\\u\\r.html', '/C:/Users/u/R.HTML', opts)).toEqual({ path: 'C:\\Users\\u\\R.HTML' });
    expect(await scopedPath(null, 'C:\\Users\\u\\r.html', '/C:/Users/u/x.png', opts)).toEqual({ outside: true });
  });
});

describe('viewerFileUrl and viewerUrlToken', () => {
  it('puts the file’s absolute path in the URL, each part encoded', () => {
    expect(viewerFileUrl('t0k', '/p/sub/a b#.md', 'linux')).toBe('mindal-view://t0k/p/sub/a%20b%23.md');
    expect(viewerFileUrl('t0k', '/home/u/r.html', 'linux')).toBe('mindal-view://t0k/home/u/r.html');
    expect(viewerFileUrl('t0k', 'C:\\p\\sub\\r.html', 'win32')).toBe('mindal-view://t0k/C:/p/sub/r.html');
    expect(viewerFileUrl('t0k', 'C:\\p q\\%.md', 'win32')).toBe('mindal-view://t0k/C:/p%20q/%25.md');
    expect(viewerFileUrl('t0k', '\\\\srv\\share\\p\\r.html', 'win32')).toBe('mindal-view://t0k/UNC/srv/share/p/r.html');
  });

  it('reads the path back to the file, and a `../` link to the real file above', async () => {
    for (const [file, platform] of [
      ['/p/sub/a b#.md', 'linux'],
      ['C:\\p q\\sub\\%.md', 'win32'],
      ['\\\\srv\\share\\p\\r.html', 'win32'],
    ] as const) {
      const { pathname } = new URL(viewerFileUrl('t0k', file, platform));
      expect(requestedFile(pathname, platform)).toEqual({ path: file });
    }
    const link = new URL('../../README.md', viewerFileUrl('t0k', 'C:\\proj\\docs\\plans\\plan.md', 'win32'));
    expect(requestedFile(link.pathname, 'win32')).toEqual({ path: 'C:\\proj\\README.md' });
    const posix = new URL('../outside.html', viewerFileUrl('t0k', '/home/u/proj/report/r.html', 'linux'));
    expect(requestedFile(posix.pathname, 'linux')).toEqual({ path: '/home/u/proj/outside.html' });
    expect(requestedFile('/%E0%A4%A', 'linux')).toEqual({ missing: true });
  });

  it('reads the token back', () => {
    expect(viewerUrlToken('mindal-view://abc123/x/y.png')).toBe('abc123');
    expect(viewerUrlToken('https://abc123/x')).toBeNull();
    expect(viewerUrlToken('not a url')).toBeNull();
  });

  it('tells the same page however its path is encoded, its query and fragment aside (sameViewerPage)', () => {
    const url = viewerFileUrl('t0k', '/p/my notes ü/long report (1).md', 'linux');
    expect(sameViewerPage(url, url)).toBe(true);
    expect(sameViewerPage(`${url}?r=3#top`, url)).toBe(true);
    expect(sameViewerPage('mindal-view://t0k/p/my%20notes%20%C3%BC/long%20report%20%281%29.md', url)).toBe(true);
    expect(sameViewerPage('mindal-view://t0k/p/my notes ü/long report (1).md', url)).toBe(true);
    expect(sameViewerPage('mindal-view://t0k/%70/my%20notes%20%C3%BC/long%20report%20(1).md', url)).toBe(true);
    expect(sameViewerPage(viewerFileUrl('t0k', 'C:\\p q\\r.html', 'win32'), 'mindal-view://t0k/C:/p%20q/r.html')).toBe(true);
    // Another file, another token, not a viewer URL.
    expect(sameViewerPage(viewerFileUrl('t0k', '/p/other.md', 'linux'), url)).toBe(false);
    expect(sameViewerPage(url.replace('t0k', 'other'), url)).toBe(false);
    expect(sameViewerPage('https://t0k/p/a.md', 'https://t0k/p/a.md')).toBe(false);
    expect(sameViewerPage('not a url', url)).toBe(false);
  });
});

describe('on the file system', () => {
  let root: string;
  let scope: string;
  let file: string;
  let entry: FileViewerEntry;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-viewer-')));
    scope = join(root, 'proj');
    mkdirSync(join(scope, 'img'), { recursive: true });
    file = join(scope, 'report.html');
    writeFileSync(file, '<!DOCTYPE html><h1>Report</h1>');
    writeFileSync(join(root, 'secret.png'), 'outside');
    entry = { token: 'tok123', kind: 'html', file, scope, js: false };
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A request path: `dir`'s absolute path as a viewer URL's path (`viewerFileUrl`), then `rest` as written. */
  const at = (dir: string, rest = ''): string => new URL(viewerFileUrl('tok123', dir)).pathname + rest;
  /** A viewer URL of a path written relative to the scope (`/img/a.png`). */
  const url = (p: string, token = 'tok123'): string => `${viewerFileUrl(token, scope)}${p}`;
  const text = async (p: string, e: FileViewerEntry | null = entry): Promise<{ status: number; type: string | undefined; body: string }> => {
    const r = await viewerResponse(e ?? undefined, url(p), DARK_THEME);
    return { status: r.status, type: r.headers['Content-Type'], body: await textOf(r) };
  };

  describe('scopedPath', () => {
    it('finds a file in the scope and says missing for one that is not there', async () => {
      writeFileSync(join(scope, 'img', 'a.png'), 'png');
      expect(await scopedPath(scope, file, at(scope, '/img/a.png'))).toEqual({ path: join(scope, 'img', 'a.png') });
      expect(await scopedPath(scope, file, at(scope, '/img/none.png'))).toEqual({ missing: true });
      expect(await scopedPath(scope, file, at(scope, '/%E0%A4%A'))).toEqual({ missing: true });
    });

    it('refuses a path that leaves the scope', async () => {
      expect(await scopedPath(scope, file, at(scope, '/../secret.png'))).toEqual({ outside: true });
      expect(await scopedPath(scope, file, at(scope, '/%2E%2E/secret.png'))).toEqual({ outside: true });
      expect(await scopedPath(scope, file, at(scope, '/..%2Fsecret.png'))).toEqual({ outside: true });
      expect(await scopedPath(scope, file, at(join(root, 'secret.png')))).toEqual({ outside: true });
      // A missing file outside is outside too, never "not found".
      expect(await scopedPath(scope, file, at(join(root, 'gone.png')))).toEqual({ outside: true });
    });

    it.skipIf(windows)('refuses a symbolic link that points out of the scope, follows one inside it', async () => {
      symlinkSync(join(root, 'secret.png'), join(scope, 'out.png'));
      writeFileSync(join(scope, 'img', 'in.png'), 'png');
      symlinkSync(join(scope, 'img', 'in.png'), join(scope, 'in.png'));
      expect(await scopedPath(scope, file, at(scope, '/out.png'))).toEqual({ outside: true });
      expect(await scopedPath(scope, file, at(scope, '/in.png'))).toEqual({ path: join(scope, 'img', 'in.png') });
    });

    it.skipIf(windows)('serves the opened file when it is a link to a file out of the scope', async () => {
      symlinkSync(join(root, 'secret.png'), join(scope, 'opened.png'));
      expect(await scopedPath(scope, join(scope, 'opened.png'), at(scope, '/opened.png'))).toEqual({ path: join(root, 'secret.png') });
      expect(await scopedPath(scope, join(scope, 'opened.png'), at(root, '/secret.png'))).toEqual({ outside: true });
    });

    it.skipIf(windows)('resolves the scope own links', async () => {
      symlinkSync(scope, join(root, 'alias'));
      const aliased = join(root, 'alias');
      expect(await scopedPath(aliased, join(aliased, 'report.html'), at(aliased, '/report.html'))).toEqual({ path: file });
      expect(await scopedPath(aliased, join(aliased, 'report.html'), at(root, '/secret.png'))).toEqual({ outside: true });
    });

    it.skipIf(windows)('serves only the opened file when the scope is a link to the home folder or the root', async () => {
      const home = join(root, 'home');
      mkdirSync(home);
      writeFileSync(join(home, 'plan.md'), '# Plan');
      writeFileSync(join(home, 'id_ed25519'), 'key');
      symlinkSync(home, join(scope, 'link'));
      const linked = join(scope, 'link');
      const opts = { home };
      expect(await scopedPath(linked, join(linked, 'plan.md'), at(linked, '/plan.md'), opts)).toEqual({ path: join(home, 'plan.md') });
      expect(await scopedPath(linked, join(linked, 'plan.md'), at(linked, '/id_ed25519'), opts)).toEqual({ outside: true });
      // The home folder written through a link, the scope by its physical path.
      symlinkSync(home, join(root, 'home-alias'));
      expect(await scopedPath(home, join(home, 'plan.md'), at(home, '/id_ed25519'), { home: join(root, 'home-alias') })).toEqual({ outside: true });
      // A link to the root.
      symlinkSync('/', join(scope, 'top'));
      expect(await scopedPath(join(scope, 'top'), join(scope, 'top', 'plan.md'), at(join(scope, 'top'), '/etc/hosts'))).toEqual({ outside: true });
      // The response refuses it too.
      const r = await viewerResponse({ token: 'tok123', kind: 'html', file: join(linked, 'plan.md'), scope: linked, js: true }, `${viewerFileUrl('tok123', linked)}/id_ed25519`, DARK_THEME, opts);
      expect(r.status).toBe(403);
    });

    it('with a null scope serves only the opened file', async () => {
      expect(await scopedPath(null, file, at(file))).toEqual({ path: file });
      writeFileSync(join(scope, 'other.png'), 'png');
      expect(await scopedPath(null, file, at(scope, '/other.png'))).toEqual({ outside: true });
    });
  });

  describe('viewerResponse', () => {
    it('serves the opened HTML file with its type and the headers', async () => {
      const r = await viewerResponse(entry, url('/report.html'), DARK_THEME);
      expect(r.status).toBe(200);
      expect(await textOf(r)).toContain('<h1>Report</h1>');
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
      expect(await textOf(r)).not.toContain('Report');
      expect((await viewerResponse(entry, 'https://tok123/report.html', DARK_THEME)).status).toBe(404);
    });

    it('answers a path out of scope with the outside page', async () => {
      // A `../` link reaches the real file above the folder, which is outside; so does an encoded
      // separator and a missing file there.
      expect((await text('/../secret.png')).status).toBe(403);
      expect((await text('/../gone.png')).status).toBe(403);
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
      expect(r.body).toContain(join(scope, 'gone.html'));
    });

    it('renders markdown in the theme colours', async () => {
      writeFileSync(join(scope, 'plan.md'), '# Plan\n\n<b>raw</b>\n');
      const r = await viewerResponse(entry, url('/plan.md'), LIGHT_THEME);
      const body = await textOf(r);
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
        expect(Buffer.compare(await bytesOf(r), Buffer.from(content))).toBe(0);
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

    it.skipIf(windows)('types and titles a file by the name asked for, not by where its link leads', async () => {
      writeFileSync(join(scope, 'AGENTS.md'), '# Agents');
      symlinkSync(join(scope, 'AGENTS.md'), join(scope, 'CLAUDE.md'));
      const md = await viewerResponse(entry, url('/CLAUDE.md'), DARK_THEME);
      expect(await textOf(md)).toContain('<title>CLAUDE.md</title>');
      writeFileSync(join(scope, 'notes'), '# Notes');
      symlinkSync(join(scope, 'notes'), join(scope, 'notes.md'));
      const notes = await viewerResponse(entry, url('/notes.md'), DARK_THEME);
      expect(notes.headers['Content-Type']).toBe('text/html; charset=utf-8');
      expect(await textOf(notes)).toContain('<h1>Notes</h1>');
      writeFileSync(join(scope, 'x.txt'), '<p>x</p>');
      symlinkSync(join(scope, 'x.txt'), join(scope, 'x.html'));
      expect((await viewerResponse(entry, url('/x.html'), DARK_THEME)).headers['Content-Type']).toBe('text/html; charset=utf-8');
    });

    it('leaves the encoding to an HTML or CSS file that names its own', async () => {
      const cases: [string, string | Buffer, string][] = [
        ['cp.html', '<!DOCTYPE html><meta charset="windows-1251"><p>\xe0</p>', 'text/html'],
        ['equiv.html', '<meta http-equiv="Content-Type" content="text/html; charset=koi8-r">', 'text/html'],
        ['bom.html', Buffer.from([0xef, 0xbb, 0xbf, 0x3c, 0x70, 0x3e]), 'text/html'],
        ['plain.html', '<p>no meta</p>', 'text/html; charset=utf-8'],
        ['cp.css', '@charset "windows-1251"; h1{}', 'text/css'],
        ['plain.css', 'h1{}', 'text/css; charset=utf-8'],
      ];
      for (const [name, content, type] of cases) {
        writeFileSync(join(scope, name), content);
        expect([name, (await viewerResponse(entry, url(`/${name}`), DARK_THEME)).headers['Content-Type']]).toEqual([name, type]);
      }
    });

    it('streams files and answers a Range request with the bytes asked for', async () => {
      writeFileSync(join(scope, 'clip.mp4'), Buffer.from('0123456789'));
      const whole = await viewerResponse(entry, url('/clip.mp4'), DARK_THEME);
      expect(whole.body).toBeInstanceOf(Readable);
      expect(whole.status).toBe(200);
      expect(whole.headers).toMatchObject({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': '10' });
      expect(await textOf(whole)).toBe('0123456789');
      const part = await viewerResponse(entry, url('/clip.mp4'), DARK_THEME, { range: 'bytes=2-5' });
      expect(part.status).toBe(206);
      expect(part.headers).toMatchObject({ 'Content-Range': 'bytes 2-5/10', 'Content-Length': '4' });
      expect(await textOf(part)).toBe('2345');
      const tail = await viewerResponse(entry, url('/clip.mp4'), DARK_THEME, { range: 'bytes=7-' });
      expect([tail.status, await textOf(tail)]).toEqual([206, '789']);
      const past = await viewerResponse(entry, url('/clip.mp4'), DARK_THEME, { range: 'bytes=10-' });
      expect(past.status).toBe(416);
      expect(past.headers['Content-Range']).toBe('bytes */10');
      writeFileSync(join(scope, 'empty.txt'), '');
      const empty = await viewerResponse(entry, url('/empty.txt'), DARK_THEME);
      expect([empty.status, empty.headers['Content-Length'], await textOf(empty)]).toEqual([200, '0', '']);
    });

    it('sniffs only the start of a file without a known type', async () => {
      // UTF-8 text whose sniffed start ends inside a character, then binary bytes past it.
      const start = Buffer.from('a'.repeat(4095) + '✓');
      writeFileSync(join(scope, 'LICENSE'), Buffer.concat([start, Buffer.from([0, 0xff])]));
      const r = await viewerResponse(entry, url('/LICENSE'), DARK_THEME);
      expect([r.status, r.headers['Content-Type']]).toEqual([200, 'text/plain; charset=utf-8']);
      await bytesOf(r);
    });

    it('refuses to render a markdown file over the size limit', async () => {
      writeFileSync(join(scope, 'huge.md'), Buffer.alloc(MAX_MARKDOWN_BYTES + 1, 0x61));
      const r = await text('/huge.md');
      expect(r.status).toBe(415);
      expect(r.body).toContain('Cannot be shown here');
      expect(r.body).toContain('too large');
    });

    it('draws the helper pages in the theme colours, with a strict CSP', async () => {
      const r = await viewerResponse(entry, url('/gone.html'), LIGHT_THEME);
      expect(await textOf(r)).toContain(`background: ${LIGHT_THEME.background}`);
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

  it('takes a character cut at the end of a file start, not of a whole file', () => {
    const cut = Buffer.from('ok ✓').subarray(0, 4);
    expect(looksLikeText(cut, false)).toBe(true);
    expect(looksLikeText(cut)).toBe(false);
  });
});

describe('byteRange', () => {
  it('reads one range of bytes', () => {
    expect(byteRange('bytes=0-3', 10)).toEqual({ start: 0, end: 3 });
    expect(byteRange('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
    expect(byteRange('bytes=5-99', 10)).toEqual({ start: 5, end: 9 });
    expect(byteRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(byteRange('bytes=-30', 10)).toEqual({ start: 0, end: 9 });
  });

  it('serves the whole file for no header, a malformed one or several ranges', () => {
    expect(byteRange(null, 10)).toBeNull();
    expect(byteRange('bytes=5-2', 10)).toBeNull();
    expect(byteRange('bytes=0-1,4-5', 10)).toBeNull();
    expect(byteRange('items=0-1', 10)).toBeNull();
    expect(byteRange('bytes=-', 10)).toBeNull();
  });

  it('is unsatisfiable past the end', () => {
    expect(byteRange('bytes=10-', 10)).toBe('unsatisfiable');
    expect(byteRange('bytes=-0', 10)).toBe('unsatisfiable');
    expect(byteRange('bytes=0-', 0)).toBe('unsatisfiable');
  });
});

describe('openedFileKind', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mindal-opened-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const BINARY = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2]);
  /** What a file of this name and content (or size: a sparse file) opens as. */
  const kindOf = (name: string, content: string | Buffer | number = 'text\n'): Promise<string | null> => {
    const file = join(dir, name);
    writeFileSync(file, typeof content === 'number' ? '' : content);
    if (typeof content === 'number') truncateSync(file, content);
    return openedFileKind(file);
  };

  it('markdown and HTML by the name', async () => {
    expect(await kindOf('plan.md')).toBe('markdown');
    expect(await kindOf('PLAN.MARKDOWN')).toBe('markdown');
    expect(await kindOf('report.html')).toBe('html');
    expect(await kindOf('report.HTM')).toBe('html');
  });

  it('text by the name or the content; pictures, sound and video by the name', async () => {
    for (const name of ['main.ts', 'app.js', 'style.css', 'data.json', 'out.log', 'Makefile', '.gitignore', 'main.zig']) expect(await kindOf(name), name).toBe('text');
    expect(await kindOf('empty', '')).toBe('text');
    expect(await kindOf('latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe('text');
    // UTF-16 with its byte order mark, as Windows PowerShell writes it.
    expect(await kindOf('build', Buffer.from('\ufeffok\r\n', 'utf16le'))).toBe('text');
    expect(await kindOf('build', Buffer.from('ok\r\n', 'utf16le'))).toBeNull();
    for (const name of ['a.png', 'a.svg', 'a.mp3', 'a.mp4']) expect(await kindOf(name, BINARY), name).toBe('file');
  });

  it('null for fonts, wasm and unknown binaries', async () => {
    for (const name of ['a.ttf', 'a.woff2', 'a.wasm', 'a.zip', 'a.pdf', 'program']) expect(await kindOf(name, BINARY), name).toBeNull();
  });

  it('markdown too large to render as text, unless it is binary; no other limit', async () => {
    expect(await kindOf('big.md', MAX_MARKDOWN_BYTES)).toBe('markdown');
    expect(await kindOf('big.md', 'x'.repeat(MAX_MARKDOWN_BYTES + 1))).toBe('text');
    expect(await kindOf('big.md', MAX_MARKDOWN_BYTES + 1)).toBeNull();
    const huge = 1024 * 1024 * 1024;
    expect(await kindOf('big.log', huge)).toBe('text');
    expect(await kindOf('big.html', huge)).toBe('html');
    expect(await kindOf('big.mp4', huge)).toBe('file');
  });

  it('null for a folder and a missing file', async () => {
    mkdirSync(join(dir, 'folder.md'));
    expect(await openedFileKind(join(dir, 'folder.md'))).toBeNull();
    expect(await openedFileKind(join(dir, 'missing.md'))).toBeNull();
  });

  it.skipIf(windows)('null for a FIFO (never opened) and a file it may not read', async () => {
    execFileSync('mkfifo', [join(dir, 'pipe.log')]);
    expect(await openedFileKind(join(dir, 'pipe.log'))).toBeNull();
    if (process.getuid?.() !== 0) {
      for (const name of ['secret.txt', 'secret.md']) {
        writeFileSync(join(dir, name), 'x', { mode: 0o000 });
        expect(await openedFileKind(join(dir, name)), name).toBeNull();
      }
    }
  });
});
