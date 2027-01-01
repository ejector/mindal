// The window's rules for viewer frames (`src/main/viewer-protocol.ts`): the scheme's privileges,
// which navigations a viewer frame may make, when a refused web link opens in the default browser,
// which keys the app takes while a viewer frame has the keyboard focus, and which session a viewer
// frame belongs to (`ViewerFrameSessions`) and whose viewer its failed load belongs to; the window's
// `VIEWER_CHANNEL` messages checked.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { viewerFrameName, viewerMessage } from '../../src/preload/messages';
import {
  EXTERNAL_OPEN_WINDOW_MS,
  ExternalOpens,
  failedViewerSessions,
  FOCUS_POLL_MS,
  FOCUS_WATCH_MS,
  FrameFocusWatch,
  opensExternally,
  shortcutForInput,
  VIEWER_SCHEME,
  VIEWER_SCHEME_PRIVILEGES,
  ViewerFrameSessions,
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
  /** A navigation of viewer frame 7, which has the focus. */
  const inFrame = { focused: 7, opener: 7 };

  it('opens nothing without input, and one web URL per input', () => {
    const opens = new ExternalOpens();
    expect(opens.take('https://example.com/', now, inFrame)).toBe(false);
    opens.input(now - 100);
    // A page looping `window.open` after one click: the first opens, the rest are dropped.
    expect(opens.take('https://example.com/1', now, { focused: 7 })).toBe(true);
    expect(opens.take('https://example.com/2', now, { focused: 7 })).toBe(false);
    expect(opens.take('https://example.com/3', now + 10, inFrame)).toBe(false);
    // The next click opens one again.
    opens.input(now + 20);
    expect(opens.take('https://example.com/4', now + 30, inFrame)).toBe(true);
  });

  it('keeps the input for a later web URL when a URL it is asked about does not open', () => {
    const opens = new ExternalOpens();
    opens.input(now);
    expect(opens.take('file:///etc/passwd', now, inFrame)).toBe(false);
    expect(opens.take('https://example.com/', now + 10, inFrame)).toBe(true);
  });

  it('lets an input expire', () => {
    const opens = new ExternalOpens();
    opens.input(now);
    expect(opens.take('https://example.com/', now + EXTERNAL_OPEN_WINDOW_MS + 1, inFrame)).toBe(false);
  });

  it('opens only for the viewer frame the input went to', () => {
    const opens = new ExternalOpens();
    opens.input(now);
    // The app's page has the focus (a press in the sidebar, a terminal, the title bar).
    expect(opens.take('https://example.com/', now, { focused: null, opener: 7 })).toBe(false);
    expect(opens.take('https://example.com/', now, { focused: null })).toBe(false);
    // Another viewer frame has it: viewer frame 7's own redirect stays refused.
    expect(opens.take('https://example.com/', now, { focused: 8, opener: 7 })).toBe(false);
    expect(opens.take('https://example.com/', now, { focused: 7, opener: null })).toBe(false);
    // The refusals kept the input for the frame it went to.
    expect(opens.take('https://example.com/', now + 10, { focused: 8, opener: 8 })).toBe(true);
  });
});

