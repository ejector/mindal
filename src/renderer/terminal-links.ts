// The links of one terminal (docs/plans/2026-12-29-clickable-paths.md): URLs and existing files'
// paths in its text, found for the row under the pointer, and OSC 8 hyperlinks. With Cmd (Ctrl
// off macOS) held the link under the pointer is underlined, and a click opens it through main: a
// URL in the browser, a path in the viewer or the file manager. Without the modifier nothing
// looks or behaves differently (OSC 8 links keep xterm.js's own look).
//
// xterm.js's linkifier asks the provider once per row the pointer enters and keeps the reply. Where
// that is not enough (an answer of main that comes late, text that changed under the pointer, a
// pointer that left and came back) `askAgain` makes it ask for the pointer's place anew. Whether the
// text changed is told by comparing it (`follow`), never by which rows were drawn: a link depends on
// every row it is wrapped with, also on one that has none of it yet.
import type { ILink, ILinkDecorations, Terminal } from '@xterm/xterm';
import { findLinkCandidates, pickLinks, type Link, type PathKind } from '../core/terminal-links';
import type { SessionId } from '../core/types';
import { linkText, type LinkText } from './link-text';
import { PathAnswers } from './path-answers';

/** Whether the event has the key that opens links: Cmd on macOS, Ctrl elsewhere. */
function hasLinkModifier(event: KeyboardEvent | MouseEvent): boolean {
  return window.mindal.platform === 'darwin' ? event.metaKey : event.ctrlKey;
}

/**
 * Whether the key that opens links is held: one for the page. Keys pressed while the keyboard is
 * elsewhere (a viewer's frame, another window) never reach the page, so every mouse movement
 * tells it too, and it counts as released when the page loses the keyboard.
 */
export class LinkModifier {
  private down = false;
  private readonly listeners = new Set<(held: boolean) => void>();

  constructor() {
    const follow = (event: KeyboardEvent | MouseEvent): void => this.set(hasLinkModifier(event));
    // Capture phase: before the app's shortcuts and xterm.js, which stop some events.
    window.addEventListener('keydown', follow, true);
    window.addEventListener('keyup', follow, true);
    window.addEventListener('mousemove', follow, true);
    window.addEventListener('blur', () => this.clear());
  }

  get held(): boolean {
    return this.down;
  }

  /** The keyboard goes elsewhere: the key's release may not be seen. */
  clear(): void {
    this.set(false);
  }

