// The window's rules for viewer frames (`src/main/viewer-protocol.ts`): the scheme's privileges,
// which navigations a viewer frame may make, when a refused web link opens in the default browser,
// which keys the app takes while a viewer frame has the keyboard focus, and which session a viewer
// frame's failed load belongs to; the window's `VIEWER_CHANNEL` messages checked.
import { describe, expect, it } from 'vitest';
import { viewerFrameName, viewerMessage } from '../../src/preload/messages';
import {
  EXTERNAL_OPEN_WINDOW_MS,
  ExternalOpens,
  failedViewerSessions,
  opensExternally,
  shortcutForInput,
  VIEWER_SCHEME,
  VIEWER_SCHEME_PRIVILEGES,
  viewerFramesOf,
  viewerNavigationAllowed,
  type InputLike,
  type OpenViewerInfo,
} from '../../src/main/viewer-protocol';

const TOKEN = '0123456789abcdef0123456789abcdef';
const viewers: OpenViewerInfo[] = [
  { kind: 'markdown', target: '/docs/plan.md' },
  { kind: 'url', target: 'http://127.0.0.1:3000/' },
];
const DEV = 'http://127.0.0.1:3000/';
const FILE_PAGE = `mindal-view://${TOKEN}/report.html`;
/** A viewer frame before its first load, and one showing a page of the URL viewer's origin. */
const top = { nested: false, current: 'about:blank' };
const onDev = { nested: false, current: `${DEV}about` };
const nested = { nested: true, current: 'about:blank' };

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
});

