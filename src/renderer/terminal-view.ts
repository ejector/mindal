// One xterm.js per opened session (created when the session is first shown, hidden while it is
// not). The terminal area shows the selected session's split side by side (or the session alone):
// each pane holds its session's terminal, lock line and session bar, with a divider between
// neighbour panes that changes their widths (`split.resize` once released). A view attaches with a
// snapshot of the session's screen and then applies the live output in order (`OutputGate`);
// `resync` fetches a new snapshot. A session an agent locked shows the lock line below the
// terminal, which gives up that height (fewer rows) while it is shown; the app's shortcuts pass
// through to the menu, and Shift+Enter sends ESC CR (a new line in Claude Code's prompt). Files
// dropped on a pane type their quoted paths into its session, like typed input; a file dropped
// elsewhere in the window does nothing (the window never opens it). Cmd+click (Ctrl+click
// elsewhere) on a terminal hyperlink (OSC 8) opens it through main. The wheel over a program that
// tracks the mouse sends one wheel report per two rows scrolled (`WheelRows`). While the sidebar
// or a divider is dragged, column changes are paced (`ColumnPacer`): at most one per 100 ms, the
// final size at once when the drag ends. An overlay (a program that runs over the session for now)
// is a second view in the session's pane, under the overlay's own ID: it covers the terminal and a
// viewer, which keep their size and are `inert` under it. Every view takes the terminal's look
// (font, size, theme) from the settings at once (`TerminalArea.setLook`): a shown one refits then,
// a hidden one when it is shown; a new theme brings a new snapshot, so the colours the program set
// stay on top of it.
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { useCharWidths } from '../core/char-width';
import { DEFAULT_TERMINAL_FONT_FAMILY, TERMINAL_FONT_SIZE } from '../core/settings-table';
import { swallowQueries } from '../core/terminal-queries';
import { DARK_THEME } from '../core/terminal-theme';
import type { BarItem, Overlay, OverlayId, SessionId, Split, SplitId, UserCommand, Viewer } from '../core/types';
import type { OutputMessage, SnapshotResult } from '../preload/messages';
import type { TerminalLook } from './app-settings';
import { ColumnPacer } from './column-pacer';
import { droppedPathsText } from './drop';
import { LockLine } from './lock-line';
import { OutputGate, type OutputBatch } from './output-gate';
import { closesOnKey, dropTarget, overlayChange, type OverlayDebug, type PaneContent } from './overlay';
import { SessionBar } from './session-bar';
import { dragSizes, type PaneLayout } from './split-layout';
import { SplitSash } from './split-sash';
import { ViewerView, type ViewerActions, type ViewerDebug } from './viewer-view';
import { flashesLockLine, isAppShortcut, isTypingKey, keyInput } from './shortcuts';
import { WHEEL_SCALE, WheelRows } from './wheel';

/** The look before the settings are known: their defaults. */
export const DEFAULT_LOOK: TerminalLook = { fontFamily: DEFAULT_TERMINAL_FONT_FAMILY, fontSize: TERMINAL_FONT_SIZE.default, theme: DARK_THEME };

export interface TerminalOptions {
  /** Whether an agent has locked the session (main drops the user's input then); never an overlay. */
  isLocked(session: SessionId | OverlayId): boolean;
  /** Whether the window shows a split: off macOS the pane keys (Alt+Left/Right) are the app's only then. */
  splitShown(): boolean;
  /** The user's own commands: their keys are the app's. */
  commands(): readonly UserCommand[];
}

export interface AreaOptions extends TerminalOptions, ViewerActions {
  /** The session's bar items, drawn under its pane. */
  barOf(session: SessionId): readonly BarItem[];
  /** The session's viewer, drawn over its terminal (a new pane takes it). */
  viewerOf(session: SessionId): Viewer | null;
  /** The program that runs over the session, drawn over its terminal and its viewer. */
  overlayOf(session: SessionId): Overlay | null;
  /** The user pressed a key in an overlay that waits for one (`overlay.close`). */
  closeOverlay(session: SessionId, overlay: OverlayId): void;
  /** A click or the keyboard focus went into the session's pane. */
  activate(session: SessionId): void;
  /** The split a session is a pane of (a drag needs every pane of it shown). */
  splitOf(session: SessionId): Split | undefined;
  /** A divider drag ended with new widths for the split (`split.resize`); settles once answered. */
  resizeSplit(split: SplitId, sizes: number[]): Promise<unknown>;
}

/**
 * The parts of xterm.js's internals that send a mouse report the way it sends its own (the
 * program's protocol and encoding, the pointer's cell). xterm.js is pinned to an exact version;
 * without them the wheel stays xterm.js's.
 */
interface MouseInternals {
  coreMouseService: {
    triggerMouseEvent(event: {
      col: number;
      row: number;
      x: number;
      y: number;
      button: number;
      action: number;
      ctrl: boolean;
      alt: boolean;
      shift: boolean;
    }): boolean;
  };
  _mouseService: { getMouseReportCoords(event: MouseEvent, element: HTMLElement): { col: number; row: number; x: number; y: number } | undefined };
  _renderService: { dimensions: { css: { cell: { height: number } } } };
  screenElement: HTMLElement | undefined;
}

