// What the viewer's scheme serves for a text viewer: the page with its CSP and start data, and the
// answers its script asks for, on real files; the page's `TextFile` against these answers.
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DARK_THEME, LIGHT_THEME, type TerminalTheme } from '../../src/core/terminal-theme';
import { viewerFileUrl, viewerResponse, type FileViewerEntry, type ViewerRequestOptions, type ViewerResponse } from '../../src/core/viewer';
import { MAX_RANGE_BYTES, stopCounting, textAnswer, textLook, textPage, textPageCsp } from '../../src/core/viewer-text';
import type { TextPageStart } from '../../src/viewer-page/page-data';
import { TextFile, type FileInfo, type TextRequests } from '../../src/viewer-page/text-file';

const windows = process.platform === 'win32';
const FONT = { family: 'Menlo, monospace', size: 13 };
const TOKEN = 'tok123';

let root: string;
let file: string;
let entry: FileViewerEntry;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-text-')));
  file = join(root, 'proj', 'main.ts');
  mkdirSync(join(root, 'proj'));
  writeFileSync(file, 'one\ntwo\nthree\n');
  writeFileSync(join(root, 'proj', 'secret.ts'), 'secret');
  entry = { token: TOKEN, kind: 'text', file, scope: null, js: false };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The answer to a request of the page's own URL (`?info`), or of another path with it. */
function ask(query = '', options: ViewerRequestOptions = {}, theme: TerminalTheme = DARK_THEME, url = viewerFileUrl(TOKEN, file)): Promise<ViewerResponse> {
  return viewerResponse(entry, url + query, theme, options);
}

const bodyOf = (r: ViewerResponse): Buffer => r.body as Buffer;
const textOf = (r: ViewerResponse): string => bodyOf(r).toString('utf8');
const jsonOf = (r: ViewerResponse): unknown => JSON.parse(textOf(r));
const askJson = async (query: string): Promise<unknown> => jsonOf(await ask(query));

/** The start data of a page, as its script reads it. */
function startOf(page: string): TextPageStart {
  return JSON.parse(/<script type="application\/json" id="start">(.*?)<\/script>/s.exec(page)![1]!) as TextPageStart;
}

const start = (extra: Partial<TextPageStart> = {}): TextPageStart => ({ name: 'main.ts', line: null, column: null, look: textLook(DARK_THEME, FONT), ...extra });

describe('the page', () => {
  it('runs only the script with its nonce, which reaches only its own viewer', async () => {
    const r = await ask();
    const nonce = /<script nonce="([^"]+)">/.exec(textOf(r))![1]!;
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    expect(r.headers['Content-Security-Policy']).toBe(textPageCsp(TOKEN, nonce));
    expect(textPageCsp(TOKEN, nonce).split('; ')).toEqual([
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      'connect-src mindal-view://tok123',
      "base-uri 'none'",
      "form-action 'none'",
      'sandbox allow-scripts',
    ]);
    expect(textOf(r)).toContain(`<style nonce="${nonce}">`);
  });

  it('has a new nonce each time', async () => {
    const nonces = new Set<string>();
    for (let i = 0; i < 3; i++) nonces.add(/nonce="([^"]+)"/.exec(textOf(await ask()))![1]!);
    expect(nonces.size).toBe(3);
  });

  it('starts with the name, the position and the look, never with the text', async () => {
    const page = textOf(await ask('?r=2', { position: { line: 42, column: 7 }, font: FONT }));
    expect(startOf(page)).toEqual({ name: 'main.ts', line: 42, column: 7, look: textLook(DARK_THEME, FONT) });
    expect(page).toContain('<title>main.ts</title>');
    expect(page).not.toContain('three');
    expect(startOf(textOf(await ask()))).toMatchObject({ line: null, column: null });
  });

  it('takes names and fonts with markup in them as data', () => {
    const name = '</script><script>alert(1)</script><!--.ts';
    const look = textLook(DARK_THEME, { family: '</style></script><b>', size: 13 });
    const page = textPage(start({ name, look }), 'abc');
    expect(startOf(page)).toEqual(start({ name, look }));
    expect(page).not.toContain('alert(1)</script>');
    expect(page.match(/<\/script>/g)).toHaveLength(2);
    expect(page.match(/<\/style>/g)).toHaveLength(1);
  });

  it('is the text page for a markdown name too, and comes while the file is missing', async () => {
    file = join(root, 'proj', 'big.md');
    entry = { ...entry, file };
    expect(startOf(textOf(await ask())).name).toBe('big.md');
  });
});

