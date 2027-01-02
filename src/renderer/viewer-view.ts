// A session's viewer in its pane (`mindal view open`, `mindal view diff`): laid over the pane's terminal, which keeps
// its size underneath (the session bar under it stays), with a strip on top (the page's name, Open
// in Browser for HTML files and URLs, Close) and the page in a sandboxed frame below it. The frame
// loads the URL main gives (`app.viewerFrame`: a file's `mindal-view:` URL, or the URL itself).
// Another target gets a new frame: main lets a frame onto a web origin only from `about:blank` or
// from that origin, and a frame's sandbox applies from its next load. A new revision (the file
// changed, or `view open` again) reloads the frame in main when it shows the opened file
// (`app.reloadViewer`, which keeps the scroll position), else loads the opened file again; a text
// page, which follows its file itself, is loaded again only to go to a line, and a diff page, which
// takes its new diffs itself, not at all (`loadsAgain`). A page that could not be loaded shows
// Mindal's error panel over the frame until the next load. The viewer takes the keyboard focus
// wherever the pane's terminal would (`focus()`). While its pane is hidden, a page not of Mindal's
// own stays laid out, invisible, so that it keeps its scroll position (`paneShown`). A text page and
// a diff page have a search field of their own: its key, pressed in the strip, is sent on to the page.
import type { SessionId, Viewer } from '../core/types';
import { acceleratorFor, FIND_ACCELERATORS, matchesAccelerator } from '../preload/commands';
import { viewerFrameName, type ViewerPageMessage } from '../preload/messages';
import { KeyboardHold } from './keyboard-hold';
import { failureBelongs, failureText, frameSandbox, isOwnPage, loadsAgain, opensInBrowser, revisionUrl, viewerChange, viewerLabel, viewerTooltip } from './viewer';

/** What the strip's buttons ask of the window. */
export interface ViewerActions {
  /** Close: the viewer goes away (`view.close`); the session stays. */
  closeViewer(session: SessionId): void;
  /**
   * Open in Browser: the page in the default browser. Without it the strip has no Open in Browser
   * button.
   */
  openViewerInBrowser?(session: SessionId): void;
  /** Whether the user works in this window (main may know before the page does). */
  windowFocused(): boolean;
  /** Whether a viewer's frame has the keyboard, by main (the page cannot tell). */
  viewerHasKeyboard(): Promise<boolean>;
}

/** A viewer as diagnostics and E2E tests see it. */
export interface ViewerDebug {
  /** Whether it is on screen (its pane is shown). */
  shown: boolean;
  /** The strip's name. */
  label: string;
  /** The frame's `src` (null until main has answered with its URL). */
  src: string | null;
  /** The frame's `sandbox` attribute. */
  sandbox: string;
  /** The error panel's text when it is shown (the page could not be loaded), else null. */
  failure: string | null;
  /** Whether the keyboard focus is in the viewer (its frame or its strip). */
  focused: boolean;
}

export class ViewerView {
  readonly element: HTMLDivElement;
  private readonly name: HTMLButtonElement;
  private readonly browserButton: HTMLButtonElement;
  private frame: HTMLIFrameElement;
  /** Holds the frame and, over it, the error panel. */
  private readonly body: HTMLDivElement;
  private readonly failurePanel: HTMLDivElement;
  private viewer: Viewer;
  /** Bumped by every load: an answer for an earlier one is ignored. */
  private loads = 0;
  private disposed = false;
  private readonly keyboard = new KeyboardHold({
    wanted: () => this.frameFocused(),
    has: () => this.actions.viewerHasKeyboard(),
    take: () => this.frame.contentWindow?.focus(),
  });
  /** Whether the window offers Open in Browser at all (`ViewerActions.openViewerInBrowser`). */
  private readonly canOpenInBrowser: boolean;

  constructor(
    readonly session: SessionId,
    viewer: Viewer,
    private readonly actions: ViewerActions,
  ) {
    this.viewer = viewer;
    this.element = document.createElement('div');
    this.element.className = 'viewer';

    const strip = document.createElement('div');
    strip.className = 'viewer-strip';
    // The name goes back to the opened page (after a link to another one).
    this.name = button('viewer-name', '');
    this.name.addEventListener('click', () => {
      if (loadsAgain(this.viewer, !this.failurePanel.hidden)) void this.load();
      this.focus();
    });
    const spacer = document.createElement('span');
    spacer.className = 'viewer-spacer';
    this.browserButton = button('viewer-browser', 'Open in Browser');
    this.browserButton.title = 'Open the page in the default browser';
    this.browserButton.addEventListener('click', () => actions.openViewerInBrowser?.(session));
    this.canOpenInBrowser = actions.openViewerInBrowser !== undefined;
    const close = button('viewer-close', '×');
    close.title = 'Close the viewer';
    close.setAttribute('aria-label', 'Close the viewer');
    close.addEventListener('click', () => actions.closeViewer(session));
    strip.append(this.name, spacer, this.browserButton, close);
    strip.addEventListener('keydown', (event) => {
      if (!isOwnPage(this.viewer) || !this.failurePanel.hidden) return;
      if (!matchesAccelerator(event, acceleratorFor(FIND_ACCELERATORS.find, window.mindal.platform))) return;
      event.preventDefault();
      this.focus();
      this.tellPage('find');
    });

    this.body = document.createElement('div');
    this.body.className = 'viewer-body';
    this.frame = this.newFrame();
    this.failurePanel = document.createElement('div');
    this.failurePanel.className = 'viewer-failure';
    this.failurePanel.hidden = true;
    this.failurePanel.tabIndex = -1;
    this.failurePanel.setAttribute('role', 'alert');
    this.body.append(this.frame, this.failurePanel);
    this.element.append(strip, this.body);
    this.applyLook();
    void this.load();
  }