/** xterm.js's `CoreMouseButton.WHEEL` and `CoreMouseAction.UP` / `DOWN`. */
const WHEEL_BUTTON = 4;
const WHEEL_UP = 0;
const WHEEL_DOWN = 1;

function mouseInternals(terminal: Terminal): MouseInternals | null {
  const core = (terminal as unknown as { _core?: Partial<MouseInternals> })._core;
  if (
    typeof core?.coreMouseService?.triggerMouseEvent !== 'function' ||
    typeof core._mouseService?.getMouseReportCoords !== 'function' ||
    !core._renderService ||
    !core.screenElement
  ) {
    return null;
  }
  return core as MouseInternals;
}

export class TerminalView {
  readonly element: HTMLDivElement;
  readonly terminal: Terminal;
  private readonly fitAddon = new FitAddon();
  private readonly gate = new OutputGate();
  private readonly wheelRows = new WheelRows(WHEEL_SCALE);
  private readonly lockLine: LockLine;
  private disposed = false;
  /** Bumped by every attach: a late snapshot of an earlier attach is ignored. */
  private attachRun = 0;
  /** Attaches so far: the first one and one per `resync` (diagnostics and E2E tests). */
  get attaches(): number {
    return this.attachRun;
  }
  /** Set while the terminal takes a snapshot's size, which the session already has. */
  private takingSnapshotSize = false;
  /** While a snapshot is parsed: how the terminal fits after it (`fit`). */
  private snapshotFit: 'paced' | 'at once' | null = null;
  /** A theme change dropped the colours the program set while hidden: a new snapshot brings them back when shown. */
  private colorsDropped = false;
  /** A key was pressed that types something: no shortcut, bare modifier or scrolling, and no paste or report. */
  onTypingKey: (() => void) | null = null;

