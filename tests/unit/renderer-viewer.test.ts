// The window's viewer rules (src/renderer/viewer.ts): the strip's name, Open in Browser, the
// frame's sandbox per kind and what a change of the session's viewer does to its frame.
import { describe, expect, it } from 'vitest';
import type { Viewer } from '../../src/core/types';
import { failureBelongs, failureText, frameSandbox, isOwnPage, loadsAgain, opensInBrowser, revisionUrl, viewerChange, viewerLabel, viewerTooltip } from '../../src/renderer/viewer';

const diff = (extra: Partial<Viewer> = {}): Viewer => viewer({ kind: 'diff', target: 'Fix src/a.ts', ...extra });
const viewer = (extra: Partial<Viewer> = {}): Viewer => ({ kind: 'markdown', target: '/home/me/work/plan.md', js: false, revision: 1, line: null, column: null, ...extra });

describe('viewerLabel', () => {
  it('names a file by its base name, POSIX or Windows', () => {
    expect(viewerLabel(viewer())).toBe('plan.md');
    expect(viewerLabel(viewer({ kind: 'html', target: 'C:\\Users\\me\\report.html' }))).toBe('report.html');
    expect(viewerLabel(viewer({ kind: 'html', target: '\\\\server\\share\\out\\index.htm' }))).toBe('index.htm');
  });

  it('adds the line it was opened at', () => {
    expect(viewerLabel(viewer({ kind: 'text', target: '/r/src/main.ts', line: 42, column: 7 }))).toBe('main.ts:42');
    expect(viewerLabel(viewer({ line: 3 }))).toBe('plan.md:3');
    expect(viewerLabel(viewer({ kind: 'text', target: '/r/Makefile' }))).toBe('Makefile');
  });

  it('names a URL viewer by its URL', () => {
    expect(viewerLabel(viewer({ kind: 'url', target: 'http://127.0.0.1:3000/' }))).toBe('http://127.0.0.1:3000/');
  });

  it('names a diff by its whole title', () => {
    expect(viewerLabel(diff())).toBe('Fix src/a.ts');
    expect(viewerTooltip(diff())).toBe('Fix src/a.ts');
  });
});

describe('viewerTooltip', () => {
  it('gives the whole target and what a click does, where it does something', () => {
    expect(viewerTooltip(viewer())).toBe('/home/me/work/plan.md\nShow this file again');
    const text = viewer({ kind: 'text', target: '/r/src/main.ts' });
    expect(viewerTooltip(text)).toBe('/r/src/main.ts');
    expect(viewerTooltip({ ...text, line: 42, column: 7 })).toBe('/r/src/main.ts\nGo to line 42 again');
    expect(viewerTooltip(viewer({ kind: 'url', target: 'http://127.0.0.1:3000/' }))).toBe('http://127.0.0.1:3000/');
  });
});

describe('opensInBrowser', () => {
  it('offers Open in Browser for HTML files and URLs, not for markdown and other files', () => {
    expect(opensInBrowser(viewer())).toBe(false);
    expect(opensInBrowser(viewer({ kind: 'file', target: '/pic.svg' }))).toBe(false);
    expect(opensInBrowser(viewer({ kind: 'text', target: '/run.sh' }))).toBe(false);
    expect(opensInBrowser(diff())).toBe(false);
    expect(opensInBrowser(viewer({ kind: 'html', target: '/r.html' }))).toBe(true);
    expect(opensInBrowser(viewer({ kind: 'url', target: 'https://example.com/' }))).toBe(true);
  });
});

describe('frameSandbox', () => {
  it('gives a file page an opaque origin and popups, with scripts only with --js', () => {
    expect(frameSandbox(viewer())).toBe('allow-popups');
    expect(frameSandbox(viewer({ kind: 'html', target: '/r.html' }))).toBe('allow-popups');
    expect(frameSandbox(viewer({ kind: 'html', target: '/r.html', js: true }))).toBe('allow-popups allow-scripts');
    for (const kind of ['markdown', 'html'] as const) expect(frameSandbox(viewer({ kind, js: true }))).not.toContain('allow-same-origin');
  });

  it('lets the text page and the diff page run their scripts, in an opaque origin and without popups', () => {
    for (const own of [viewer({ kind: 'text', target: '/r/main.ts' }), diff()]) {
      expect(isOwnPage(own)).toBe(true);
      expect(frameSandbox(own)).toBe('allow-scripts');
    }
    expect(isOwnPage(viewer())).toBe(false);
  });

  it('lets a URL page keep its origin and run its scripts and forms', () => {
    expect(frameSandbox(viewer({ kind: 'url', target: 'http://localhost:5173/' })).split(' ').sort()).toEqual([
      'allow-forms',
      'allow-popups',
      'allow-same-origin',
      'allow-scripts',
    ]);
  });
});

