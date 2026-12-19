// The window's rules for viewer frames (`src/main/viewer-protocol.ts`): the scheme's privileges,
// which navigations a viewer frame may make, when a refused web link opens in the default browser,
// and which keys the app takes while a viewer frame has the keyboard focus.
import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_OPEN_WINDOW_MS,
  isViewerFrameUrl,
  opensExternally,
  shortcutForInput,
  VIEWER_SCHEME,
  VIEWER_SCHEME_PRIVILEGES,
  viewerNavigationAllowed,
  type InputLike,
  type OpenViewerInfo,
} from '../../src/main/viewer-protocol';

const TOKEN = '0123456789abcdef0123456789abcdef';
const viewers: OpenViewerInfo[] = [
  { kind: 'markdown', target: '/docs/plan.md' },
  { kind: 'url', target: 'http://127.0.0.1:3000/' },
];
const top = { nested: false };
const nested = { nested: true };

/** A key down as Electron's `before-input-event` gives it; `key` defaults to the code's letter. */
function input(code: string, mods: Partial<Pick<InputLike, 'shift' | 'control' | 'alt' | 'meta'>> = {}, extra: Partial<InputLike> = {}): InputLike {
  const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code.startsWith('Digit') ? code.slice(5) : code;
  return { type: 'keyDown', key, code, shift: false, control: false, alt: false, meta: false, ...mods, ...extra };
}

describe('the viewer scheme', () => {
  it('is mindal-view, standard, secure, with fetch, CORS and streams', () => {
    expect(VIEWER_SCHEME).toBe('mindal-view');
    expect(VIEWER_SCHEME_PRIVILEGES).toEqual({
      scheme: 'mindal-view',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    });
  });

  it('tells viewer frame URLs from others', () => {
    expect(isViewerFrameUrl(`mindal-view://${TOKEN}/plan.md`)).toBe(true);
    expect(isViewerFrameUrl('mindal-view:plan.md')).toBe(false);
    expect(isViewerFrameUrl('http://127.0.0.1:3000/')).toBe(false);
    expect(isViewerFrameUrl('not a url')).toBe(false);
  });
});

describe('viewerNavigationAllowed', () => {
  it("lets a viewer frame load the viewer scheme and an open URL viewer's origin, from about:blank too", () => {
    expect(viewerNavigationAllowed(`mindal-view://${TOKEN}/plan.md`, top, viewers)).toBe(true);
    // A link to another page in scope, or a stale token: the scheme's handler refuses unknown tokens.
    expect(viewerNavigationAllowed(`mindal-view://${TOKEN}/sub/details.html?r=2`, top, [])).toBe(true);
    expect(viewerNavigationAllowed('http://127.0.0.1:3000/', top, viewers)).toBe(true);
    // Another page of the same origin (a dev server's own link).
    expect(viewerNavigationAllowed('http://127.0.0.1:3000/about#team', top, viewers)).toBe(true);
    expect(viewerNavigationAllowed('about:blank', top, [])).toBe(true);
    expect(viewerNavigationAllowed('about:srcdoc', top, [])).toBe(true);
  });

  it('refuses other origins, schemes and URLs without an open URL viewer', () => {
    // Another port, host or scheme is another origin.
    expect(viewerNavigationAllowed('http://127.0.0.1:3001/', top, viewers)).toBe(false);
    expect(viewerNavigationAllowed('http://localhost:3000/', top, viewers)).toBe(false);
    expect(viewerNavigationAllowed('https://127.0.0.1:3000/', top, viewers)).toBe(false);
    // A file page's web link: no URL viewer shows that origin.
    expect(viewerNavigationAllowed('https://example.com/', top, viewers)).toBe(false);
    // Once the URL viewer closed, its origin is refused too.
    expect(viewerNavigationAllowed('http://127.0.0.1:3000/', top, [viewers[0]!])).toBe(false);
    // A file viewer's target is a path, never an origin.
    expect(viewerNavigationAllowed('file:///docs/plan.md', top, viewers)).toBe(false);
    for (const url of ['file:///etc/passwd', 'data:text/html,<p>x', 'blob:http://127.0.0.1:3000/x', 'javascript:alert(1)', 'ftp://x/', 'mindal-view:plan.md', 'nonsense']) {
      expect(viewerNavigationAllowed(url, top, viewers), url).toBe(false);
    }
  });

  it("lets a page's own nested frames load the web, data and blob URLs, never local files", () => {
    expect(viewerNavigationAllowed('https://www.youtube.com/embed/x', nested, [])).toBe(true);
    expect(viewerNavigationAllowed('http://example.com/', nested, [])).toBe(true);
    expect(viewerNavigationAllowed('data:text/html,<p>x', nested, [])).toBe(true);
    expect(viewerNavigationAllowed('blob:http://127.0.0.1:3000/x', nested, [])).toBe(true);
    expect(viewerNavigationAllowed(`mindal-view://${TOKEN}/frame.html`, nested, [])).toBe(true);
    expect(viewerNavigationAllowed('file:///etc/passwd', nested, [])).toBe(false);
    expect(viewerNavigationAllowed('javascript:alert(1)', nested, [])).toBe(false);
  });
});