describe('FrameFocusWatch', () => {
  afterEach(() => vi.useRealTimers());

  /** A watch over a focus the test moves; the viewer frames it reported. */
  function watch(initial: number | null) {
    vi.useFakeTimers();
    let focus = initial;
    const moves: number[] = [];
    const focusWatch = new FrameFocusWatch(() => focus, (frame) => void moves.push(frame), () => Date.now());
    return { focusWatch, moves, move: (to: number | null) => (focus = to) };
  }

  it('reports the viewer frame a press moved the focus into, once, a little after the press', () => {
    const { focusWatch, moves, move } = watch(7);
    focusWatch.pressed();
    vi.advanceTimersByTime(FOCUS_POLL_MS * 3);
    expect(moves).toEqual([]);
    move(8); // from one viewer frame straight into another
    vi.advanceTimersByTime(FOCUS_POLL_MS);
    expect(moves).toEqual([8]);
    vi.advanceTimersByTime(FOCUS_WATCH_MS);
    expect(moves).toEqual([8]);
  });

  it('reports nothing when the focus goes to the app page, stays, or moves too late', () => {
    const { focusWatch, moves, move } = watch(7);
    focusWatch.pressed();
    move(null); // the sidebar, a terminal
    vi.advanceTimersByTime(FOCUS_WATCH_MS);
    focusWatch.pressed();
    vi.advanceTimersByTime(FOCUS_WATCH_MS + FOCUS_POLL_MS);
    move(9);
    vi.advanceTimersByTime(FOCUS_WATCH_MS);
    expect(moves).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts again on the next press, from where the focus is then', () => {
    const { focusWatch, moves, move } = watch(null);
    focusWatch.pressed();
    move(7);
    focusWatch.pressed(); // the focus is already in 7: no move yet
    vi.advanceTimersByTime(FOCUS_POLL_MS * 2);
    expect(moves).toEqual([]);
    move(8);
    vi.advanceTimersByTime(FOCUS_POLL_MS);
    expect(moves).toEqual([8]);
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

  it("matches the keys of the user's own commands after the table", () => {
    const commands = [
      { name: 'Git', key: 'Ctrl+Shift+G', run: 'lazygit', wait: false },
      { name: 'Never', key: 'Ctrl+Shift+W', run: 'x', wait: false },
    ];
    const keys = { control: true, shift: true };
    expect(shortcutForInput(input('KeyG', keys, { key: 'G' }), 'linux', false, commands)).toEqual({ command: 'command.run', name: 'Git' });
    expect(shortcutForInput(input('KeyG', keys, { key: 'G', type: 'keyUp' }), 'linux', false, commands)).toBeNull();
    expect(shortcutForInput(input('KeyW', keys, { key: 'W' }), 'linux', false, commands)).toEqual({ command: 'session.close' });
  });
});

describe('ViewerFrameSessions', () => {
  it("keeps the session a frame's name gave at its first navigation, whatever the page renames it to", () => {
    const sessions = new ViewerFrameSessions();
    sessions.note(1, viewerFrameName('s_a'));
    sessions.note(2, 'any name');
    sessions.note(1, viewerFrameName('s_b')); // the page renamed its frame
    expect(sessions.session(1)).toBe('s_a');
    expect(sessions.session(2)).toBeNull();
    expect(sessions.session(3)).toBeNull();
    sessions.retain(new Set([2]));
    expect(sessions.session(1)).toBeNull();
    // A new frame of that ID (none is reused, but the rule holds) is noted afresh.
    sessions.note(1, viewerFrameName('s_c'));
    expect(sessions.session(1)).toBe('s_c');
  });
});

describe('viewerFramesOf', () => {
  const frames = [
    { url: `mindal-view://${TOKEN}/docs/plan.md`, session: 's_d' },
    { url: 'http://127.0.0.1:3000/a', session: 's_a' },
    { url: 'http://127.0.0.1:3000/b', session: 's_b' },
    { url: 'http://127.0.0.1:3000/c', session: null },
  ];

  it("finds a file viewer's frames by its token", () => {
    expect(viewerFramesOf({ session: 's_d', kind: 'markdown', target: '/docs/plan.md', token: TOKEN }, frames)).toEqual([frames[0]]);
    expect(viewerFramesOf({ session: 's_d', kind: 'markdown', target: '/docs/plan.md', token: 'other' }, frames)).toEqual([]);
    expect(viewerFramesOf({ session: 's_d', kind: 'html', target: '/docs/r.html', token: null }, frames)).toEqual([]);
  });

  it("finds a URL viewer's frames by the session they belong to, never by their origin", () => {
    expect(viewerFramesOf({ session: 's_a', kind: 'url', target: 'http://127.0.0.1:3000/', token: null }, frames)).toEqual([frames[1]]);
    expect(viewerFramesOf({ session: 's_b', kind: 'url', target: 'http://127.0.0.1:3000/', token: null }, frames)).toEqual([frames[2]]);
    expect(viewerFramesOf({ session: 's_c', kind: 'url', target: 'http://127.0.0.1:3000/', token: null }, frames)).toEqual([]);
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

  it("finds a file viewer's session by the token in the URL", () => {
    expect(failedViewerSessions('mindal-view://abc/home/me/plan.md', null, viewers, byToken)).toEqual(['s_d']);
    expect(failedViewerSessions('mindal-view://other/home/me/plan.md', 's_d', viewers, byToken)).toEqual([]);
  });

  it("finds a URL viewer's session by the session its frame belongs to, on that viewer's origin", () => {
    expect(failedViewerSessions('http://127.0.0.1:3000/', 's_b', viewers, byToken)).toEqual(['s_b']);
    expect(failedViewerSessions('http://127.0.0.1:3000/x', 's_a', viewers, byToken)).toEqual(['s_a']);
    // A frame of a session whose viewer shows another origin, or of no known session.
    expect(failedViewerSessions('http://127.0.0.1:5000/', 's_a', viewers, byToken)).toEqual([]);
    expect(failedViewerSessions('http://127.0.0.1:3000/', null, viewers, byToken)).toEqual([]);
    expect(failedViewerSessions('http://127.0.0.1:3000/', 's_d', viewers, byToken)).toEqual([]);
    expect(failedViewerSessions('ftp://127.0.0.1/', 's_a', viewers, byToken)).toEqual([]);
    expect(failedViewerSessions('not a url', 's_a', viewers, byToken)).toEqual([]);
  });
});

describe('viewerMessage', () => {
  it('takes a viewer navigation or failure and nothing else', () => {
    expect(viewerMessage({ session: 's_a', url: 'mindal-view://abc/a.md' })).toEqual({ session: 's_a', url: 'mindal-view://abc/a.md' });
    expect(viewerMessage({ session: 's_a', failed: { url: 'http://x/', error: 'ERR_CONNECTION_REFUSED' }, extra: 1 })).toEqual({
      session: 's_a',
      failed: { url: 'http://x/', error: 'ERR_CONNECTION_REFUSED' },
    });
    expect(viewerMessage({ session: 's_a', focused: true })).toEqual({ session: 's_a', focused: true });
    for (const bad of [
      null,
      'x',
      {},
      { session: 1, url: 'u' },
      { session: 's_a' },
      { session: 's_a', failed: { url: 'u' } },
      { session: 's_a', focused: 'yes' },
      { focused: true },
    ]) {
      expect(viewerMessage(bad)).toBeNull();
    }
  });
});