  /** Calls `listener` at every change; returns the unsubscribe function. */
  onChange(listener: (held: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(held: boolean): void {
    if (held === this.down) return;
    this.down = held;
    for (const listener of this.listeners) listener(held);
  }
}

/** The link under the pointer as diagnostics and E2E tests see it. */
export interface LinkDebug {
  text: string;
  underlined: boolean;
}

export interface TerminalLinksOptions {
  session: SessionId;
  modifier: LinkModifier;
  /** A link could not be opened (the file has gone). */
  failed(error: unknown): void;
}

/**
 * The parts of xterm.js's linkifier that look for the link under the pointer. xterm.js is pinned
 * to an exact version; without them a link found late shows once the pointer has been on another
 * row.
 */
interface LinkifierInternals {
  _element: HTMLElement;
  _mouseService: unknown;
  _lastMouseEvent: MouseEvent | undefined;
  _lastBufferCell: { x: number; y: number } | undefined;
  _positionFromMouseEvent(event: MouseEvent, element: HTMLElement, mouseService: unknown): { x: number; y: number } | undefined;
  _clearCurrentLink(): void;
  _askForLink(position: { x: number; y: number }, useLineCache: boolean): void;
}

function linkifierInternals(terminal: Terminal): LinkifierInternals | null {
  const linkifier = (terminal as unknown as { _core?: { linkifier?: Partial<LinkifierInternals> } })._core?.linkifier;
  if (
    typeof linkifier?._positionFromMouseEvent !== 'function' ||
    typeof linkifier._clearCurrentLink !== 'function' ||
    typeof linkifier._askForLink !== 'function'
  ) {
    return null;
  }
  return linkifier as LinkifierInternals;
}

export class TerminalLinks {
  /** The link under the pointer; `link` is null for an OSC 8 link, which xterm.js draws. */
  private hovered: { text: string; link: ILink | null } | null = null;
  /** Whether the pointer is over the terminal's screen. */
  private inside = false;
  /** Rows were drawn while no link was under the pointer: asked again at the next movement. */
  private outdated = false;
  /** The text the links given last were found in (`LinkText.key`), null without one. */
  private key: string | null = null;
  /** The last press was one on a link with the modifier: its release opens the link. */
  private pressed = false;
  private readonly answers: PathAnswers;
  private readonly disposables: Array<() => void> = [];

  /** For an opened terminal (`Terminal.open`). */
  constructor(
    private readonly terminal: Terminal,
    private readonly options: TerminalLinksOptions,
  ) {
    this.answers = new PathAnswers({
      ask: async (paths) => (await window.mindal.invoke<{ found: Array<PathKind | null> }>('app.findPaths', { session: options.session, paths })).found,
      changed: () => {
        if (this.inside) this.askAgain(); // else asked again when the pointer comes back
      },
      now: () => performance.now(),
    });
    // Main opens http(s) and mailto links only; a `file:` URL of this machine opens as a path
    // does. Without a handler xterm.js asks with `confirm()` and the window denies the new
    // window anyway.
    terminal.options.linkHandler = {
      allowNonHttpProtocols: true,
      activate: (event, url) => {
        if (!this.opens(event)) return;
        if (/^file:/i.test(url)) this.invoke('app.openPath', { session: options.session, path: url });
        else void window.mindal.invoke('app.openLink', { url }).catch(() => {});
      },
      hover: (_event, text) => (this.hovered = { text, link: null }),
      leave: () => (this.hovered = null),
    };
    const provider = terminal.registerLinkProvider({
      provideLinks: (row, callback) => callback(this.linksOf(row)),
    });
    const rendered = terminal.onRender(() => this.rendered());
    this.disposables.push(() => provider.dispose(), () => rendered.dispose(), options.modifier.onChange((held) => this.modifierChanged(held)));

    // After the linkifier's own listeners on the same element, before those of the mouse reports
    // and the selection on the elements above it.
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!;
    // Before the linkifier's: the press is on the link that is there now. Rows below the viewport
    // change without being drawn.
    screen.addEventListener('mousedown', () => this.follow(), true);
    screen.addEventListener('mousedown', (event) => this.press(event));
    screen.addEventListener('mousemove', () => this.moved());
    screen.addEventListener('mouseleave', () => (this.inside = false));
  }

  /** The link under the pointer, null without one (diagnostics and E2E tests). */
  get debug(): LinkDebug | null {
    if (this.hovered === null) return null;
    const { text, link } = this.hovered;
    return { text, underlined: link === null || link.decorations?.underline === true };
  }

  dispose(): void {
    for (const dispose of this.disposables.splice(0)) dispose();
  }

  /** The links that touch a buffer row, as far as main has told which paths exist. */
  private linksOf(row: number): ILink[] {
    const line = this.textOf(row);
    this.key = line?.key ?? null;
    this.outdated = false;
    if (line === null) return [];
    const candidates = findLinkCandidates(line.text, { windows: window.mindal.platform === 'win32', within: line.row });
    const paths = candidates.flatMap((candidate) => (candidate.kind === 'path' ? [candidate.path] : []));
    const answers = this.answers.get(paths);
    let next = 0;
    const found = candidates.map((candidate) => (candidate.kind === 'path' ? (answers[next++] ?? null) : null));
    return pickLinks(candidates, found).flatMap((link) => {
      const range = line.cells(link.start, link.end);
      return range === null ? [] : [this.linkOf(link, line.text.slice(link.start, link.end), range)];
    });
  }

  /** The text of a buffer row (1-based) with the rows it is wrapped with. */
  private textOf(row: number): LinkText | null {
    return linkText(this.terminal.buffer.active, row - 1, this.terminal.cols);
  }

  private linkOf(link: Link, text: string, range: ILink['range']): ILink {
    const item: ILink = {
      text,
      range,
      decorations: this.decorations(),
      activate: (event) => {
        if (this.opens(event)) this.open(link);
      },
      hover: () => (this.hovered = { text, link: item }),
      leave: () => {
        // xterm.js has put in its own, which would show the look of now at the next hover.
        item.decorations = this.decorations();
        this.hovered = null;
      },
    };
    return item;
  }

  /** Read by xterm.js when the pointer comes over the link. */
  private decorations(): ILinkDecorations {
    const modifier = this.options.modifier;
    return {
      get underline() {
        return modifier.held;
      },
      get pointerCursor() {
        return modifier.held;
      },
    };
  }

  private modifierChanged(held: boolean): void {
    // The text or the files may have changed under a still pointer.
    if (held && this.inside) this.askAgain();
    const decorations = this.hovered?.link?.decorations;
    if (!decorations) return;
    decorations.underline = held;
    decorations.pointerCursor = held;
  }

  private moved(): void {
    if (!this.inside) {
      // xterm.js may have shown a link it kept from before the pointer left.
      this.inside = true;
      this.askAgain();
    } else if (this.outdated) this.follow();
  }

  /**
   * Rows of the viewport were drawn, whichever: xterm.js itself asks again only when the link under
   * the pointer lies wholly in them.
   */
  private rendered(): void {
    if (!this.inside) return;
    if (this.hovered !== null) this.follow();
    else if (this.options.modifier.held) this.askAgain();
    else this.outdated = true;
  }

  /**
   * Asks again when the text at the pointer is not the one its links were found in, or when it may
   * have links that are not shown (a resize drops the shown one and leaves the text).
   */
  private follow(): void {
    if (!this.inside) return;
    const position = this.pointer();
    if (position && (this.outdated || (this.textOf(position.y)?.key ?? null) !== this.key)) this.askAgain();
  }

  /** The buffer cell (1-based) under the pointer; null when xterm.js cannot tell. */
  private pointer(): { x: number; y: number } | null {
    const linkifier = linkifierInternals(this.terminal);
    if (!linkifier?._lastMouseEvent) return null;
    return linkifier._positionFromMouseEvent(linkifier._lastMouseEvent, linkifier._element, linkifier._mouseService) ?? null;
  }

  /** Has xterm.js ask for the links at the pointer again, and show the one that is there now. */
  private askAgain(): void {
    const position = this.pointer();
    const linkifier = linkifierInternals(this.terminal);
    if (!position || !linkifier) return;
    linkifier._clearCurrentLink();
    linkifier._lastBufferCell = position;
    linkifier._askForLink(position, false);
  }

  /**
   * A press on a link with the modifier is Mindal's: the program gets no mouse report and no
   * selection starts. The terminal takes the keyboard focus as at any press, which makes its
   * pane the focused one.
   */
  private press(event: MouseEvent): void {
    this.pressed = this.hovered !== null && event.button === 0 && hasLinkModifier(event);
    if (!this.pressed) return;
    event.preventDefault();
    event.stopPropagation();
    this.terminal.focus();
  }

  /** Whether a release on the link that was pressed opens it. */
  private opens(event: MouseEvent): boolean {
    return this.pressed && event.button === 0 && hasLinkModifier(event);
  }

  private open(link: Link): void {
    if (link.kind === 'url') this.invoke('app.openLink', { url: link.url });
    else this.invoke('app.openPath', { session: this.options.session, path: link.path, line: link.line, column: link.column });
  }

  private invoke(method: string, params: Record<string, unknown>): void {
    void window.mindal.invoke(method, params).catch((error: unknown) => this.options.failed(error));
  }
}