  constructor(
    /** The session that it shows, or the overlay: main tells them apart by the ID. */
    readonly session: SessionId | OverlayId,
    container: HTMLElement,
    private readonly options: TerminalOptions,
    /** Whether the columns may change now (false while a sidebar drag holds them back). */
    private readonly mayChangeColumns: () => boolean = () => true,
    look: TerminalLook = DEFAULT_LOOK,
  ) {
    this.element = document.createElement('div');
    this.element.className = 'terminal-view';
    this.element.dataset.session = session;
    container.appendChild(this.element);
    // xterm.js fits to this element; the lock line below it takes its height when shown.
    const host = document.createElement('div');
    host.className = 'terminal-host';
    this.element.appendChild(host);

    this.terminal = new Terminal({
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      scrollback: 10_000,
      allowProposedApi: true,
      theme: { ...look.theme },
      // OSC 8 hyperlinks open with Cmd+click (Ctrl+click elsewhere), as in VS Code; main opens
      // http(s) and mailto links only. Without a handler xterm.js asks with `confirm()` and the
      // window denies the new window anyway.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, url) => {
          if (!(window.mindal.platform === 'darwin' ? event.metaKey : event.ctrlKey)) return;
          void window.mindal.invoke('app.openLink', { url }).catch(() => {});
        },
      },
    });
    useCharWidths(this.terminal);
    // The session's `mindal-host` answers the program's queries, shown or not, locked or not: this terminal answers none.
    swallowQueries(this.terminal.parser);
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(host);
    this.loadWebgl();
    this.lockLine = new LockLine(this.element);
    this.setLocked(options.isLocked(session));

    // One handler (a second call would replace it). The app's shortcuts are not the program's
    // keys: xterm.js neither sends nor cancels them, so the app menu's accelerators see them.
    // Keys with bytes of our own (Shift+Enter) are sent here, on keydown, as typed input (it
    // scrolls to the bottom and flashes the lock line like any key); xterm.js gets neither the
    // keydown nor the keypress, so it sends no `\r`.
    this.terminal.attachCustomKeyEventHandler((event) => {
      if (isAppShortcut(event, window.mindal.platform, this.options.splitShown(), this.options.commands())) return false;
      const data = keyInput(event);
      if (data === null) return true;
      if (event.type === 'keydown') {
        event.preventDefault();
        this.terminal.input(data, true);
        this.onTypingKey?.();
      }
      return false;
    });
    this.terminal.attachCustomWheelEventHandler((event) => this.wheel(event));
    this.terminal.onKey(({ domEvent }) => {
      if (isTypingKey(domEvent, window.mindal.platform)) this.onTypingKey?.();
    });
    // An input method's text comes without a key of its own.
    this.terminal.textarea?.addEventListener('compositionend', (event) => event.data !== '' && this.onTypingKey?.());
    this.terminal.onData((data) => this.input(data));
    // X10 mouse reports (bytes over 127 that are not UTF-8): main writes them byte for byte.
    this.terminal.onBinary((data) => this.input(data, true));
    this.terminal.onResize(({ cols, rows }) => {
      if (this.takingSnapshotSize) return;
      void window.mindal.invoke('session.resize', { session, cols, rows }).catch(() => {});
    });
  }

  /** User input for the session (typed, pasted or a dropped file's path); `binary`: one byte per character. */
  input(data: string, binary = false): void {
    // Main decides (it drops input to a locked session, and Enter unlocks it); the line shows it.
    // Binary input is only ever X10 mouse reports, which do not flash it.
    if (this.options.isLocked(this.session) && !binary && flashesLockLine(data)) this.lockLine.flash();
    const params = binary ? { session: this.session, data, binary } : { session: this.session, data };
    void window.mindal.invoke('session.input', params).catch(() => {});
  }

  /**
   * The wheel over a program that tracks the mouse: one wheel report per two rows the movement
   * adds up to (`WHEEL_SCALE`; xterm.js sends at most one per event, and a trackpad's at 30%).
   * Returns whether xterm.js handles the event itself: always when the program does not track the
   * mouse (it scrolls the scrollback, or sends arrow keys in the alternate screen).
   */
  private wheel(event: WheelEvent): boolean {
    // X10 mode (`CSI ? 9 h`) reports no wheel. Shift+wheel is horizontal scrolling on some
    // systems: xterm.js ignores it, so do we.
    const mode = this.terminal.modes.mouseTrackingMode;
    if (mode === 'none' || mode === 'x10' || event.shiftKey) {
      this.wheelRows.reset();
      return true;
    }
    const core = mouseInternals(this.terminal);
    if (!core) return true;
    const rows = this.wheelRows.add(event.deltaY, event.deltaMode, core._renderService.dimensions.css.cell.height, this.terminal.rows);
    if (rows === 0) return false;
    const position = core._mouseService.getMouseReportCoords(event, core.screenElement!);
    if (!position) return false;
    const action = rows < 0 ? WHEEL_UP : WHEEL_DOWN;
    for (let i = 0; i < Math.abs(rows); i++) {
      // A fresh object each time: xterm.js turns the cell 1-based in place.
      core.coreMouseService.triggerMouseEvent({
        ...position,
        button: WHEEL_BUTTON,
        action,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
      });
    }
    return false;
  }

  /** The WebGL renderer, or xterm's DOM renderer when WebGL is not available (or its context is lost). */
  private loadWebgl(): void {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.terminal.loadAddon(webgl);
      this.element.dataset.renderer = 'webgl';
    } catch {
      this.element.dataset.renderer = 'dom';
    }
  }

  /** Fetches a snapshot of the session and writes it into a clean terminal, then the output after it. */
  async attach(): Promise<void> {
    const run = ++this.attachRun;
    this.colorsDropped = false;
    this.gate.begin();
    let snapshot: SnapshotResult;
    try {
      snapshot = await window.mindal.invoke<SnapshotResult>('session.snapshot', { session: this.session });
    } catch {
      // The session was closed, and the view goes away with it; or its process did not give the
      // screen, and main sends a `resync` to try again.
      return;
    }
    if (this.disposed || run !== this.attachRun) return;
    // Batches of an earlier attach may still wait in xterm's write queue, and `reset()` and
    // `resize()` act at once without emptying it: do both in order with the queue, once it has
    // parsed everything written before (an empty write's callback runs then).
    this.terminal.write('', () => {
      if (this.disposed || run !== this.attachRun) return;
      this.terminal.reset();
      // The snapshot is parsed at its own size (its rows fill the screen, and the cursor's place
      // counts from the first one); the window's size wins once it is parsed, which may take a
      // while: `fit` waits for it.
      this.snapshotFit = 'paced';
      if (snapshot.cols !== this.terminal.cols || snapshot.rows !== this.terminal.rows) {
        this.takingSnapshotSize = true;
        try {
          this.terminal.resize(snapshot.cols, snapshot.rows);
        } finally {
          this.takingSnapshotSize = false;
        }
      }
      this.terminal.write(snapshot.data, () => {
        const paced = this.snapshotFit !== 'at once';
        this.snapshotFit = null;
        this.fit(paced);
      });
      for (const batch of this.gate.ready(snapshot.seq)) this.writeBatch(batch);
    });
  }

  /** Output for this session from main. */
  receive(message: OutputMessage): void {
    if (this.disposed) return;
    if (message.kind === 'resync') {
      void this.attach();
      return;
    }
    for (const batch of this.gate.push(message)) this.writeBatch(batch);
  }

  private writeBatch(batch: OutputBatch): void {
    const chars = batch.data.length;
    const run = this.attachRun;
    // Acknowledged once parsed, so main never sends far ahead of what the terminal keeps up with.
    // Not after a new attach began: main restarted its count with that snapshot request.
    this.terminal.write(batch.data, () => {
      if (run === this.attachRun) window.mindal.ack(this.session, chars);
    });
  }

  get visible(): boolean {
    return !this.element.hidden;
  }

  /** Shows or removes the lock line; the terminal gives up its height or takes it back. */
  setLocked(locked: boolean): void {
    if (this.lockLine.shown === locked) return;
    this.lockLine.set(locked);
    this.fit();
  }

  /**
   * Takes a new font, text size or theme; the cell size changes with the font, so a shown terminal
   * refits at once (and again after the next frame, once the renderer has measured the new
   * cells); a hidden one refits when it is shown. A new theme drops the colours the program set
   * (OSC 4/10/11/12): a new snapshot, whose sequences set them again on top of the theme, comes at
   * once for a shown terminal and when it is shown for a hidden one.
   */
  setLook(look: TerminalLook): void {
    if (this.disposed) return;
    const options = this.terminal.options;
    if (options.fontFamily !== look.fontFamily) options.fontFamily = look.fontFamily;
    if (options.fontSize !== look.fontSize) options.fontSize = look.fontSize;
    // Only a new theme: xterm.js's colours the program set (OSC 4/10/11/12) go with a theme change.
    const newTheme = JSON.stringify(options.theme) !== JSON.stringify(look.theme);
    if (newTheme) options.theme = { ...look.theme };
    this.fit(false);
    requestAnimationFrame(() => this.fit(false));
    if (newTheme && this.visible) void this.attach();
    else if (newTheme) this.colorsDropped = true;
  }

  /** The look in use (diagnostics and E2E tests). */
  get look(): { fontFamily: string; fontSize: number; background: string } {
    const options = this.terminal.options;
    return { fontFamily: options.fontFamily ?? '', fontSize: options.fontSize ?? 0, background: options.theme?.background ?? '' };
  }

  /** Shows the terminal and fits it to the window's size at once, even during a sidebar drag. */
  show(): void {
    this.element.hidden = false;
    this.fit(false);
    if (this.colorsDropped) void this.attach();
  }

  focus(): void {
    this.terminal.focus();
  }

  hide(): void {
    this.element.hidden = true;
  }

  /**
   * Fits the terminal to its element (only while shown); a new size goes to main through
   * `onResize`. A column change that `mayChangeColumns` holds back keeps the columns (their refit
   * comes later); the rows still change at once. `paced` false skips that check: a terminal just
   * shown takes the window's columns at once, so main never gets a stale width for it. While a
   * snapshot is parsed the terminal keeps the snapshot's size, and fits right after.
   */
  fit(paced = true): void {
    if (this.disposed || this.element.hidden) return;
    if (this.snapshotFit) {
      if (!paced) this.snapshotFit = 'at once';
      return;
    }
    const size = this.fitAddon.proposeDimensions();
    if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
    let cols = Math.max(2, size.cols);
    const rows = Math.max(1, size.rows);
    if (paced && cols !== this.terminal.cols && !this.mayChangeColumns()) cols = this.terminal.cols;
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.terminal.resize(cols, rows);
  }

  /** The terminal's size in cells (diagnostics and E2E tests). */
  get size(): { cols: number; rows: number } {
    return { cols: this.terminal.cols, rows: this.terminal.rows };
  }

  /** The terminal's text, one string per buffer line (diagnostics and E2E tests). */
  text(): string[] {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buffer.length; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? '');
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /** The columns, from 0, in which a character is on the screen or above it, row by row (E2E tests). */
  columns(character: string): number[] {
    const buffer = this.terminal.buffer.active;
    const columns: number[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      for (let x = 0; x < line.length; x++) if (line.getCell(x)!.getChars() === character) columns.push(x);
    }
    return columns;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminal.dispose();
    this.element.remove();
  }
}

