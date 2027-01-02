// What the viewer's scheme serves for a diff viewer: the page with its policy, and what its script
// asks for. The page itself runs in the E2E.
import { describe, expect, it } from 'vitest';
import { DARK_THEME, LIGHT_THEME, type TerminalTheme } from '../../src/core/terminal-theme';
import { viewerEntryUrl, viewerResponse, type DiffViewerEntry, type ViewerRequestOptions } from '../../src/core/viewer';
import { textLook } from '../../src/core/viewer-text';
import { diffPageCsp } from '../../src/diff-view/page';

const FONT = { family: 'Menlo, monospace', size: 13 };
const DIFF = 'diff --git a/é.html b/é.html\n--- a/é.html\n+++ b/é.html\n@@ -1 +1 @@\n-<b>old</b>\n+</script><script>alert(1)</script>\n';
const entry: DiffViewerEntry = { token: 'tok123', kind: 'diff', title: 'Changes', diff: DIFF, revision: 3 };
const PAGE = viewerEntryUrl(entry);

interface Answer {
  status: number;
  headers: Record<string, string>;
  text: string;
}

async function ask(url = PAGE, changes: Partial<DiffViewerEntry> = {}, theme: TerminalTheme = DARK_THEME, options: ViewerRequestOptions = { font: FONT }): Promise<Answer> {
  const { status, headers, body } = await viewerResponse({ ...entry, ...changes }, url, theme, options);
  return { status, headers, text: (body as Buffer).toString('utf8') };
}

const startOf = (page: string): unknown => JSON.parse(/<script type="application\/json" id="start">(.*?)<\/script>/s.exec(page)![1]!);

describe('the page of a diff', () => {
  it('has one URL under its token', () => {
    expect(PAGE).toBe('mindal-view://tok123/diff');
  });

  it('runs only the script with its nonce, which reaches only its own viewer', async () => {
    const page = await ask();
    const nonce = /<script nonce="([^"]+)">/.exec(page.text)![1]!;
    expect(page.status).toBe(200);
    expect(page.headers).toMatchObject({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    expect(page.headers['Content-Security-Policy']).toBe(diffPageCsp('mindal-view://tok123', nonce));
    expect(diffPageCsp('mindal-view://tok123', nonce).split('; ')).toEqual([
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'unsafe-inline'",
      'connect-src mindal-view://tok123',
      "base-uri 'none'",
      "form-action 'none'",
      'sandbox allow-scripts',
    ]);
    expect((await ask()).text).not.toContain(nonce);
  });

  it('starts with the revision and the look in the theme and the font, never with the diff', async () => {
    const { text } = await ask(PAGE, {}, LIGHT_THEME);
    expect(startOf(text)).toEqual({ revision: 3, look: textLook(LIGHT_THEME, FONT) });
    expect(text).toContain('color-scheme: light;');
    expect(text).toContain(`--background: ${LIGHT_THEME.background};`);
    expect(text).not.toContain('alert(1)');
  });

  it('takes a title and a font with markup in them as data', async () => {
    const markup = '</title></script><script>alert(2)</script><!-- &lt;';
    const { text } = await ask(PAGE, { title: markup }, DARK_THEME, { font: { family: markup, size: 13 } });
    expect(text).toContain('<title>&lt;/title>&lt;/script>&lt;script>alert(2)&lt;/script>&lt;!-- &amp;lt;</title>');
    expect(startOf(text)).toMatchObject({ look: { fontFamily: markup } });
    // The start data's element and the page's script.
    expect(text.match(/<script/g)).toHaveLength(2);
    expect(text.match(/<\/script/g)).toHaveLength(2);
  });
});

describe('what the page asks for', () => {
  it('?info: the revision and the look, in the theme and the font of now', async () => {
    const info = await ask(`${PAGE}?info`, { revision: 4 }, LIGHT_THEME, { font: { family: 'Courier', size: 17 } });
    expect(info.status).toBe(200);
    expect(info.headers).toMatchObject({ 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    expect(JSON.parse(info.text)).toEqual({ revision: 4, look: textLook(LIGHT_THEME, { family: 'Courier', size: 17 }) });
  });

  it('?diff: the text as it was given, as plain text', async () => {
    const diff = await ask(`${PAGE}?diff`);
    expect(diff.status).toBe(200);
    expect(diff.headers).toMatchObject({ 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    expect(diff.text).toBe(DIFF);
  });

  it('nothing at any other path, under another token or once closed', async () => {
    for (const path of ['/', '/diff/', '/diff/x', '/etc/hosts', '/C:/Windows/win.ini', '/diff/../etc/hosts?diff']) {
      const answer = await ask(`mindal-view://tok123${path}`);
      expect(answer.status, path).toBe(404);
      expect(answer.text, path).not.toContain('alert(1)');
    }
    expect((await ask('mindal-view://tok124/diff?diff')).status).toBe(404);
    expect((await viewerResponse(undefined, `${PAGE}?diff`, DARK_THEME)).status).toBe(404);
  });
});