describe('viewerChange', () => {
  it('opens, closes, or does nothing without a viewer on either side', () => {
    expect(viewerChange(null, null)).toBe('none');
    expect(viewerChange(null, viewer())).toBe('open');
    expect(viewerChange(viewer(), null)).toBe('close');
  });

  it('reloads the same page on a new revision and does nothing on the same one', () => {
    expect(viewerChange(viewer(), viewer({ revision: 2 }))).toBe('reload');
    expect(viewerChange(viewer(), viewer())).toBe('none');
  });

  it('replaces the frame for another target, kind or --js', () => {
    expect(viewerChange(viewer(), viewer({ target: '/home/me/work/other.md', revision: 1 }))).toBe('replace');
    const html = viewer({ kind: 'html', target: '/r.html' });
    expect(viewerChange(html, { ...html, js: true })).toBe('replace');
    expect(viewerChange(html, viewer({ kind: 'url', target: 'http://127.0.0.1/', revision: 5 }))).toBe('replace');
  });
});

describe('another diff', () => {
  it('keeps the frame whatever its title, and loads the page only after a failed load', () => {
    expect(viewerChange(diff(), diff({ target: 'Another title', revision: 2 }))).toBe('reload');
    expect(viewerChange(diff(), viewer())).toBe('replace');
    expect(loadsAgain(diff(), false)).toBe(false);
    expect(loadsAgain(diff(), true)).toBe(true);
  });
});

describe('loadsAgain', () => {
  it('loads a text page only for a line or after a failed load, any other page always', () => {
    const text = viewer({ kind: 'text', target: '/r/main.ts' });
    expect(loadsAgain(text, false)).toBe(false);
    expect(loadsAgain(text, true)).toBe(true);
    expect(loadsAgain({ ...text, line: 7 }, false)).toBe(true);
    expect(loadsAgain(viewer(), false)).toBe(true);
  });
});

describe('revisionUrl', () => {
  it('loads the opened file again under a new query, without a fragment', () => {
    expect(revisionUrl('mindal-view://abc/home/me/plan.md', 4)).toBe('mindal-view://abc/home/me/plan.md?r=4');
    expect(revisionUrl('mindal-view://abc/home/me/plan.md?r=3#top', 5)).toBe('mindal-view://abc/home/me/plan.md?r=5');
  });
});

describe('failureText', () => {
  it('names the URL and the error', () => {
    expect(failureText({ url: 'http://127.0.0.1:3000/', error: 'ERR_CONNECTION_REFUSED' })).toEqual({
      title: 'Could not show http://127.0.0.1:3000/',
      detail: 'ERR_CONNECTION_REFUSED',
    });
    expect(failureText({ url: 'http://x/', error: '' }).detail).toBe('The page did not load.');
  });
});

describe('failureBelongs', () => {
  it("takes a URL viewer's failure on its target's origin only", () => {
    const url = viewer({ kind: 'url', target: 'http://127.0.0.1:3000/' });
    expect(failureBelongs(url, 'http://127.0.0.1:3000/', 'http://127.0.0.1:3000/x')).toBe(true);
    // An earlier target's failure, on its way while the frame was replaced.
    expect(failureBelongs(url, 'http://127.0.0.1:3000/', 'http://127.0.0.1:1/')).toBe(false);
    expect(failureBelongs(url, null, 'not a url')).toBe(false);
  });

  it("takes a file viewer's failure with its frame's token only", () => {
    const file = viewer();
    const src = 'mindal-view://abc123/home/me/work/plan.md';
    expect(failureBelongs(file, src, 'mindal-view://abc123/home/me/work/other.md')).toBe(true);
    expect(failureBelongs(file, `${src}?r=2`, src)).toBe(true);
    expect(failureBelongs(file, src, 'mindal-view://old456/home/me/work/plan.md')).toBe(false);
    expect(failureBelongs(file, src, 'http://abc123/home/me/work/plan.md')).toBe(false);
    expect(failureBelongs(file, null, src)).toBe(false);
  });
});