describe('opensExternally', () => {
  const now = 50_000;

  it('opens a web URL only right after the user input', () => {
    expect(opensExternally('https://example.com/', now - 100, now)).toBe(true);
    expect(opensExternally('http://127.0.0.1:3001/', now, now)).toBe(true);
    expect(opensExternally('https://example.com/', now - EXTERNAL_OPEN_WINDOW_MS, now)).toBe(true);
    // A page's own redirect, long after any input (or with none at all).
    expect(opensExternally('https://example.com/', now - EXTERNAL_OPEN_WINDOW_MS - 1, now)).toBe(false);
    expect(opensExternally('https://example.com/', -Infinity, now)).toBe(false);
    // A clock that went back counts as no recent input.
    expect(opensExternally('https://example.com/', now + 10, now)).toBe(false);
  });

  it('never opens other schemes, even right after input', () => {
    for (const url of ['file:///etc/passwd', 'mailto:a@b.c', 'javascript:alert(1)', `mindal-view://${TOKEN}/x.html`, 'about:blank', 'nonsense']) {
      expect(opensExternally(url, now, now), url).toBe(false);
    }
  });

  it("opens a file page's web link refused by the frame rules only with recent input", () => {
    const link = 'https://example.com/docs';
    expect(viewerNavigationAllowed(link, top, viewers)).toBe(false);
    expect(opensExternally(link, now - 200, now)).toBe(true);
    expect(opensExternally(link, now - 5000, now)).toBe(false);
  });
});

describe('shortcutForInput', () => {
  it("matches the shortcut table's keys on macOS, pane keys always", () => {
    expect(shortcutForInput(input('KeyW', { meta: true }), 'darwin', false)).toEqual({ command: 'session.close' });
    expect(shortcutForInput(input('KeyT', { meta: true }), 'darwin', false)).toEqual({ command: 'session.new' });
    expect(shortcutForInput(input('BracketRight', { meta: true, shift: true }, { key: '}' }), 'darwin', false)).toEqual({ command: 'session.next' });
    expect(shortcutForInput(input('Digit3', { meta: true }), 'darwin', false)).toEqual({ command: 'session.number', number: 3 });
    expect(shortcutForInput(input('Equal', { meta: true }, { key: '=' }), 'darwin', false)).toEqual({ command: 'view.zoomIn' });
    expect(shortcutForInput(input('ArrowRight', { meta: true, alt: true }, { key: 'ArrowRight' }), 'darwin', false)).toEqual({ command: 'pane.next' });
  });

  it('matches Ctrl+Shift keys off macOS; the pane keys only while a split is shown', () => {
    expect(shortcutForInput(input('KeyW', { control: true, shift: true }, { key: 'W' }), 'linux', false)).toEqual({ command: 'session.close' });
    expect(shortcutForInput(input('Tab', { control: true }, { key: 'Tab' }), 'win32', false)).toEqual({ command: 'session.next' });
    expect(shortcutForInput(input('Digit2', { alt: true }), 'win32', false)).toEqual({ command: 'session.number', number: 2 });
    const altRight = input('ArrowRight', { alt: true }, { key: 'ArrowRight' });
    expect(shortcutForInput(altRight, 'linux', false)).toBeNull();
    expect(shortcutForInput(altRight, 'linux', true)).toEqual({ command: 'pane.next' });
    // Ctrl+W alone belongs to the page (as to a program in the terminal).
    expect(shortcutForInput(input('KeyW', { control: true }), 'linux', false)).toBeNull();
  });

  it('leaves copy, paste, reload, developer tools, quit and plain keys to the page and the menu', () => {
    for (const code of ['KeyC', 'KeyV', 'KeyR', 'KeyQ']) expect(shortcutForInput(input(code, { meta: true }), 'darwin', false), code).toBeNull();
    expect(shortcutForInput(input('KeyI', { meta: true, alt: true }), 'darwin', false)).toBeNull();
    for (const code of ['KeyC', 'KeyV', 'KeyR', 'KeyI', 'KeyQ']) {
      expect(shortcutForInput(input(code, { control: true, shift: true }, { key: code.slice(3) }), 'linux', false), code).toBeNull();
    }
    expect(shortcutForInput(input('KeyA'), 'darwin', false)).toBeNull();
    expect(shortcutForInput(input('Tab', {}, { key: 'Tab' }), 'linux', true)).toBeNull();
  });

  it('matches key downs only, not key ups or a composition', () => {
    expect(shortcutForInput(input('KeyW', { meta: true }, { type: 'rawKeyDown' }), 'darwin', false)).toEqual({ command: 'session.close' });
    expect(shortcutForInput(input('KeyW', { meta: true }, { type: 'keyUp' }), 'darwin', false)).toBeNull();
    expect(shortcutForInput(input('KeyW', { meta: true }, { type: 'char' }), 'darwin', false)).toBeNull();
    expect(shortcutForInput(input('KeyW', { meta: true }, { isComposing: true }), 'darwin', false)).toBeNull();
  });
});