  /**
   * Puts the keyboard focus into the page (or on the error panel while it is shown). Focusing the
   * frame element alone leaves the keys with the app's page: its window takes them (a cross-origin
   * frame's `window.focus()` is allowed), and a page that has them already keeps its own focus.
   */
  focus(): void {
    if (!this.failurePanel.hidden) {
      this.failurePanel.focus();
      return;
    }
    focusFrame(this.frame);
  }

  /**
   * The viewer's pane is shown again, or is about to be hidden (told while it is still laid out). A
   * text page keeps its place by it. A page not of Mindal's own stays laid out while hidden, at the
   * size it has now (`kept`, `styles.css`): Chromium drops the scroll position of a page taken out of
   * layout, and brings it back only where scrollbars take no room.
   */
  paneShown(shown: boolean): void {
    if (this.viewer.kind === 'text') this.tellPage(shown ? 'shown' : 'hidden');
    if (shown) this.stopKeeping();
    else if (!isOwnPage(this.viewer)) {
      const { width, height } = this.element.getBoundingClientRect();
      this.element.style.width = `${width}px`;
      this.element.style.height = `${height}px`;
      this.element.classList.add('kept');
    }
  }

  /**
   * The viewer takes its size from its pane again, and goes out of layout with a hidden one. So does
   * a hidden page that took the keyboard (`TerminalArea`): out of layout its fields take no focus. It
   * may lose its place.
   */
  stopKeeping(): void {
    this.element.classList.remove('kept');
    this.element.style.width = '';
    this.element.style.height = '';
  }

  private tellPage(message: ViewerPageMessage): void {
    this.frame.contentWindow?.postMessage(message, '*');
  }

  /** Makes sure the frame has the keyboard while it is the page's active element (`KeyboardHold`). */
  holdKeyboard(): void {
    if (this.frameFocused()) void this.keyboard.start();
  }

  /** Whether the frame is the page's active element, and not one in a hidden pane whose page took the keyboard by itself. */
  private frameFocused(): boolean {
    return document.activeElement === this.frame && this.frame.checkVisibility({ visibilityProperty: true });
  }

  /** Whether the keyboard focus is in the viewer: its frame, its strip or its error panel. */
  hasFocus(): boolean {
    return this.element.contains(document.activeElement);
  }

  /** Whether `element` is this viewer's frame. */
  isFrame(element: Element | null): boolean {
    return element === this.frame;
  }

  /**
   * Shows another page of this viewer (main checked it is one of its own `mindal-view:` URLs): a
   * local `target="_blank"` link or `window.open` in the page.
   */
  navigate(url: string): void {
    this.loads++; // an earlier `load` still waiting for main gives way
    this.clearFailure();
    this.frame.src = url;
  }

  /**
   * The page could not be loaded: Mindal's error panel over the frame, until the next load. A
   * failure of an earlier target (the frame was replaced meanwhile) is ignored (`failureBelongs`).
   */
  showFailure(failure: { url: string; error: string }): void {
    if (!failureBelongs(this.viewer, this.frame.getAttribute('src'), failure.url)) return;
    const { title, detail } = failureText(failure);
    const heading = document.createElement('div');
    heading.className = 'viewer-failure-title';
    heading.textContent = title;
    const text = document.createElement('div');
    text.className = 'viewer-failure-detail';
    text.textContent = detail;
    this.failurePanel.replaceChildren(heading, text);
    const hadFocus = document.activeElement === this.frame;
    this.failurePanel.hidden = false;
    if (hadFocus) this.failurePanel.focus();
  }

  private clearFailure(): void {
    if (this.failurePanel.hidden) return;
    const hadFocus = document.activeElement === this.failurePanel;
    this.failurePanel.hidden = true;
    this.failurePanel.replaceChildren();
    if (hadFocus) focusFrame(this.frame);
  }

