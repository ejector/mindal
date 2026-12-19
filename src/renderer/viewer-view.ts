// A session's viewer in its pane (`mindal view open`): laid over the pane's terminal, which keeps
// its size underneath (the session bar under it stays), with a strip on top (the page's name, Open
// in Browser for HTML files and URLs, Close) and the page in a sandboxed frame below it. The frame
// loads the URL main gives (`app.viewerFrame`: a file's `mindal-view:` URL, or the URL itself).
// Another target gets a new frame: main lets a frame onto a web origin only from `about:blank` or
// from that origin, and a frame's sandbox applies from its next load.
import type { SessionId, Viewer } from '../core/types';
import { frameSandbox, opensInBrowser, viewerChange, viewerLabel } from './viewer';

/** What the strip's buttons ask of the window. */
export interface ViewerActions {
  /** Close: the viewer goes away (`view.close`); the session stays. */
  closeViewer(session: SessionId): void;
  /**
   * Open in Browser: the page in the default browser. Without it the strip has no Open in Browser
   * button (main's `app.openViewer` comes with Task 6 of the viewer's plan).
   */
  openViewerInBrowser?(session: SessionId): void;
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
}

export class ViewerView {
  readonly element: HTMLDivElement;
  private readonly name: HTMLButtonElement;
  private readonly browserButton: HTMLButtonElement;
  private frame: HTMLIFrameElement;
  private viewer: Viewer;
  /** Bumped by every load: an answer for an earlier one is ignored. */
  private loads = 0;
  private disposed = false;
  /** Whether the window offers Open in Browser at all (`ViewerActions.openViewerInBrowser`). */
  private readonly canOpenInBrowser: boolean;

  constructor(
    readonly session: SessionId,
    viewer: Viewer,
    actions: ViewerActions,
  ) {
    this.viewer = viewer;
    this.element = document.createElement('div');
    this.element.className = 'viewer';

    const strip = document.createElement('div');
    strip.className = 'viewer-strip';
    // The name goes back to the opened page (after a link to another one).
    this.name = button('viewer-name', '');
    this.name.addEventListener('click', () => void this.load());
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

    this.frame = this.newFrame();
    this.element.append(strip, this.frame);
    this.applyLook();
    void this.load();
  }

  /** The session's viewer changed: a new frame for another target, a load again for a new revision. */
  update(viewer: Viewer): void {
    const change = viewerChange(this.viewer, viewer);
    this.viewer = viewer;
    if (change === 'replace') {
      const frame = this.newFrame();
      this.frame.replaceWith(frame);
      this.frame = frame;
      this.applyLook();
      void this.load();
    } else if (change === 'reload') {
      void this.load();
    }
  }

  /** The strip's name and buttons, and the frame's background, for the current viewer. */
  private applyLook(): void {
    const label = viewerLabel(this.viewer);
    this.element.dataset.kind = this.viewer.kind;
    this.name.textContent = label;
    this.name.title = this.viewer.kind === 'url' ? label : `${this.viewer.target}\nShow this file again`;
    this.browserButton.hidden = !this.canOpenInBrowser || !opensInBrowser(this.viewer);
    this.frame.title = label;
  }

  /** A frame for the current viewer, still empty (`about:blank`) until `load` sets its URL. */
  private newFrame(): HTMLIFrameElement {
    const frame = document.createElement('iframe');
    frame.className = 'viewer-frame';
    frame.setAttribute('sandbox', frameSandbox(this.viewer));
    frame.setAttribute('referrerpolicy', 'no-referrer');
    return frame;
  }

  /** Asks main for the frame's URL and loads it (again). */
  private async load(): Promise<void> {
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
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.element.remove();
  }
}

function button(className: string, text: string): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = text;
  return element;
}