describe('the look', () => {
  it('has the bright ANSI colours on a dark background and the normal ones on a light one', () => {
    expect(textLook(DARK_THEME, FONT)).toMatchObject({
      scheme: 'dark',
      colors: { background: '#1e1e1e', foreground: '#cccccc', selection: '#264f78', magenta: '#ad7fa8', green: '#8ae234' },
      fontFamily: FONT.family,
      fontSize: 13,
    });
    expect(textLook(LIGHT_THEME, FONT)).toMatchObject({ scheme: 'light', colors: { background: '#ffffff', magenta: '#bc05bc', green: '#00bc00' } });
  });

  it('colours the page and comes with the info', async () => {
    const page = textOf(await ask('', {}, LIGHT_THEME));
    expect(page).toContain('color-scheme: light');
    expect(page).toContain('--magenta: #bc05bc;');
    expect(page).toMatch(/\.hljs-keyword,[^{]*\{ color: var\(--magenta\); \}/);
    expect(jsonOf(await ask('?info', { font: FONT }, LIGHT_THEME))).toMatchObject({ look: textLook(LIGHT_THEME, FONT) });
  });
});

describe('the file served', () => {
  it('is the opened one alone', async () => {
    const neighbour = viewerFileUrl(TOKEN, join(root, 'proj', 'secret.ts'));
    const own = viewerFileUrl(TOKEN, file);
    for (const query of ['', '?info', '?from=0&to=6', '?lineAt=1', '?offsetOf=1']) {
      for (const url of [neighbour, `${own}/../secret.ts`, `${own}/..%2Fsecret.ts`, viewerFileUrl(TOKEN, join(root, 'proj'))]) {
        const r = await ask(query, {}, DARK_THEME, url);
        expect(r.status, url + query).toBe(403);
        expect(textOf(r)).not.toContain('<script');
      }
    }
    // The scope of an entry changes nothing.
    entry = { ...entry, scope: join(root, 'proj') };
    expect((await ask('?from=0&to=6', {}, DARK_THEME, neighbour)).status).toBe(403);
  });

  it.skipIf(windows)('may be opened by a symbolic link; another link to it is not served', async () => {
    const link = join(root, 'link.ts');
    symlinkSync(file, link);
    expect((await ask('?info', {}, DARK_THEME, viewerFileUrl(TOKEN, link))).status).toBe(403);
    file = link;
    entry = { ...entry, file };
    expect(textOf(await ask('?from=0&to=3'))).toBe('one');
  });

  it('is not served for a closed viewer or another token', async () => {
    expect((await viewerResponse(undefined, `${viewerFileUrl(TOKEN, file)}?info`, DARK_THEME)).status).toBe(404);
    expect((await ask('?info', {}, DARK_THEME, viewerFileUrl('other', file))).status).toBe(404);
  });

  it('may be missing, or a folder: null for the info, 404 for the rest', async () => {
    rmSync(file);
    const check = async (): Promise<void> => {
      const info = await ask('?info');
      expect([info.status, jsonOf(info)]).toEqual([200, null]);
      for (const query of ['?from=0&to=3', '?lineAt=3', '?offsetOf=2']) expect((await ask(query)).status).toBe(404);
    };
    await check();
    mkdirSync(file);
    await check();
  });
});

describe('?info', () => {
  it('tells the size, the time, the identity and the encoding', async () => {
    utimesSync(file, 1000, 1000.25);
    const info = (await askJson('?info')) as FileInfo;
    expect(info).toMatchObject({ size: 14, mtimeMs: 1_000_250, encoding: 'utf-8' });
    expect(info.ino).toMatch(/^\d+$/);
    appendFileSync(file, 'four\n');
    expect(await askJson('?info')).toMatchObject({ size: 19, ino: info.ino });
    // Another file renamed over it, both existing at once.
    writeFileSync(`${file}.new`, 'new');
    renameSync(`${file}.new`, file);
    expect(((await askJson('?info')) as FileInfo).ino).not.toBe(info.ino);
  });

  it('tells UTF-16 by the byte order mark', async () => {
    for (const [bytes, encoding] of [
      [[0xff, 0xfe, 0x61, 0], 'utf-16le'],
      [[0xfe, 0xff, 0, 0x61], 'utf-16be'],
      [[0xef, 0xbb, 0xbf, 0x61], 'utf-8'],
      [[0xff], 'utf-8'],
      [[], 'utf-8'],
    ] as const) {
      writeFileSync(file, Buffer.from(bytes));
      expect(await askJson('?info')).toMatchObject({ encoding, size: bytes.length });
    }
  });
});

describe('?from&to', () => {
  it('gives those bytes, fewer at the end of the file', async () => {
    const r = await ask('?from=4&to=7');
    expect([r.status, r.headers['Content-Type'], textOf(r)]).toEqual([200, 'application/octet-stream', 'two']);
    expect(textOf(await ask('?from=8&to=100'))).toBe('three\n');
    expect(textOf(await ask('?from=14&to=20'))).toBe('');
    expect(textOf(await ask('?from=50&to=60'))).toBe('');
    expect(textOf(await ask('?from=3&to=3'))).toBe('');
  });

  it('refuses more than the limit and what is no range', async () => {
    truncateSync(file, MAX_RANGE_BYTES + 10);
    expect(bodyOf(await ask(`?from=10&to=${MAX_RANGE_BYTES + 10}`))).toHaveLength(MAX_RANGE_BYTES);
    for (const query of [`?from=0&to=${MAX_RANGE_BYTES + 1}`, '?from=5&to=4', '?from=-1&to=4', '?from=0', '?to=4', '?from=a&to=4', '?from=0&to=1e3']) {
      expect((await ask(query)).status, query).toBe(400);
    }
  });
});

describe('counting lines', () => {
  /** An answer with the file read in pieces of a few bytes. */
  const count = async (query: string, pieceBytes: number): Promise<unknown> =>
    JSON.parse((await textAnswer({ token: TOKEN, file: Promise.resolve(file), query: new URLSearchParams(query), start: start() }, pieceBytes)).body.toString());

  it('tells the line breaks before a byte and where a line starts, whatever the piece', async () => {
    writeFileSync(file, 'a\r\n\nжук\nlast');
    for (const piece of [1, 2, 3, 5, 100]) {
      const breaks = [];
      for (const byte of [0, 2, 3, 4, 10, 11, 15]) breaks.push(await count(`lineAt=${byte}`, piece));
      expect(breaks).toEqual([0, 0, 1, 2, 2, 3, 3]);
      const places = [];
      for (const line of [1, 2, 3, 4, 5, 99]) places.push(await count(`offsetOf=${line}`, piece));
      const last = { line: 4, offset: 11 };
      expect(places).toEqual([{ line: 1, offset: 0 }, { line: 2, offset: 3 }, { line: 3, offset: 4 }, last, last, last]);
    }
  });

  it('starts no line after a line break at the end, and has line 1 in an empty file', async () => {
    expect(await askJson('?offsetOf=4')).toEqual({ line: 3, offset: 8 });
    writeFileSync(file, '\n');
    expect(await askJson('?offsetOf=2')).toEqual({ line: 1, offset: 0 });
    writeFileSync(file, '');
    expect(await askJson('?offsetOf=2')).toEqual({ line: 1, offset: 0 });
    expect(await askJson('?lineAt=0')).toBe(0);
  });

  it('knows the line breaks of UTF-16', async () => {
    // U+0A0A and U+010A, U+0A01 hold the byte of a line break, but are none.
    const text = '\ufeffa\n\u0a0a\u010a\u0a01\nb';
    const le = Buffer.from(text, 'utf16le');
    for (const bytes of [le, Buffer.from(le).swap16()]) {
      writeFileSync(file, bytes);
      for (const piece of [1, 3, 4, 100]) {
        expect(await count(`lineAt=${le.length}`, piece)).toBe(2);
        expect(await count('offsetOf=2', piece)).toEqual({ line: 2, offset: 6 });
        expect(await count('offsetOf=9', piece)).toEqual({ line: 3, offset: 14 });
      }
    }
  });

  it('is unknown past the end of the file, and refuses what is no number', async () => {
    expect(await askJson('?lineAt=14')).toBe(3);
    expect(await askJson('?lineAt=15')).toBeNull();
    for (const query of ['?lineAt=-1', '?lineAt=', '?offsetOf=0', '?offsetOf=x']) expect((await ask(query)).status, query).toBe(400);
  });

  it('stops when the viewer closes or asks again, from the request on; another viewer goes on', async () => {
    writeFileSync(file, 'line\n'.repeat(4000));
    const slow = (token: string, query: string): Promise<unknown> =>
      textAnswer({ token, file: Promise.resolve(file), query: new URLSearchParams(query), start: start() }, 8).then((r) => JSON.parse(r.body.toString()));
    const other = slow('other', 'lineAt=20000');
    const older = slow(TOKEN, 'lineAt=20000');
    const newer = slow(TOKEN, 'offsetOf=4000');
    expect(await older).toBeNull();
    expect(await newer).toEqual({ line: 4000, offset: 19_995 });
    const closed = slow(TOKEN, 'lineAt=20000');
    stopCounting(TOKEN);
    expect(await closed).toBeNull();
    expect(await other).toBe(4000);
    expect(await count('lineAt=20000', 1000)).toBe(4000);
  });

  it('stops from the request of the scheme on, before the path is resolved', async () => {
    // The older request's path is resolved after the newer one's.
    let resolveOlder = (): void => undefined;
    const held = new Promise<void>((resolve) => (resolveOlder = resolve));
    const older = ask('?lineAt=14', { realpath: (path) => held.then(() => path) });
    expect(await askJson('?lineAt=8')).toBe(2);
    const newer = askJson('?offsetOf=3');
    resolveOlder();
    expect(jsonOf(await older)).toBeNull();
    expect(await newer).toEqual({ line: 3, offset: 8 });
    const closed = askJson('?lineAt=14');
    stopCounting(TOKEN);
    expect(await closed).toBeNull();
  });
});

describe('the page’s TextFile over these answers', () => {
  const requests: TextRequests = {
    info: async () => {
      const r = await ask('?info');
      return r.status === 404 ? 'closed' : (jsonOf(r) as FileInfo | null);
    },
    bytes: async (from, to) => {
      const r = await ask(`?from=${from}&to=${to}`);
      return r.status === 404 ? null : bodyOf(r);
    },
    lineAt: async (byte) => (await askJson(`?lineAt=${byte}`)) as number | null,
    offsetOf: async (line) => (await askJson(`?offsetOf=${line}`)) as { line: number; offset: number } | null,
  };
  const lines = (from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join('');

  async function open(options: { log?: boolean; line?: number }): Promise<{ held: TextFile; shown(): string[] }> {
    const held = new TextFile({ requests, log: options.log ?? false, line: options.line ?? null, changed: () => undefined, maxLines: 4, pieceBytes: 10 });
    await held.poll();
    const { rows } = held;
    await expect.poll(() => held.numberOf(rows.firstLine)).not.toBeNull();
    return { held, shown: () => Array.from({ length: held.rows.length }, (_, row) => `${held.numberOf(held.rows.lineOf(row))}:${held.rows.text(row)}`) };
  }

  it('follows a log over the limit, also deleted and written again', async () => {
    writeFileSync(file, lines(1, 40));
    const { held, shown } = await open({ log: true });
    expect(shown()).toEqual(['37:line 37', '38:line 38', '39:line 39', '40:line 40']);
    appendFileSync(file, lines(41, 42));
    await held.poll();
    expect(shown()).toEqual(['39:line 39', '40:line 40', '41:line 41', '42:line 42']);
    rmSync(file);
    await held.poll();
    expect([held.missing, shown().length]).toEqual([true, 4]);
    writeFileSync(file, 'new\n');
    await held.poll();
    expect([held.missing, shown()]).toEqual([false, ['1:new']]);
  });

  it('holds the part around a line, in UTF-16 too', async () => {
    for (const encoding of ['utf8', 'utf16le'] as const) {
      writeFileSync(file, Buffer.from(`\ufeff${lines(1, 40)}`, encoding));
      const { shown } = await open({ line: 20 });
      expect(shown()).toEqual(['18:line 18', '19:line 19', '20:line 20', '21:line 21']);
    }
  });
});