  /**
   * The session's viewer changed: a new frame for another target, a reload for a new revision
   * (the file changed, or `view open` again).
   */
  update(viewer: Viewer): void {
    const change = viewerChange(this.viewer, viewer);
    this.viewer = viewer;
    if (change === 'replace') {
      // Mindal's own page that comes while the pane is hidden is out of layout, as it expects.
      if (isOwnPage(viewer)) this.stopKeeping();
      const hadFocus = document.activeElement === this.frame;
      const frame = this.newFrame();
      this.frame.replaceWith(frame);
      this.frame = frame;
      this.clearFailure();
      this.applyLook();
      if (hadFocus) focusFrame(this.frame);
      void this.load();
      return;
    }
    // The same file clicked again may name another line, or none.
    this.applyLook();
    if (change === 'reload') void this.reload();
  }

  /**
   * A new revision: a URL viewer loads its URL again, a text viewer goes to its line by loading its
   * page again (or stays as it is, `loadsAgain`), a diff viewer loads its page only when that had
   * failed; any other file viewer's frame is reloaded by main when it shows the opened file (the
   * scroll position kept), else (after a link, or before its first load) it loads the opened file again.
   */
  private async reload(): Promise<void> {
    if (!loadsAgain(this.viewer, !this.failurePanel.hidden)) return;
    this.clearFailure();
    if (this.viewer.kind === 'url' || isOwnPage(this.viewer)) return this.load();
    const run = ++this.loads;
    const frame = this.frame;
    const revision = this.viewer.revision;
    let reloaded = false;
    let url: string | null = null;
    try {
      reloaded = (await window.mindal.invoke<{ reloaded: boolean }>('app.reloadViewer', { session: this.session })).reloaded;
      if (!reloaded) url = (await window.mindal.invoke<{ url: string | null }>('app.viewerFrame', { session: this.session })).url;
    } catch {
      return; // the session closed meanwhile: the pane goes away with it
    }
    if (reloaded || this.disposed || run !== this.loads || frame !== this.frame || url === null) return;
    frame.src = revisionUrl(url, revision);
  }

  /** The strip's name and buttons, and the frame's background, for the current viewer. */
  private applyLook(): void {
    const label = viewerLabel(this.viewer);
    this.element.dataset.kind = this.viewer.kind;
    this.name.textContent = label;
    this.name.title = viewerTooltip(this.viewer);
    this.browserButton.hidden = !this.canOpenInBrowser || !opensInBrowser(this.viewer);
    this.frame.title = label;
  }

  /** A frame for the current viewer, still empty (`about:blank`) until `load` sets its URL. */
  private newFrame(): HTMLIFrameElement {
    const frame = document.createElement('iframe');
    frame.className = 'viewer-frame';
    frame.setAttribute('sandbox', frameSandbox(this.viewer));
    frame.setAttribute('referrerpolicy', 'no-referrer');
    // Main reads it once, at the frame's first navigation, to tell the frame's session; never a secret.
    frame.name = viewerFrameName(this.session);
    // A new page may come in a new frame process, which drops the keyboard focus the frame had:
    // a frame focused in the app's page takes it again once its page has loaded, and is
    // checked for a moment (`KeyboardHold`), as when the window gets the focus (`holdKeyboard`).
    frame.addEventListener('load', () => {
      if (frame !== this.frame || !this.frameFocused()) return;
      if (this.actions.windowFocused()) frame.contentWindow?.focus();
      this.holdKeyboard();
    });
    return frame;
  }

  /** Asks main for the frame's URL and loads it (again). */
  private async load(): Promise<void> {
    this.clearFailure();
    const run = ++this.loads;
    const frame = this.frame;
    let url: string | null;
    try {
      url = (await window.mindal.invoke<{ url: string | null }>('app.viewerFrame', { session: this.session })).url;
    } catch {
      return; // the session closed meanwhile: the pane goes away with it
    }
    if (this.disposed || run !== this.loads || frame !== this.frame || url === null) return;
    // Set even when it is the same URL: setting `src` loads the page again.
    frame.src = url;
  }

  /** What the viewer shows (diagnostics and E2E tests); `shown` is whether its pane is shown. */
  debug(shown: boolean): ViewerDebug {
    return {
      shown,
      label: this.name.textContent ?? '',
      src: this.frame.getAttribute('src'),
      sandbox: this.frame.getAttribute('sandbox') ?? '',
      failure: this.failurePanel.hidden ? null : (this.failurePanel.textContent ?? ''),
      focused: this.hasFocus(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.keyboard.stop();
    this.element.remove();
  }
}

/** Gives a frame the keyboard focus: the element in the app's page, and the frame's own window. */
function focusFrame(frame: HTMLIFrameElement): void {
  frame.focus();
  frame.contentWindow?.focus();
}

function button(className: string, text: string): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = text;
  return element;
}