/** An overlay in its pane: its state, and its terminal in an element over the pane's terminal and viewer. */
interface OverlayView {
  overlay: Overlay;
  readonly element: HTMLDivElement;
  readonly view: TerminalView;
}

/** What a pane needs of the terminal area. */
interface PaneOptions {
  readonly area: AreaOptions;
  /** Whether the columns may change now (`ColumnPacer`). */
  mayChangeColumns(): boolean;
  /** The look of the terminals now. */
  look(): TerminalLook;
  /** Its bar was shown or hidden. */
  barShownChanged(): void;
  /** Refits the terminals when a terminal's element changes its size. */
  readonly resizes: ResizeObserver;
}

/**
 * One session's pane: its terminal view, the lock line inside it and its session bar under it,
 * the session's viewer (`mindal view open`) laid over the terminal when it has one, and over both
 * the terminal of an overlay. Created when the session is first shown; hidden (alive) while it is not.
 */
class Pane {
  readonly element: HTMLDivElement;
  readonly view: TerminalView;
  readonly bar: SessionBar;
  /** The viewer over the terminal, or null. The terminal keeps its size under it. */
  viewer: ViewerView | null = null;
  /** What runs over the session. Its terminal is made once the pane is shown: xterm.js measures its cells then. */
  private overlay: OverlayView | null = null;

  constructor(
    readonly session: SessionId,
    container: HTMLElement,
    private readonly options: PaneOptions,
  ) {
    this.element = document.createElement('div');
    this.element.className = 'pane';
    this.element.dataset.session = session;
    container.appendChild(this.element);
    // Shown at once (it is made to be shown): xterm.js measures its cells when it opens.
    this.view = this.newView(session, this.element);
    const bar = document.createElement('footer');
    bar.className = 'session-bar';
    this.element.appendChild(bar);
    this.bar = new SessionBar(bar, () => options.barShownChanged());
    options.resizes.observe(this.view.element);
  }

  private newView(id: SessionId | OverlayId, container: HTMLElement): TerminalView {
    const { area, mayChangeColumns, look } = this.options;
    return new TerminalView(id, container, area, mayChangeColumns, look());
  }

  /** Its terminals: the session's, and the overlay's over it. */
  get views(): TerminalView[] {
    return this.overlay ? [this.view, this.overlay.view] : [this.view];
  }