describe('viewerNavigationAllowed', () => {
  it('lets a viewer frame load the viewer scheme, about:blank and about:srcdoc from anywhere', () => {
    for (const frame of [top, onDev, { nested: false, current: FILE_PAGE }]) {
      expect(viewerNavigationAllowed(`mindal-view://${TOKEN}/plan.md`, frame, viewers)).toBe(true);
      // A link to another page in scope, or a stale token: the scheme's handler refuses unknown tokens.
      expect(viewerNavigationAllowed(`mindal-view://${TOKEN}/sub/details.html?r=2`, frame, [])).toBe(true);
      expect(viewerNavigationAllowed('about:blank', frame, [])).toBe(true);
      expect(viewerNavigationAllowed('about:srcdoc', frame, [])).toBe(true);
    }
  });

  it("lets a frame that shows nothing yet load an open URL viewer's origin", () => {
    expect(viewerNavigationAllowed(DEV, top, viewers)).toBe(true);
    expect(viewerNavigationAllowed(DEV, { nested: false, current: '' }, viewers)).toBe(true);
    expect(viewerNavigationAllowed(`${DEV}about#team`, top, viewers)).toBe(true);
  });

  it('lets a frame on a URL viewer\'s origin stay on it: its links, its reloads and its redirects', () => {
    expect(viewerNavigationAllowed(`${DEV}login`, onDev, viewers)).toBe(true);
    expect(viewerNavigationAllowed(DEV, onDev, viewers)).toBe(true);
    // A redirect: the frame still shows the page it navigates away from.
    expect(viewerNavigationAllowed(`${DEV}home?after=login`, onDev, viewers)).toBe(true);
  });

  it("refuses a link or a redirect that leaves the frame's origin, even to another open URL viewer's", () => {
    const other: OpenViewerInfo[] = [...viewers, { kind: 'url', target: 'http://127.0.0.1:4000/' }];
    expect(viewerNavigationAllowed('http://127.0.0.1:4000/', onDev, other)).toBe(false);
    expect(viewerNavigationAllowed('https://login.example.com/?next=x', onDev, other)).toBe(false);
    expect(viewerNavigationAllowed('http://localhost:3000/', onDev, viewers)).toBe(false);
  });

  it("never lets a file page's frame onto the web, even while another session shows that origin", () => {
    const filePage = { nested: false, current: FILE_PAGE };
    expect(viewerNavigationAllowed(DEV, filePage, viewers)).toBe(false);
    expect(viewerNavigationAllowed(`${DEV}about`, filePage, viewers)).toBe(false);
    expect(viewerNavigationAllowed('https://example.com/', filePage, viewers)).toBe(false);
  });

  it('refuses other origins, schemes and URLs without an open URL viewer', () => {
    // Another port, host or scheme is another origin.
    expect(viewerNavigationAllowed('http://127.0.0.1:3001/', top, viewers)).toBe(false);
    expect(viewerNavigationAllowed('http://localhost:3000/', top, viewers)).toBe(false);
    expect(viewerNavigationAllowed('https://127.0.0.1:3000/', top, viewers)).toBe(false);
    // A web link no URL viewer shows.
    expect(viewerNavigationAllowed('https://example.com/', top, viewers)).toBe(false);
    // Once the URL viewer closed, its origin is refused too, also to a frame still on it.
    expect(viewerNavigationAllowed(DEV, top, [viewers[0]!])).toBe(false);
    expect(viewerNavigationAllowed(`${DEV}next`, onDev, [viewers[0]!])).toBe(false);
    // A file viewer's target is a path, never an origin.
    expect(viewerNavigationAllowed('file:///docs/plan.md', top, viewers)).toBe(false);
    for (const url of ['file:///etc/passwd', 'data:text/html,<p>x', 'blob:http://127.0.0.1:3000/x', 'javascript:alert(1)', 'ftp://x/', 'mindal-view:plan.md', 'nonsense']) {
      expect(viewerNavigationAllowed(url, top, viewers), url).toBe(false);
      expect(viewerNavigationAllowed(url, onDev, viewers), url).toBe(false);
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
    expect(viewerNavigationAllowed(link, { nested: false, current: FILE_PAGE }, viewers)).toBe(false);
    expect(opensExternally(link, now - 200, now)).toBe(true);
    expect(opensExternally(link, now - 5000, now)).toBe(false);
  });
});

describe('ExternalOpens', () => {
  const now = 50_000;

  it('opens nothing without input, and one web URL per input', () => {
    const opens = new ExternalOpens();
    expect(opens.take('https://example.com/', now)).toBe(false);
    opens.input(now - 100);
    // A page looping `window.open` after one click: the first opens, the rest are dropped.
    expect(opens.take('https://example.com/1', now)).toBe(true);
    expect(opens.take('https://example.com/2', now)).toBe(false);
    expect(opens.take('https://example.com/3', now + 10)).toBe(false);
    // The next click opens one again.
    opens.input(now + 20);
    expect(opens.take('https://example.com/4', now + 30)).toBe(true);
  });

  it('keeps the input for a later web URL when a URL it is asked about does not open', () => {
    const opens = new ExternalOpens();
    opens.input(now);
    expect(opens.take('file:///etc/passwd', now)).toBe(false);
    expect(opens.take('https://example.com/', now + 10)).toBe(true);
  });

  it('lets an input expire', () => {
    const opens = new ExternalOpens();
    opens.input(now);
    expect(opens.take('https://example.com/', now + EXTERNAL_OPEN_WINDOW_MS + 1)).toBe(false);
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

describe('viewerFramesOf', () => {
  const frames = [
    { url: `mindal-view://${TOKEN}/docs/plan.md`, name: viewerFrameName('s_d') },
    { url: 'http://127.0.0.1:3000/a', name: viewerFrameName('s_a') },
    { url: 'http://127.0.0.1:3000/renamed', name: 'renamed' },
    { url: 'http://127.0.0.1:3000/b', name: viewerFrameName('s_other') },
  ];

  it("finds a file viewer's frames by its token", () => {
    expect(viewerFramesOf({ session: 's_d', kind: 'markdown', target: '/docs/plan.md', token: TOKEN }, frames)).toEqual([frames[0]]);
    expect(viewerFramesOf({ session: 's_d', kind: 'markdown', target: '/docs/plan.md', token: 'other' }, frames)).toEqual([]);
    expect(viewerFramesOf({ session: 's_d', kind: 'html', target: '/docs/r.html', token: null }, frames)).toEqual([]);
  });

  it("finds a URL viewer's frame by its name, else the frames of its origin no viewer's name marks", () => {
    expect(viewerFramesOf({ session: 's_a', kind: 'url', target: 'http://127.0.0.1:3000/', token: null }, frames)).toEqual([frames[1]]);
    // Its frame renamed by its page: the unmarked frame of the origin, never another viewer's.
    expect(viewerFramesOf({ session: 's_b', kind: 'url', target: 'http://127.0.0.1:3000/', token: null }, frames)).toEqual([frames[2]]);
    expect(viewerFramesOf({ session: 's_c', kind: 'url', target: 'http://127.0.0.1:4000/', token: null }, frames)).toEqual([]);
  });
});

describe('failedViewerSessions', () => {
  const viewers = [
    { session: 's_a', kind: 'url' as const, target: 'http://127.0.0.1:3000/' },
    { session: 's_b', kind: 'url' as const, target: 'http://127.0.0.1:3000/docs' },
    { session: 's_c', kind: 'url' as const, target: 'http://127.0.0.1:4000/' },
    { session: 's_d', kind: 'markdown' as const, target: '/home/me/plan.md' },
  ];
  const byToken = (url: string): string | null => (url.startsWith('mindal-view://abc/') ? 's_d' : null);
  const frame = (name: string, url = 'about:blank') => ({ url, name });

  it("finds a file viewer's session by the token in the URL", () => {
    const failing = frame('');
    expect(failedViewerSessions('mindal-view://abc/home/me/plan.md', failing, [failing], viewers, byToken)).toEqual(['s_d']);
    expect(failedViewerSessions('mindal-view://other/home/me/plan.md', failing, [failing], viewers, byToken)).toEqual([]);
  });

  it("finds a URL viewer's session by its frame's name", () => {
    const failing = frame(viewerFrameName('s_b'));
    const a = frame(viewerFrameName('s_a'), 'http://127.0.0.1:3000/');
    expect(failedViewerSessions('http://127.0.0.1:3000/', failing, [a, failing], viewers, byToken)).toEqual(['s_b']);
    // A name of a session whose viewer shows another origin does not count.
    expect(failedViewerSessions('http://127.0.0.1:5000/', frame(viewerFrameName('s_a')), [], viewers, byToken)).toEqual([]);
    expect(failedViewerSessions('ftp://127.0.0.1/', failing, [failing], viewers, byToken)).toEqual([]);
    expect(failedViewerSessions('not a url', failing, [failing], viewers, byToken)).toEqual([]);
  });

  it('gives a renamed frame\'s failure only to the viewers of its origin whose own named frame is not shown', () => {
    // s_a's healthy page has its own named frame: only s_b, whose frame was renamed, gets the failure.
    const failing = frame('renamed', 'http://127.0.0.1:3000/x');
    const a = frame(viewerFrameName('s_a'), 'http://127.0.0.1:3000/');
    expect(failedViewerSessions('http://127.0.0.1:3000/x', failing, [a, failing], viewers, byToken)).toEqual(['s_b']);
    // A frame carrying the name of a viewer of another origin is no frame of this origin's viewers.
    const c = frame(viewerFrameName('s_c'), 'about:blank');
    expect(failedViewerSessions('http://127.0.0.1:3000/', c, [a, c], viewers, byToken)).toEqual([]);
    // Neither has a frame of its own name: both (the failing frame cannot be told apart).
    expect(failedViewerSessions('http://127.0.0.1:3000/x', failing, [failing], viewers, byToken)).toEqual(['s_a', 's_b']);
  });
});

describe('viewerMessage', () => {
  it('takes a viewer navigation or failure and nothing else', () => {
    expect(viewerMessage({ session: 's_a', url: 'mindal-view://abc/a.md' })).toEqual({ session: 's_a', url: 'mindal-view://abc/a.md' });
    expect(viewerMessage({ session: 's_a', failed: { url: 'http://x/', error: 'ERR_CONNECTION_REFUSED' }, extra: 1 })).toEqual({
      session: 's_a',
      failed: { url: 'http://x/', error: 'ERR_CONNECTION_REFUSED' },
    });
    for (const bad of [null, 'x', {}, { session: 1, url: 'u' }, { session: 's_a' }, { session: 's_a', failed: { url: 'u' } }]) {
      expect(viewerMessage(bad)).toBeNull();
    }
  });
});