  get content(): PaneContent {
    return { session: this.session, overlay: this.overlay?.overlay ?? null, viewer: this.viewer !== null };
  }

  get shown(): boolean {
    return !this.element.hidden;
  }

  /** Shows the pane's terminals and fits them to its size; a pane that was hidden gets the overlay that came meanwhile. */
  show(): void {
    for (const view of this.views) if (!view.visible) view.show();
    this.setOverlay(this.options.area.overlayOf(this.session));
  }

  hide(): void {
    this.element.hidden = true;
    this.element.classList.remove('focused');
    for (const view of this.views) view.hide();
    this.bar.show([]);
  }

  /** What is covered never gets the keyboard: Tab out of what covers it does not land there. */
  private updateCovered(): void {
    this.view.element.inert = this.viewer !== null || this.overlay !== null;
    if (this.viewer) this.viewer.element.inert = this.overlay !== null;
  }

  /**
   * Shows, updates or removes the terminal of what runs over the session. It covers the terminal and
   * the viewer, which are never hidden or resized for it. The keyboard focus follows as with a viewer:
   * it goes into an overlay that appears while the pane's terminal or viewer has it, and back when
   * the overlay goes.
   */
  setOverlay(overlay: Overlay | null): void {
    const change = overlayChange(this.overlay?.overlay.id ?? null, overlay);
    if (change === 'keep') {
      if (this.overlay && overlay) this.overlay.overlay = overlay;
      return;
    }
    if (change === 'open' && !this.shown) return; // `show` makes it
    const covered = this.overlay?.element ?? this.viewer?.element ?? this.view.element;
    const hadFocus = covered.contains(document.activeElement);
    this.disposeOverlay();
    if (overlay && this.shown) this.openOverlay(overlay);
    this.updateCovered();
    if (hadFocus) this.focus();
  }

  private openOverlay(overlay: Overlay): void {
    const element = document.createElement('div');
    element.className = 'overlay';
    // After what it covers in the DOM (the Tab order), laid over it by the pane's grid.
    this.element.append(element);
    const view = this.newView(overlay.id, element);
    const opened: OverlayView = { overlay, element, view };
    this.overlay = opened;
    view.onTypingKey = () => {
      if (closesOnKey(opened.overlay)) this.options.area.closeOverlay(this.session, opened.overlay.id);
    };
    this.options.resizes.observe(view.element);
    view.show(); // sized before the snapshot, so the program already has the pane's size
    void view.attach();
  }

  private disposeOverlay(): void {
    if (!this.overlay) return;
    this.options.resizes.unobserve(this.overlay.view.element);
    this.overlay.view.dispose();
    this.overlay.element.remove();
    this.overlay = null;
  }

  /** The overlay as the window shows it, null without one (diagnostics and E2E tests). */
  overlayDebug(): OverlayDebug | null {
    if (!this.overlay) return null;
    const { overlay, element } = this.overlay;
    return { id: overlay.id, state: overlay.state, shown: this.shown, focused: element.contains(document.activeElement) };
  }

  /** Whether an element of the pane belongs to one of its terminals, which take the focus themselves. */
  hasTerminalAt(target: Node): boolean {
    return this.views.some((view) => view.element.contains(target));
  }

  /**
   * Shows, updates or removes the viewer over the terminal; the terminal is never hidden or
   * resized for it, but it is `inert` while covered (Tab out of the page never lands in its text
   * area). The keyboard focus follows: a viewer that appears while the terminal has the focus
   * takes it, and a viewer that goes while it has the focus (its Close button, Close Session, `view
   * close`) gives it back to the terminal.
   */
  setViewer(viewer: Viewer | null): void {
    if (viewer === null) {
      if (this.viewer === null) return;
      const hadFocus = this.viewer.hasFocus();
      this.viewer.dispose();
      this.viewer = null;
      this.updateCovered();
      if (hadFocus) this.view.focus();
    } else if (this.viewer === null) {
      const terminalHadFocus = this.view.element.contains(document.activeElement);
      this.viewer = new ViewerView(this.session, viewer, this.options.area);
      // After the terminal in the DOM (the Tab order), laid over it by the pane's grid.
      this.view.element.after(this.viewer.element);
      this.updateCovered();
      if (terminalHadFocus) this.viewer.focus();
    } else {
      this.viewer.update(viewer);
    }
  }

  /** Puts the keyboard focus into the pane: its overlay, else its viewer's page, else its terminal. */
  focus(): void {
    if (this.overlay) this.overlay.view.focus();
    else if (this.viewer) this.viewer.focus();
    else this.view.focus();
  }

  dispose(): void {
    this.disposeOverlay();
    this.viewer?.dispose();
    this.bar.dispose();
    this.options.resizes.unobserve(this.view.element);
    this.view.dispose();
    this.element.remove();
  }
}

/** A divider drag in progress: the split, its panes and their sizes at the press, the width they share. */
interface PaneDrag {
  split: SplitId;
  sessions: SessionId[];
  startSizes: number[];
  widthPx: number;
}

/** Sizes shown in place of the split's own: during a divider drag and until `split.resize` is answered. */
interface SizesOverride {
  split: SplitId;
  sessions: SessionId[];
  sizes: number[];
}

/** The same sessions in the same order. */
function sameSessions(a: readonly SessionId[], b: readonly SessionId[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * The terminal area: one pane per opened session, the panes of the selected session's split (or
 * the session alone) shown side by side, left to right, with a divider between neighbours. The
 * focused pane is the selected session's. Panes are ordered with CSS `order`, never moved in the
 * DOM (a moved WebGL canvas may lose its context and the terminal its focus).
 */
export class TerminalArea {
  private readonly panes = new Map<SessionId, Pane>();
  /** The panes shown, left to right, with their sizes. */
  private layout: PaneLayout = { split: null, panes: [] };
  private focused: SessionId | null = null;
  private readonly sashes: SplitSash[] = [];
  private drag: PaneDrag | null = null;
  private override: SizesOverride | null = null;
  /** The font, size and theme every view takes (new views too). */
  private look: TerminalLook = DEFAULT_LOOK;
  private readonly empty: HTMLDivElement;
  /** Refits the shown terminals once per frame after a size change. */
  private readonly resizes: ResizeObserver;
  /** Paces the shown terminals' column changes while the sidebar or a divider is dragged. */
  private readonly columns = new ColumnPacer(
    {
      now: () => performance.now(),
      setTimer: (callback, ms) => window.setTimeout(callback, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
    },
    () => this.fitShown(),
  );

  constructor(
    private readonly container: HTMLElement,
    private readonly options: AreaOptions,
  ) {
    this.empty = document.createElement('div');
    this.empty.className = 'terminal-empty';
    this.empty.textContent = 'No session. Create one with + in the sidebar.';
    container.appendChild(this.empty);
    // The window, the sidebar's width, a divider and a pane's session bar or lock line (shown or
    // hidden) change a terminal's size: every shown terminal refits.
    let frame = 0;
    this.resizes = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => this.fitShown());
    });
    this.handleFileDrops();
    this.watchFrameFocus();
  }

  private shownPanes(): Pane[] {
    return this.layout.panes.map((pane) => this.panes.get(pane.session)).filter((pane): pane is Pane => pane !== undefined);
  }

  /** Fits every shown terminal in one pass: while paced, their columns change together. */
  private fitShown(): void {
    this.columns.pass(() => {
      for (const pane of this.shownPanes()) for (const view of pane.views) view.fit();
    });
  }

  /** The shown pane an event's target is in. */
  private paneAt(target: EventTarget | null): Pane | undefined {
    if (!(target instanceof Node)) return undefined;
    return this.shownPanes().find((pane) => pane.element.contains(target));
  }

  /**
   * The shown pane and its terminal that takes files dropped on an event's target (`dropTarget`):
   * paths never go unseen into a covered terminal.
   */
  private dropAt(target: EventTarget | null): { pane: Pane; view: TerminalView } | null {
    const pane = this.paneAt(target);
    const id = pane ? dropTarget(pane.content) : null;
    const view = pane?.views.find((candidate) => candidate.session === id);
    return pane && view ? { pane, view } : null;
  }

  /**
   * Files dragged over the window: dropped on a pane, their paths are typed into its session;
   * elsewhere, or on a pane that shows a viewer, nothing happens. Without this Electron would open
   * the file in the window in place of the app.
   */
  private handleFileDrops(): void {
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false;
    // Capture phase: before xterm.js's own elements see the events.
    const capture = { capture: true };
    document.addEventListener(
      'dragover',
      (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer!.dropEffect = this.dropAt(event.target) ? 'copy' : 'none';
      },
      capture,
    );
    document.addEventListener(
      'drop',
      (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        const drop = this.dropAt(event.target);
        if (!drop) return;
        const paths = [...(event.dataTransfer?.files ?? [])].map((file) => window.mindal.pathForFile(file));
        const text = droppedPathsText(paths, window.mindal.platform);
        if (text === '') return;
        // Selected directly: a drop from another app comes while the window is inactive, when
        // the focus (and so focusin) may not move until the window is activated.
        this.options.activate(drop.pane.session);
        drop.view.input(text);
        drop.pane.focus();
      },
      capture,
    );
  }

  private createPane(session: SessionId): Pane {
    const pane = new Pane(session, this.container, {
      area: this.options,
      mayChangeColumns: () => this.columns.mayChangeColumns(),
      look: () => this.look,
      barShownChanged: () => this.updateBarClass(),
      resizes: this.resizes,
    });
    // A click or the focus in a pane (its terminal, its bar) makes it the focused pane.
    // A press outside the terminal (its bar, which keeps the DOM focus where it is) gives the
    // pane's terminal the keyboard too: a press in the terminal focuses it already.
    pane.element.addEventListener('mousedown', (event) => {
      this.options.activate(session);
      if (event.target instanceof Node && !pane.hasTerminalAt(event.target)) pane.focus();
    });
    pane.element.addEventListener('focusin', () => this.options.activate(session));
    this.panes.set(session, pane);
    pane.setViewer(this.options.viewerOf(session));
    return pane;
  }

  /**
   * Shows `layout`'s panes side by side (created and attached the first time), sized by their
   * fractions, `focused` the focused one; no panes shows the empty state. Each shown pane's bar
   * is drawn from `barOf`. Returns whether the focused pane changed. Does not move the keyboard
   * focus.
   */
  show(layout: PaneLayout, focused: SessionId | null): boolean {
    const ids = layout.panes.map((pane) => pane.session);
    this.empty.hidden = ids.length > 0;
    for (const pane of this.shownPanes()) {
      if (ids.includes(pane.session)) continue;
      pane.hide();
    }
    this.layout = layout;
    // In a shown split the focused pane is outlined (`styles.css`); a session alone has no outline.
    this.container.classList.toggle('split-shown', layout.split !== null && ids.length >= 2);
    if (this.override && (this.override.split !== layout.split || !sameSessions(this.override.sessions, ids))) this.override = null;
    // First every pane in place and sized (a pane's width depends on the others'), with its bar
    // (a new terminal fits to the height its bar leaves), then each terminal shown and fitted.
    const created = new Set<SessionId>();
    ids.forEach((id, i) => {
      let pane = this.panes.get(id);
      if (!pane) {
        pane = this.createPane(id);
        created.add(id);
      }
      pane.element.style.order = String(2 * i);
      pane.element.classList.toggle('focused', id === focused);
      pane.bar.show(this.options.barOf(id));
    });
    this.applySizes();
    this.updateSashes();
    for (const pane of this.shownPanes()) pane.element.hidden = false;
    for (const pane of this.shownPanes()) {
      if (created.has(pane.session)) {
        pane.view.show(); // sized before the snapshot, so the session already has the pane's size
        void pane.view.attach();
      }
      pane.show();
    }
    this.updateBarClass();
    const changed = focused !== this.focused;
    this.focused = focused;
    return changed;
  }

  /** The shown panes' widths: the drag's (or the one waiting for its answer), else the split's. */
  private applySizes(): void {
    const sizes = this.override?.sizes ?? this.layout.panes.map((pane) => pane.size);
    this.shownPanes().forEach((pane, i) => {
      // Grow factors of the panes' share: a sum under 1 (rounding) would leave space unused.
      pane.element.style.flex = `${(sizes[i] ?? 0) * 1000} 1 0px`;
    });
  }

  /** One divider between each two shown panes. */
  private updateSashes(): void {
    const count = Math.max(0, this.shownPanes().length - 1);
    while (this.sashes.length > count) this.sashes.pop()!.dispose();
    while (this.sashes.length < count) {
      this.sashes.push(
        new SplitSash(this.container, this.sashes.length, {
          start: (index) => this.startDrag(index),
          move: (index, deltaPx) => this.moveDrag(index, deltaPx),
          end: () => this.endDrag(),
        }),
      );
    }
    this.sashes.forEach((sash, i) => (sash.element.style.order = String(2 * i + 1)));
  }

  private startDrag(index: number): boolean {
    const split = this.layout.split;
    const panes = this.shownPanes();
    if (split === null || index + 1 >= panes.length) return false;
    const sessions = this.layout.panes.map((pane) => pane.session);
    // `split.resize` takes a size for every session of the split: no drag while the window does
    // not know them all (they are not all shown).
    const whole = this.options.splitOf(sessions[0]!);
    if (whole?.id !== split || !sameSessions(whole.sessions, sessions)) return false;
    const widthPx = panes.reduce((sum, pane) => sum + pane.element.getBoundingClientRect().width, 0);
    const startSizes = this.override?.sizes ?? this.layout.panes.map((pane) => pane.size);
    this.drag = { split, sessions, startSizes, widthPx };
    this.override = { split, sessions, sizes: startSizes };
    this.columns.setPacing(true);
    return true;
  }

  private moveDrag(index: number, deltaPx: number): void {
    const drag = this.drag;
    if (drag === null || this.override === null) return;
    // Back where it was pressed: the sizes at the press themselves (normalising them again could
    // change their last bit, and the release would then send them).
    this.override.sizes = deltaPx === 0 ? drag.startSizes : dragSizes(drag.startSizes, index, deltaPx, drag.widthPx);
    this.applySizes();
  }

  /**
   * Ends a divider drag: the terminals take their final columns at once, and the new widths go
   * to the Model (`split.resize`), which saves them and tells every window. The drag's widths stay
   * shown until the answer (the Model's event comes before it); a press without movement sends
   * nothing.
   */
  private endDrag(): void {
    const drag = this.drag;
    this.drag = null;
    this.columns.setPacing(false);
    const override = this.override;
    if (drag === null || override === null) return;
    if (override.sizes.every((size, i) => size === drag.startSizes[i])) {
      this.override = null;
      this.applySizes();
      return;
    }
    const sizes = [...override.sizes];
    void this.options.resizeSplit(drag.split, sizes).finally(() => {
      if (this.override !== override || this.drag !== null) return;
      this.override = null;
      this.applySizes();
    });
  }

  /** Tells the page whether a shown pane has a session bar (the error message keeps above it). */
  private updateBarClass(): void {
    document.body.classList.toggle(
      'has-session-bar',
      this.shownPanes().some((pane) => pane.bar.shown),
    );
  }

  /**
   * Starts or ends pacing the shown terminals' column changes (a sidebar drag); the end refits
   * at once, to the final size.
   */
  setColumnPacing(pacing: boolean): void {
    this.columns.setPacing(pacing);
  }

  /** Gives every terminal this font, text size and theme (new ones too). */
  setLook(look: TerminalLook): void {
    this.look = look;
    for (const pane of this.panes.values()) for (const view of pane.views) view.setLook(look);
  }

  /** Lays the shown bars' spacers out again (the app settings changed the text size). */
  layoutBars(): void {
    for (const pane of this.shownPanes()) pane.bar.layout();
  }

  /**
   * Shows, updates or removes a session's viewer. A session without a pane yet takes its viewer
   * when its pane is made (`viewerOf`).
   */
  setViewer(session: SessionId, viewer: Viewer | null): void {
    this.panes.get(session)?.setViewer(viewer);
  }

  /** Shows, updates or removes what runs over a session; a pane that is not shown takes it when it is (`overlayOf`). */
  setOverlay(session: SessionId, overlay: Overlay | null): void {
    this.panes.get(session)?.setOverlay(overlay);
  }

  /** What runs over a session as the window shows it, null without one (diagnostics and E2E tests). */
  overlayDebug(session: SessionId): OverlayDebug | null {
    return this.panes.get(session)?.overlayDebug() ?? null;
  }

  /** A session's viewer as the window shows it, null without one (diagnostics and E2E tests). */
  viewerDebug(session: SessionId): ViewerDebug | null {
    const pane = this.panes.get(session);
    return pane?.viewer?.debug(pane.shown) ?? null;
  }

  /** Puts the keyboard focus into the focused pane: its overlay, else its viewer's page, else its terminal. */
  focus(): void {
    if (this.focused !== null) this.panes.get(this.focused)?.focus();
  }

  /** Makes sure a shown viewer's frame that is the page's active element has the keyboard (`ViewerView.holdKeyboard`). */
  holdViewerKeyboard(): void {
    for (const pane of this.shownPanes()) pane.viewer?.holdKeyboard();
  }

  /** What the focused pane shows: Close Session closes what lies on top (`closeTarget`). */
  focusedContent(): PaneContent | null {
    const pane = this.focused === null ? undefined : this.panes.get(this.focused);
    return pane?.content ?? null;
  }

  /**
   * A viewer's frame got the keyboard focus (a click into its page): the window's own `blur`
   * shows it, as a cross-origin frame sends the page no `mousedown` or `focusin`. Its pane's
   * session is selected, as a click in its terminal does.
   */
  private watchFrameFocus(): void {
    window.addEventListener('blur', () => {
      // The focus has moved by the next task (`document.activeElement` is the frame then).
      setTimeout(() => {
        const active = document.activeElement;
        for (const pane of this.shownPanes()) {
          if (pane.viewer?.isFrame(active)) this.options.activate(pane.session);
        }
      }, 0);
    });
  }

  /**
   * A mouse press gave a session's viewer frame the keyboard focus (`VIEWER_CHANNEL`, seen by
   * main). When the focus goes from one viewer's frame straight into another's, the page sees no
   * `blur` (`watchFrameFocus`): the shown pane of that viewer is selected, as a press in its
   * terminal selects it.
   */
  viewerFocused(session: SessionId): void {
    const pane = this.shownPanes().find((shown) => shown.session === session);
    if (pane?.viewer) this.options.activate(session);
  }

  /** Shows one of a viewer's own pages in it (`VIEWER_CHANNEL`: a local `target="_blank"` link). */
  navigateViewer(session: SessionId, url: string): void {
    this.panes.get(session)?.viewer?.navigate(url);
  }

  /** A viewer's page could not be loaded (`VIEWER_CHANNEL`): its error panel. */
  viewerFailed(session: SessionId, failure: { url: string; error: string }): void {
    this.panes.get(session)?.viewer?.showFailure(failure);
  }

  /** Removes the panes of sessions that no longer exist and brings the lock lines up to date. */
  retain(sessions: Set<SessionId>): void {
    for (const [id, pane] of this.panes) {
      if (sessions.has(id)) {
        pane.view.setLocked(this.options.isLocked(id));
        continue;
      }
      pane.dispose();
      this.panes.delete(id);
      if (this.focused === id) this.focused = null;
    }
  }

  receive(message: OutputMessage): void {
    this.view(message.session)?.receive(message);
  }

  /** The terminal of a session, or of an overlay by its ID. */
  view(id: SessionId | OverlayId): TerminalView | undefined {
    const pane = this.panes.get(id);
    if (pane) return pane.view;
    for (const { views } of this.panes.values()) {
      const found = views.find((view) => view.session === id);
      if (found) return found;
    }
    return undefined;
  }

  /** The shown panes' sessions, left to right (diagnostics and E2E tests). */
  shownSessions(): SessionId[] {
    return this.shownPanes().map((pane) => pane.session);
  }

  /** The shown panes' widths in CSS px, left to right (diagnostics and E2E tests). */
  paneWidths(): number[] {
    return this.shownPanes().map((pane) => pane.element.getBoundingClientRect().width);
  }

  /** The text of a session's bar as drawn ('' when hidden or not opened; diagnostics and E2E tests). */
  barText(session: SessionId): string {
    return this.panes.get(session)?.bar.text() ?? '';
  }
}
